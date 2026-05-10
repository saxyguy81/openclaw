import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentCommandIngressOpts } from "../../agents/command/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../../utils/message-channel.js";

const log = createSubsystemLogger("gateway/agent-child");

const CHILD_ENTRYPOINT_ENV = "OPENCLAW_GATEWAY_AGENT_CHILD_ENTRYPOINT";
const CHILD_MODE_ENV = "OPENCLAW_GATEWAY_AGENT_CHILD_MODE";
const CHILD_TIMEOUT_MS_ENV = "OPENCLAW_GATEWAY_AGENT_CHILD_TIMEOUT_MS";
const DEFAULT_CHILD_TIMEOUT_MS = 20 * 60 * 1000;
const MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_ARG_PAYLOAD_SAFE_BYTES = 0;

type GatewayAgentChildMode = "off" | "channel" | "all";

type SerializableIngressOpts = Omit<AgentCommandIngressOpts, "abortSignal">;

function appendBounded(current: string, chunk: Buffer | string): string {
  const next = `${current}${chunk.toString()}`;
  if (next.length <= MAX_OUTPUT_BYTES) {
    return next;
  }
  return next.slice(next.length - MAX_OUTPUT_BYTES);
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function parseChildMode(env: NodeJS.ProcessEnv = process.env): GatewayAgentChildMode {
  const raw = env[CHILD_MODE_ENV]?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false") {
    return "off";
  }
  if (raw === "all") {
    return "all";
  }
  if (raw === undefined && env.NODE_ENV === "test") {
    return "off";
  }
  return "channel";
}

function resolveChildEntrypoint(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[CHILD_ENTRYPOINT_ENV]?.trim();
  if (override) {
    return override;
  }
  const argvEntry = process.argv[1]?.trim();
  if (argvEntry) {
    return argvEntry;
  }
  throw new Error("cannot resolve OpenClaw entrypoint for gateway agent child process");
}

function resolveChildTimeoutMs(params: {
  opts: AgentCommandIngressOpts;
  env?: NodeJS.ProcessEnv;
}): number {
  const env = params.env ?? process.env;
  const explicit = parsePositiveInteger(env[CHILD_TIMEOUT_MS_ENV], 0);
  if (explicit > 0) {
    return explicit;
  }
  const timeoutSeconds =
    typeof params.opts.timeout === "string" ? Number.parseInt(params.opts.timeout, 10) : NaN;
  if (Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) {
    return Math.max(30_000, Math.floor(timeoutSeconds * 1000) + 30_000);
  }
  return DEFAULT_CHILD_TIMEOUT_MS;
}

function makeAbortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function serializeIngressOpts(opts: AgentCommandIngressOpts): SerializableIngressOpts {
  const { abortSignal: _abortSignal, ...serializable } = opts;
  return serializable;
}

function isSupportedForChildProcess(opts: AgentCommandIngressOpts): boolean {
  if (opts.acpTurnSource || opts.modelRun === true) {
    return false;
  }
  // The payload-file transport can carry images, but keeping multimodal web/chat
  // runs in-process preserves existing live UI/tool-event behavior. Channel text
  // turns are the reliability-critical path we offload by default.
  if ((opts.images?.length ?? 0) > 0 || (opts.imageOrder?.length ?? 0) > 0) {
    return false;
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(serializeIngressOpts(opts)), "utf-8");
  return serializedBytes > MAX_ARG_PAYLOAD_SAFE_BYTES;
}

export function shouldRunGatewayAgentInChildProcess(
  opts: AgentCommandIngressOpts,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const mode = parseChildMode(env);
  if (mode === "off") {
    return false;
  }
  if (!isSupportedForChildProcess(opts)) {
    return false;
  }
  if (mode === "all") {
    return true;
  }
  const channel = normalizeMessageChannel(opts.channel ?? opts.messageChannel);
  return Boolean(channel && isDeliverableMessageChannel(channel));
}

export async function runGatewayAgentChildProcess(
  opts: AgentCommandIngressOpts,
): Promise<unknown> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-agent-child-"));
  const payloadFile = path.join(dir, "payload.json");
  const timeoutMs = resolveChildTimeoutMs({ opts });
  await fs.writeFile(payloadFile, JSON.stringify(serializeIngressOpts(opts)), "utf-8");

  const command = process.execPath;
  const args = [resolveChildEntrypoint(), "agent-child", "--payload-file", payloadFile];
  log.info("starting gateway agent child process", {
    sessionKey: opts.sessionKey,
    runId: opts.runId,
    channel: opts.channel,
  });

  return await new Promise((resolve, reject) => {
    let stdoutTail = "";
    let stderrTail = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const child = spawn(command, args, {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const cleanup = () => {
      void fs.rm(dir, { force: true, recursive: true });
    };
    const finish = (err?: Error, result?: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      opts.abortSignal?.removeEventListener("abort", onAbort);
      cleanup();
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    };
    const onAbort = () => {
      child.kill("SIGTERM");
      finish(makeAbortError(`gateway agent child aborted for ${opts.sessionKey ?? opts.runId}`));
    };

    timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(
        new Error(
          `gateway agent child timed out after ${timeoutMs}ms for ${opts.sessionKey ?? opts.runId}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    opts.abortSignal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk) => {
      stdoutTail = appendBounded(stdoutTail, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderrTail = appendBounded(stderrTail, chunk);
    });
    child.on("error", (err) => {
      finish(err);
    });
    child.on("close", (code, signal) => {
      if (settled) {
        return;
      }
      if (code === 0) {
        try {
          const parsed = JSON.parse(stdoutTail.trim() || "null");
          log.info("gateway agent child process completed", {
            sessionKey: opts.sessionKey,
            runId: opts.runId,
          });
          finish(undefined, parsed);
        } catch (err) {
          finish(
            new Error(
              `gateway agent child returned invalid JSON for ${opts.sessionKey ?? opts.runId}: ${formatErrorMessage(err)}; stdout: ${stdoutTail.trim()}; stderr: ${stderrTail.trim()}`,
            ),
          );
        }
        return;
      }
      const details = [
        signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`,
        stderrTail.trim() ? `stderr: ${stderrTail.trim()}` : "",
        stdoutTail.trim() ? `stdout: ${stdoutTail.trim()}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      finish(new Error(`gateway agent child failed for ${opts.sessionKey ?? opts.runId}: ${details}`));
    });
  });
}

export const __testing = {
  parseChildMode,
  resolveChildTimeoutMs,
  serializeIngressOpts,
  shouldRunGatewayAgentInChildProcess,
};
