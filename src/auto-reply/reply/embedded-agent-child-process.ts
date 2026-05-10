import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { RunEmbeddedPiAgentParams } from "../../agents/pi-embedded-runner/run/params.js";
import type { EmbeddedPiRunResult } from "../../agents/pi-embedded-runner/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../../utils/message-channel.js";
import type { ReplyPayload } from "../types.js";

const log = createSubsystemLogger("auto-reply/agent-child");

const CHILD_ENTRYPOINT_ENV = "OPENCLAW_AUTO_REPLY_AGENT_CHILD_ENTRYPOINT";
const CHILD_MODE_ENV = "OPENCLAW_AUTO_REPLY_AGENT_CHILD_MODE";
const CHILD_NICE_ENV = "OPENCLAW_AUTO_REPLY_AGENT_CHILD_NICE";
const CHILD_TIMEOUT_MS_ENV = "OPENCLAW_AUTO_REPLY_AGENT_CHILD_TIMEOUT_MS";
const DEFAULT_CHILD_TIMEOUT_MS = 45 * 60 * 1000;
const DEFAULT_CHILD_NICE = 10;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
const MAX_TAIL_BYTES = 256 * 1024;

type EmbeddedAgentChildMode = "off" | "channel" | "all";

type SerializableEmbeddedAgentParams = Omit<
  RunEmbeddedPiAgentParams,
  | "abortSignal"
  | "replyOperation"
  | "enqueue"
  | "shouldEmitToolResult"
  | "shouldEmitToolOutput"
  | "onExecutionStarted"
  | "onPartialReply"
  | "onAssistantMessageStart"
  | "onBlockReply"
  | "onBlockReplyFlush"
  | "onReasoningStream"
  | "onReasoningEnd"
  | "onToolResult"
  | "onAgentEvent"
  | "onUserMessagePersisted"
>;

export type EmbeddedAgentChildPayload = {
  params: SerializableEmbeddedAgentParams;
  shouldEmitToolResult?: boolean;
  shouldEmitToolOutput?: boolean;
};

type EmbeddedAgentChildEvent =
  | { type: "executionStarted" }
  | { type: "partialReply"; payload: { text?: string; mediaUrls?: string[] } }
  | { type: "assistantMessageStart" }
  | { type: "blockReply"; payload: ReplyPayload }
  | { type: "blockReplyFlush" }
  | { type: "reasoningStream"; payload: { text?: string; mediaUrls?: string[] } }
  | { type: "reasoningEnd" }
  | { type: "toolResult"; payload: ReplyPayload }
  | { type: "agentEvent"; payload: { stream: string; data: Record<string, unknown>; sessionKey?: string } }
  | { type: "userMessagePersisted"; payload: Extract<AgentMessage, { role: "user" }> }
  | { type: "result"; result: EmbeddedPiRunResult; hasRepliedRefValue?: boolean };

function appendBounded(current: string, chunk: Buffer | string): string {
  const next = `${current}${chunk.toString()}`;
  if (next.length <= MAX_TAIL_BYTES) {
    return next;
  }
  return next.slice(next.length - MAX_TAIL_BYTES);
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function parseNonNegativeInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function resolveChildNice(env: NodeJS.ProcessEnv = process.env): number {
  return parseNonNegativeInteger(env[CHILD_NICE_ENV], DEFAULT_CHILD_NICE);
}

function parseChildMode(env: NodeJS.ProcessEnv = process.env): EmbeddedAgentChildMode {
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
  throw new Error("cannot resolve OpenClaw entrypoint for auto-reply agent child process");
}

function resolveChildTimeoutMs(params: {
  opts: RunEmbeddedPiAgentParams;
  env?: NodeJS.ProcessEnv;
}): number {
  const env = params.env ?? process.env;
  const explicit = parsePositiveInteger(env[CHILD_TIMEOUT_MS_ENV], 0);
  if (explicit > 0) {
    return explicit;
  }
  const timeoutMs = Number(params.opts.timeoutMs);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.max(30_000, Math.floor(timeoutMs) + 30_000);
  }
  return DEFAULT_CHILD_TIMEOUT_MS;
}

function makeAbortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function stripRuntimeOnlyResolvedSkills(
  snapshot: RunEmbeddedPiAgentParams["skillsSnapshot"],
): {
  skillsSnapshot: RunEmbeddedPiAgentParams["skillsSnapshot"];
  strippedResolvedSkillCount?: number;
} {
  if (!snapshot || typeof snapshot !== "object" || !Object.hasOwn(snapshot, "resolvedSkills")) {
    return { skillsSnapshot: snapshot };
  }
  const {
    resolvedSkills,
    ...stripped
  } = snapshot as NonNullable<RunEmbeddedPiAgentParams["skillsSnapshot"]> & {
    resolvedSkills?: unknown;
  };
  return {
    skillsSnapshot: stripped as RunEmbeddedPiAgentParams["skillsSnapshot"],
    strippedResolvedSkillCount: Array.isArray(resolvedSkills) ? resolvedSkills.length : undefined,
  };
}

function serializeEmbeddedAgentParams(
  opts: RunEmbeddedPiAgentParams,
): EmbeddedAgentChildPayload {
  const {
    abortSignal: _abortSignal,
    replyOperation: _replyOperation,
    enqueue: _enqueue,
    shouldEmitToolResult,
    shouldEmitToolOutput,
    onExecutionStarted: _onExecutionStarted,
    onPartialReply: _onPartialReply,
    onAssistantMessageStart: _onAssistantMessageStart,
    onBlockReply: _onBlockReply,
    onBlockReplyFlush: _onBlockReplyFlush,
    onReasoningStream: _onReasoningStream,
    onReasoningEnd: _onReasoningEnd,
    onToolResult: _onToolResult,
    onAgentEvent: _onAgentEvent,
    onUserMessagePersisted: _onUserMessagePersisted,
    skillsSnapshot,
    ...serializable
  } = opts;
  const strippedSkillsSnapshot = stripRuntimeOnlyResolvedSkills(skillsSnapshot);

  return {
    params: {
      ...serializable,
      ...(strippedSkillsSnapshot.skillsSnapshot !== undefined
        ? { skillsSnapshot: strippedSkillsSnapshot.skillsSnapshot }
        : {}),
      hasRepliedRef: opts.hasRepliedRef ? { value: Boolean(opts.hasRepliedRef.value) } : undefined,
    },
    shouldEmitToolResult: shouldEmitToolResult ? Boolean(shouldEmitToolResult()) : undefined,
    shouldEmitToolOutput: shouldEmitToolOutput ? Boolean(shouldEmitToolOutput()) : undefined,
  };
}

function isSupportedForChildProcess(opts: RunEmbeddedPiAgentParams): boolean {
  if (opts.modelRun === true) {
    return false;
  }
  return true;
}

export function shouldRunEmbeddedAgentInChildProcess(
  opts: RunEmbeddedPiAgentParams,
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
  const channel = normalizeMessageChannel(opts.messageChannel ?? opts.messageProvider);
  return Boolean(channel && isDeliverableMessageChannel(channel));
}

function parseChildEventLine(line: string): EmbeddedAgentChildEvent {
  if (!line.startsWith("{")) {
    throw new Error("non-protocol stdout");
  }
  const event = JSON.parse(line) as Partial<EmbeddedAgentChildEvent>;
  if (!event || typeof event !== "object" || typeof event.type !== "string") {
    throw new Error("auto-reply agent child emitted a malformed event");
  }
  return event as EmbeddedAgentChildEvent;
}

async function applyEmbeddedAgentChildEvent(
  event: EmbeddedAgentChildEvent,
  params: RunEmbeddedPiAgentParams,
): Promise<void> {
  switch (event.type) {
    case "executionStarted":
      params.onExecutionStarted?.();
      return;
    case "partialReply":
      await params.onPartialReply?.(event.payload);
      return;
    case "assistantMessageStart":
      await params.onAssistantMessageStart?.();
      return;
    case "blockReply":
      await params.onBlockReply?.(event.payload);
      return;
    case "blockReplyFlush":
      await params.onBlockReplyFlush?.();
      return;
    case "reasoningStream":
      await params.onReasoningStream?.(event.payload);
      return;
    case "reasoningEnd":
      await params.onReasoningEnd?.();
      return;
    case "toolResult":
      await params.onToolResult?.(event.payload);
      return;
    case "agentEvent":
      await params.onAgentEvent?.(event.payload);
      return;
    case "userMessagePersisted":
      params.onUserMessagePersisted?.(event.payload);
      return;
    case "result":
      if (params.hasRepliedRef && typeof event.hasRepliedRefValue === "boolean") {
        params.hasRepliedRef.value = event.hasRepliedRefValue;
      }
      return;
  }
}

export async function runEmbeddedAgentChildProcess(
  opts: RunEmbeddedPiAgentParams,
): Promise<EmbeddedPiRunResult> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-embedded-agent-child-"));
  await fs.chmod(dir, 0o700).catch(() => undefined);
  const payloadFile = path.join(dir, "payload.json");
  const payload = serializeEmbeddedAgentParams(opts);
  const payloadJson = JSON.stringify(payload);
  log.info("prepared auto-reply agent child payload", {
    sessionKey: opts.sessionKey,
    runId: opts.runId,
    payloadBytes: Buffer.byteLength(payloadJson, "utf-8"),
  });
  await fs.writeFile(payloadFile, payloadJson, { encoding: "utf-8", mode: 0o600 });

  const childArgv = [resolveChildEntrypoint(), "embedded-agent-child", "--payload-file", payloadFile];
  const nice = resolveChildNice();
  const useNice = nice > 0 && process.platform !== "win32";
  const command = useNice ? "/usr/bin/nice" : process.execPath;
  const args = useNice ? ["-n", String(nice), process.execPath, ...childArgv] : childArgv;
  const timeoutMs = resolveChildTimeoutMs({ opts });
  log.info("starting auto-reply agent child process", {
    sessionKey: opts.sessionKey,
    runId: opts.runId,
    channel: opts.messageChannel ?? opts.messageProvider,
    nice: useNice ? nice : 0,
  });

  return await new Promise((resolve, reject) => {
    let stderrTail = "";
    let stdoutTail = "";
    let lineBuffer = "";
    let result: EmbeddedPiRunResult | undefined;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let eventChain: Promise<void> = Promise.resolve();
    let eventError: Error | undefined;
    let ignoredStdoutLines = 0;
    const child = spawn(command, args, {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const cleanup = () => {
      void fs.rm(dir, { force: true, recursive: true });
    };
    const finish = (err?: Error, runResult?: EmbeddedPiRunResult) => {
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
        resolve(runResult!);
      }
    };
    const failFromEventHandler = (err: unknown) => {
      eventError = err instanceof Error ? err : new Error(formatErrorMessage(err));
      child.kill("SIGTERM");
    };
    const queueEvent = (event: EmbeddedAgentChildEvent) => {
      eventChain = eventChain
        .then(async () => {
          await applyEmbeddedAgentChildEvent(event, opts);
        })
        .catch(failFromEventHandler);
    };
    const onAbort = () => {
      child.kill("SIGTERM");
      finish(makeAbortError(`auto-reply agent child aborted for ${opts.sessionKey ?? opts.runId}`));
    };

    timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(
        new Error(
          `auto-reply agent child timed out after ${timeoutMs}ms for ${opts.sessionKey ?? opts.runId}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    opts.abortSignal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk) => {
      const text = chunk.toString();
      stdoutTail = appendBounded(stdoutTail, text);
      lineBuffer += text;
      if (Buffer.byteLength(lineBuffer, "utf-8") > MAX_LINE_BYTES) {
        failFromEventHandler(new Error("auto-reply agent child emitted an oversized event line"));
        return;
      }
      while (true) {
        const newline = lineBuffer.indexOf("\n");
        if (newline === -1) {
          break;
        }
        const line = lineBuffer.slice(0, newline).trim();
        lineBuffer = lineBuffer.slice(newline + 1);
        if (!line) {
          continue;
        }
        try {
          const event = parseChildEventLine(line);
          if (event.type === "result") {
            result = event.result;
          }
          queueEvent(event);
        } catch (err) {
          if (err instanceof Error && err.message === "non-protocol stdout") {
            ignoredStdoutLines += 1;
            stderrTail = appendBounded(stderrTail, `${line}\n`);
            if (ignoredStdoutLines <= 3) {
              log.warn("ignored non-protocol stdout from auto-reply agent child process", {
                sessionKey: opts.sessionKey,
                runId: opts.runId,
                preview: line.slice(0, 240),
              });
            }
            continue;
          }
          failFromEventHandler(
            new Error(
              `auto-reply agent child returned invalid NDJSON: ${formatErrorMessage(err)}; line: ${line.slice(0, 2048)}`,
            ),
          );
          break;
        }
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderrTail = appendBounded(stderrTail, chunk);
    });
    child.on("error", (err) => {
      finish(err);
    });
    child.on("close", (code, signal) => {
      void eventChain
        .then(() => {
          if (settled) {
            return;
          }
          if (eventError) {
            finish(eventError);
            return;
          }
          const leftover = lineBuffer.trim();
          if (leftover) {
            finish(new Error(`auto-reply agent child ended with an incomplete NDJSON line: ${leftover}`));
            return;
          }
          if (code === 0 && result) {
            log.info("auto-reply agent child process completed", {
              sessionKey: opts.sessionKey,
              runId: opts.runId,
            });
            finish(undefined, result);
            return;
          }
          const details = [
            signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`,
            stderrTail.trim() ? `stderr: ${stderrTail.trim()}` : "",
            stdoutTail.trim() ? `stdout: ${stdoutTail.trim()}` : "",
          ]
            .filter(Boolean)
            .join("; ");
          finish(
            new Error(
              `auto-reply agent child failed for ${opts.sessionKey ?? opts.runId}: ${details}`,
            ),
          );
        })
        .catch((err) => finish(err instanceof Error ? err : new Error(formatErrorMessage(err))));
    });
  });
}

export const __testing = {
  applyEmbeddedAgentChildEvent,
  parseChildEventLine,
  parseChildMode,
  resolveChildNice,
  resolveChildTimeoutMs,
  serializeEmbeddedAgentParams,
  shouldRunEmbeddedAgentInChildProcess,
  stripRuntimeOnlyResolvedSkills,
};
