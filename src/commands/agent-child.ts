import fs from "node:fs/promises";
import { agentCommandFromIngress } from "../agents/agent-command.js";
import type { AgentCommandIngressOpts } from "../agents/command/types.js";
import type { CliDeps } from "../cli/deps.types.js";
import { routeLogsToStderr } from "../logging/console.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { normalizeOptionalString } from "../shared/string-coerce.js";

type AgentChildCliOpts = {
  payloadFile?: string;
};

function assertIngressPayload(value: unknown): AgentCommandIngressOpts {
  if (!value || typeof value !== "object") {
    throw new Error("agent-child payload must be a JSON object");
  }
  const payload = value as Partial<AgentCommandIngressOpts>;
  if (typeof payload.message !== "string" || !payload.message.trim()) {
    throw new Error("agent-child payload requires message");
  }
  if (typeof payload.senderIsOwner !== "boolean") {
    throw new Error("agent-child payload requires senderIsOwner");
  }
  if (typeof payload.allowModelOverride !== "boolean") {
    throw new Error("agent-child payload requires allowModelOverride");
  }
  return payload as AgentCommandIngressOpts;
}

export async function agentChildCommand(
  opts: AgentChildCliOpts,
  runtime: RuntimeEnv,
  deps?: CliDeps,
) {
  routeLogsToStderr();
  const payloadFile = normalizeOptionalString(opts.payloadFile);
  if (!payloadFile) {
    throw new Error("--payload-file is required");
  }
  const raw = await fs.readFile(payloadFile, "utf-8");
  const payload = assertIngressPayload(JSON.parse(raw));
  const result = await agentCommandFromIngress(payload, runtime, deps);
  writeRuntimeJson(runtime, result);
  return result;
}

export const __testing = {
  assertIngressPayload,
};
