import { setTimeout as sleep } from "node:timers/promises";
import { listAgentIds, resolveAgentWorkspaceDir } from "../../../agents/agent-scope.js";
import { createDefaultDeps } from "../../../cli/deps.js";
import { runBootOnce } from "../../../gateway/boot.js";
import { runStartupTasks, type StartupTask } from "../../../gateway/startup-tasks.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import type { HookHandler } from "../../hooks.js";
import { isGatewayStartupEvent } from "../../internal-hooks.js";

const log = createSubsystemLogger("hooks/boot-md");
const BOOT_MD_STARTUP_GRACE_MS_ENV = "OPENCLAW_BOOT_MD_STARTUP_GRACE_MS";
const AGENT_STARTUP_GRACE_MS_ENV = "OPENCLAW_AGENT_STARTUP_GRACE_MS";
const DEFAULT_AGENT_STARTUP_GRACE_MS = 30_000;
const DEFAULT_BOOT_MD_STARTUP_GRACE_BUFFER_MS = 120_000;

function parseGraceMs(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return undefined;
  }
  return Math.floor(parsed);
}

function resolveBootMdStartupGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const explicitGrace = parseGraceMs(env[BOOT_MD_STARTUP_GRACE_MS_ENV]);
  if (explicitGrace !== undefined) {
    return explicitGrace;
  }
  if (env.VITEST || env.NODE_ENV === "test") {
    return 0;
  }
  const agentGrace =
    parseGraceMs(env[AGENT_STARTUP_GRACE_MS_ENV]) ?? DEFAULT_AGENT_STARTUP_GRACE_MS;
  return agentGrace + DEFAULT_BOOT_MD_STARTUP_GRACE_BUFFER_MS;
}

async function waitForStartupGrace(): Promise<void> {
  const delayMs = resolveBootMdStartupGraceMs();
  if (delayMs <= 0) {
    return;
  }
  log.debug("boot-md startup delayed until agent startup grace elapses", { delayMs });
  await sleep(delayMs, undefined, { ref: false });
}

const runBootChecklist: HookHandler = async (event) => {
  if (!isGatewayStartupEvent(event)) {
    return;
  }

  if (!event.context.cfg) {
    return;
  }

  const cfg = event.context.cfg;
  const deps = event.context.deps ?? createDefaultDeps();
  const seenWorkspaces = new Set<string>();
  const tasks: StartupTask[] = listAgentIds(cfg)
    .map((agentId) => {
      const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
      return { agentId, workspaceDir };
    })
    .filter(({ workspaceDir }) => {
      if (seenWorkspaces.has(workspaceDir)) {
        return false;
      }
      seenWorkspaces.add(workspaceDir);
      return true;
    })
    .map(({ agentId, workspaceDir }) => ({
      source: "boot-md" as const,
      agentId,
      workspaceDir,
      run: () => runBootOnce({ cfg, deps, workspaceDir, agentId }),
    }));

  await waitForStartupGrace();
  await runStartupTasks({ tasks, log });
};

export const __testing = {
  resolveBootMdStartupGraceMs,
};

export default runBootChecklist;
