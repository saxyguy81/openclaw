import fs from "node:fs/promises";
import util from "node:util";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import type { RunEmbeddedPiAgentParams } from "../agents/pi-embedded-runner/run/params.js";
import type { EmbeddedPiRunResult } from "../agents/pi-embedded-runner/types.js";
import type { EmbeddedAgentChildPayload } from "../auto-reply/reply/embedded-agent-child-process.js";
import type { CliDeps } from "../cli/deps.types.js";
import { routeLogsToStderr } from "../logging/console.js";
import type { RuntimeEnv } from "../runtime.js";
import { normalizeOptionalString } from "../shared/string-coerce.js";

type EmbeddedAgentChildCliOpts = {
  payloadFile?: string;
};

const MAX_TRANSPORT_STRING_CHARS_ENV = "OPENCLAW_AUTO_REPLY_AGENT_CHILD_MAX_TRANSPORT_STRING_CHARS";
const DEFAULT_MAX_TRANSPORT_STRING_CHARS = 512 * 1024;
const MAX_TRANSPORT_DEPTH = 12;
const MAX_TRANSPORT_ARRAY_ITEMS = 500;
const MAX_TRANSPORT_OBJECT_KEYS = 500;

type ChildEvent =
  | { type: "executionStarted" }
  | { type: "partialReply"; payload: { text?: string; mediaUrls?: string[] } }
  | { type: "assistantMessageStart" }
  | { type: "blockReply"; payload: unknown }
  | { type: "blockReplyFlush" }
  | { type: "reasoningStream"; payload: { text?: string; mediaUrls?: string[] } }
  | { type: "reasoningEnd" }
  | { type: "toolResult"; payload: unknown }
  | { type: "agentEvent"; payload: { stream: string; data: Record<string, unknown>; sessionKey?: string } }
  | { type: "userMessagePersisted"; payload: unknown }
  | { type: "result"; result: EmbeddedPiRunResult; hasRepliedRefValue?: boolean }
  | { type: "error"; error: { name?: string; message: string; stack?: string } };

function assertEmbeddedAgentPayload(value: unknown): EmbeddedAgentChildPayload {
  if (!value || typeof value !== "object") {
    throw new Error("embedded-agent-child payload must be a JSON object");
  }
  const payload = value as Partial<EmbeddedAgentChildPayload>;
  if (!payload.params || typeof payload.params !== "object") {
    throw new Error("embedded-agent-child payload requires params");
  }
  const params = payload.params as Partial<RunEmbeddedPiAgentParams>;
  if (typeof params.sessionId !== "string" || !params.sessionId.trim()) {
    throw new Error("embedded-agent-child payload requires params.sessionId");
  }
  if (typeof params.sessionFile !== "string" || !params.sessionFile.trim()) {
    throw new Error("embedded-agent-child payload requires params.sessionFile");
  }
  if (typeof params.workspaceDir !== "string" || !params.workspaceDir.trim()) {
    throw new Error("embedded-agent-child payload requires params.workspaceDir");
  }
  if (typeof params.prompt !== "string") {
    throw new Error("embedded-agent-child payload requires params.prompt");
  }
  if (typeof params.timeoutMs !== "number" || !Number.isFinite(params.timeoutMs)) {
    throw new Error("embedded-agent-child payload requires params.timeoutMs");
  }
  if (typeof params.runId !== "string" || !params.runId.trim()) {
    throw new Error("embedded-agent-child payload requires params.runId");
  }
  if (typeof params.senderIsOwner !== "boolean") {
    throw new Error("embedded-agent-child payload requires params.senderIsOwner");
  }
  return payload as EmbeddedAgentChildPayload;
}

function serializeError(error: unknown): { name?: string; message: string; stack?: string } {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return { message: String(error) };
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function resolveMaxTransportStringChars(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInteger(
    env[MAX_TRANSPORT_STRING_CHARS_ENV],
    DEFAULT_MAX_TRANSPORT_STRING_CHARS,
  );
}

function truncateStringForTransport(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  const omitted = value.length - maxChars;
  return `${value.slice(0, maxChars)}\n[openclaw transport truncated ${omitted} chars]`;
}

function compactForChildTransport(
  value: unknown,
  opts: { maxStringChars: number; depth?: number },
): unknown {
  const depth = opts.depth ?? 0;
  if (typeof value === "string") {
    return truncateStringForTransport(value, opts.maxStringChars);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_TRANSPORT_DEPTH) {
    return "[openclaw transport truncated nested object]";
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_TRANSPORT_ARRAY_ITEMS)
      .map((item) =>
        compactForChildTransport(item, {
          maxStringChars: opts.maxStringChars,
          depth: depth + 1,
        }),
      );
  }
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_TRANSPORT_OBJECT_KEYS) {
      out.__openclawTransportTruncatedKeys = true;
      break;
    }
    count += 1;
    out[key] = compactForChildTransport(item, {
      maxStringChars: opts.maxStringChars,
      depth: depth + 1,
    });
  }
  return out;
}

function compactEmbeddedRunResultForTransport(
  result: EmbeddedPiRunResult,
  env: NodeJS.ProcessEnv = process.env,
): EmbeddedPiRunResult {
  return compactForChildTransport(result, {
    maxStringChars: resolveMaxTransportStringChars(env),
  }) as EmbeddedPiRunResult;
}

function installChildConsoleStderrRouting(): void {
  const write = (...args: unknown[]) => {
    process.stderr.write(`${util.format(...args)}\n`);
  };
  console.log = write;
  console.info = write;
  console.warn = write;
  console.error = write;
  console.debug = write;
  console.trace = write;
}

async function emitChildEvent(event: ChildEvent): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(event)}\n`, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

function buildChildParams(payload: EmbeddedAgentChildPayload): RunEmbeddedPiAgentParams {
  return {
    ...payload.params,
    cleanupBundleMcpOnRunEnd: true,
    shouldEmitToolResult:
      typeof payload.shouldEmitToolResult === "boolean"
        ? () => payload.shouldEmitToolResult === true
        : undefined,
    shouldEmitToolOutput:
      typeof payload.shouldEmitToolOutput === "boolean"
        ? () => payload.shouldEmitToolOutput === true
        : undefined,
    onExecutionStarted: () => {
      void emitChildEvent({ type: "executionStarted" });
    },
    onPartialReply: async (payload) => {
      await emitChildEvent({ type: "partialReply", payload });
    },
    onAssistantMessageStart: async () => {
      await emitChildEvent({ type: "assistantMessageStart" });
    },
    onBlockReply: async (payload) => {
      await emitChildEvent({ type: "blockReply", payload });
    },
    onBlockReplyFlush: async () => {
      await emitChildEvent({ type: "blockReplyFlush" });
    },
    onReasoningStream: async (payload) => {
      await emitChildEvent({ type: "reasoningStream", payload });
    },
    onReasoningEnd: async () => {
      await emitChildEvent({ type: "reasoningEnd" });
    },
    onToolResult: async (payload) => {
      await emitChildEvent({ type: "toolResult", payload });
    },
    onAgentEvent: async (payload) => {
      await emitChildEvent({ type: "agentEvent", payload });
    },
    onUserMessagePersisted: (payload) => {
      void emitChildEvent({ type: "userMessagePersisted", payload });
    },
  };
}

export async function embeddedAgentChildCommand(
  opts: EmbeddedAgentChildCliOpts,
  _runtime: RuntimeEnv,
  _deps?: CliDeps,
) {
  routeLogsToStderr();
  installChildConsoleStderrRouting();
  const payloadFile = normalizeOptionalString(opts.payloadFile);
  if (!payloadFile) {
    throw new Error("--payload-file is required");
  }
  const raw = await fs.readFile(payloadFile, "utf-8");
  const payload = assertEmbeddedAgentPayload(JSON.parse(raw));
  try {
    const childParams = buildChildParams(payload);
    const result = await runEmbeddedPiAgent(childParams);
    await emitChildEvent({
      type: "result",
      result: compactEmbeddedRunResultForTransport(result),
      hasRepliedRefValue: childParams.hasRepliedRef?.value,
    });
    return result;
  } catch (error) {
    await emitChildEvent({ type: "error", error: serializeError(error) }).catch(() => undefined);
    throw error;
  }
}

export const __testing = {
  assertEmbeddedAgentPayload,
  buildChildParams,
  compactEmbeddedRunResultForTransport,
  installChildConsoleStderrRouting,
};
