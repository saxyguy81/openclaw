import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { buildExplicitSessionIdSessionKey } from "../agents/command/session.js";
import type { CliDeps } from "../cli/deps.types.js";
import {
  resolveAgentIdFromSessionKey,
  resolveMainSessionKey,
} from "../config/sessions/main-session.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

function generateBootSessionId(): string {
  const now = new Date();
  const ts = now.toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
  const suffix = crypto.randomUUID().slice(0, 8);
  return `boot-${ts}-${suffix}`;
}

const log = createSubsystemLogger("gateway/boot");
const BOOT_FILENAME = "BOOT.md";
const MEMORY_DIRNAME = "memory";
const RESTART_RESUME_FILENAME = "restart-resume.json";
const UPGRADE_STATUS_FILENAME = "upgrade-status.json";
const DEFAULT_BOOT_CHILD_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_BOOT_CHILD_NICE = 10;
const CHILD_ENTRYPOINT_ENV = "OPENCLAW_BOOT_MD_ENTRYPOINT";
const CHILD_TIMEOUT_MS_ENV = "OPENCLAW_BOOT_MD_CHILD_TIMEOUT_MS";
const CHILD_NICE_ENV = "OPENCLAW_BOOT_MD_CHILD_NICE";

export type BootRunResult =
  | { status: "skipped"; reason: "missing" | "empty" | "no-actionable-state" }
  | { status: "ran" }
  | { status: "failed"; reason: string };

function buildBootPrompt(content: string) {
  return [
    "You are running a boot check. Follow BOOT.md instructions exactly.",
    "",
    "BOOT.md:",
    content,
    "",
    "If BOOT.md asks you to send a message, use the message tool (action=send with channel + target).",
    "Use the `target` field (not `to`) for message tool destinations.",
    `After sending with the message tool, reply with ONLY: ${SILENT_REPLY_TOKEN}.`,
    `If nothing needs attention, reply with ONLY: ${SILENT_REPLY_TOKEN}.`,
  ].join("\n");
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function parseNiceValue(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(0, Math.min(20, Math.floor(parsed)));
}

function resolveBootEntrypoint(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[CHILD_ENTRYPOINT_ENV]?.trim();
  if (override) {
    return override;
  }
  const argvEntry = process.argv[1]?.trim();
  if (argvEntry) {
    return argvEntry;
  }
  throw new Error("cannot resolve OpenClaw entrypoint for BOOT.md child process");
}

function buildLocalAgentBootInvocation(params: {
  agentId?: string;
  sessionKey: string;
  sessionId: string;
  message: string;
  env?: NodeJS.ProcessEnv;
}): { command: string; args: string[]; timeoutMs: number } {
  const env = params.env ?? process.env;
  const timeoutMs = parsePositiveInteger(env[CHILD_TIMEOUT_MS_ENV], DEFAULT_BOOT_CHILD_TIMEOUT_MS);
  const agentTimeoutSeconds = Math.max(1, Math.floor(timeoutMs / 1000) - 30);
  const nodeArgs = [
    resolveBootEntrypoint(env),
    "agent",
    "--local",
    "--json",
    "--session-key",
    params.sessionKey,
    "--session-id",
    params.sessionId,
    "--message",
    params.message,
    "--timeout",
    String(agentTimeoutSeconds),
  ];
  const nice = parseNiceValue(env[CHILD_NICE_ENV], DEFAULT_BOOT_CHILD_NICE);
  if (nice > 0 && process.platform !== "win32") {
    return {
      command: "/usr/bin/nice",
      args: ["-n", String(nice), process.execPath, ...nodeArgs],
      timeoutMs,
    };
  }
  return {
    command: process.execPath,
    args: nodeArgs,
    timeoutMs,
  };
}

function buildBootSessionKey(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  sessionId: string;
}): string {
  const agentId = params.agentId ?? resolveAgentIdFromSessionKey(resolveMainSessionKey(params.cfg));
  return buildExplicitSessionIdSessionKey({ agentId, sessionId: params.sessionId });
}

function startBootInChildProcess(params: {
  sessionKey: string;
  sessionId: string;
  message: string;
}): { pid?: number } {
  const invocation = buildLocalAgentBootInvocation(params);
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const child = spawn(invocation.command, invocation.args, {
    env: process.env,
    stdio: ["ignore", "ignore", "ignore"],
    windowsHide: true,
  });

  const finish = () => {
    if (settled) {
      return false;
    }
    settled = true;
    if (timer) {
      clearTimeout(timer);
    }
    return true;
  };

  timer = setTimeout(() => {
    if (!finish()) {
      return;
    }
    log.warn("boot: child process timed out; terminating", {
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      pid: child.pid,
      timeoutMs: invocation.timeoutMs,
    });
    child.kill("SIGTERM");
  }, invocation.timeoutMs);
  timer.unref?.();

  child.on("error", (err) => {
    if (!finish()) {
      return;
    }
    log.error(`boot: child process failed to start: ${formatErrorMessage(err)}`, {
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      pid: child.pid,
    });
  });
  child.on("close", (code, signal) => {
    if (!finish()) {
      return;
    }
    if (code === 0) {
      log.debug("boot: child process completed", {
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        pid: child.pid,
      });
      return;
    }
    log.error("boot: child process exited unsuccessfully", {
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      pid: child.pid,
      code,
      signal,
    });
  });
  child.unref();
  return { pid: child.pid };
}

async function loadBootFile(
  workspaceDir: string,
): Promise<{ content?: string; status: "ok" | "missing" | "empty" }> {
  const bootPath = path.join(workspaceDir, BOOT_FILENAME);
  try {
    const content = await fs.readFile(bootPath, "utf-8");
    const trimmed = content.trim();
    if (!trimmed) {
      return { status: "empty" };
    }
    return { status: "ok", content: trimmed };
  } catch (err) {
    const anyErr = err as { code?: string };
    if (anyErr.code === "ENOENT") {
      return { status: "missing" };
    }
    throw err;
  }
}

function isNoopAwareRestartChecklist(content: string): boolean {
  return (
    content.includes(`memory/${RESTART_RESUME_FILENAME}`) &&
    content.includes(`memory/${UPGRADE_STATUS_FILENAME}`) &&
    /normal\/no-op state/i.test(content)
  );
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (err) {
    const anyErr = err as { code?: string };
    if (anyErr.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function isActionableUpgradeStatus(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return true;
  }
  const record = value as Record<string, unknown>;
  const status = nonEmptyString(record.status)?.toLowerCase();
  if (status && status !== "complete") {
    return true;
  }
  const failureReason = nonEmptyString(record.failureReason);
  if (failureReason && failureReason.toLowerCase() !== "null") {
    return true;
  }
  const questionsForScott = record.questionsForScott;
  if (Array.isArray(questionsForScott) && questionsForScott.length > 0) {
    return true;
  }
  const currentVersion = nonEmptyString(record.currentVersion);
  const targetVersion = nonEmptyString(record.targetVersion);
  if (currentVersion && targetVersion && currentVersion !== targetVersion) {
    return true;
  }
  const latestAvailable = nonEmptyString(record.latestAvailable);
  if (currentVersion && latestAvailable && currentVersion !== latestAvailable) {
    return true;
  }
  const nextAction = nonEmptyString(record.nextAction);
  return Boolean(nextAction && !/^none\b/i.test(nextAction));
}

async function hasActionableBootState(workspaceDir: string): Promise<boolean> {
  const memoryDir = path.join(workspaceDir, MEMORY_DIRNAME);
  if (await pathExists(path.join(memoryDir, RESTART_RESUME_FILENAME))) {
    return true;
  }

  const upgradeStatusPath = path.join(memoryDir, UPGRADE_STATUS_FILENAME);
  let rawUpgradeStatus: string;
  try {
    rawUpgradeStatus = await fs.readFile(upgradeStatusPath, "utf-8");
  } catch (err) {
    const anyErr = err as { code?: string };
    if (anyErr.code === "ENOENT") {
      return false;
    }
    log.warn("boot: upgrade status exists but could not be read; running BOOT.md check", {
      upgradeStatusPath,
      error: formatErrorMessage(err),
    });
    return true;
  }

  const trimmed = rawUpgradeStatus.trim();
  if (!trimmed) {
    return false;
  }
  try {
    return isActionableUpgradeStatus(JSON.parse(trimmed));
  } catch (err) {
    log.warn("boot: upgrade status JSON is invalid; running BOOT.md check", {
      upgradeStatusPath,
      error: formatErrorMessage(err),
    });
    return true;
  }
}

export async function runBootOnce(params: {
  cfg: OpenClawConfig;
  deps: CliDeps;
  workspaceDir: string;
  agentId?: string;
}): Promise<BootRunResult> {
  let result: Awaited<ReturnType<typeof loadBootFile>>;
  try {
    result = await loadBootFile(params.workspaceDir);
  } catch (err) {
    const message = formatErrorMessage(err);
    log.error(`boot: failed to read ${BOOT_FILENAME}: ${message}`);
    return { status: "failed", reason: message };
  }

  if (result.status === "missing" || result.status === "empty") {
    return { status: "skipped", reason: result.status };
  }

  if (
    isNoopAwareRestartChecklist(result.content ?? "") &&
    !(await hasActionableBootState(params.workspaceDir))
  ) {
    return { status: "skipped", reason: "no-actionable-state" };
  }

  const message = buildBootPrompt(result.content ?? "");
  const sessionId = generateBootSessionId();
  const sessionKey = buildBootSessionKey({
    cfg: params.cfg,
    agentId: params.agentId,
    sessionId,
  });

  try {
    const child = startBootInChildProcess({
      message,
      sessionKey,
      sessionId,
    });
    log.info("boot: started BOOT.md agent check in detached child process", {
      sessionKey,
      sessionId,
      pid: child.pid,
    });
  } catch (err) {
    const reason = formatErrorMessage(err);
    log.error(`boot: failed to start agent child: ${reason}`);
    return { status: "failed", reason };
  }

  return { status: "ran" };
}

export const __testing = {
  buildLocalAgentBootInvocation,
  buildBootSessionKey,
  isActionableUpgradeStatus,
  isNoopAwareRestartChecklist,
};
