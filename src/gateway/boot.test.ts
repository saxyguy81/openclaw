import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionScope } from "../config/sessions/types.js";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: spawnMock,
  };
});

const { __testing, runBootOnce } = await import("./boot.js");
const { resolveAgentIdFromSessionKey, resolveMainSessionKey } =
  await import("../config/sessions/main-session.js");
const { resolveStorePath } = await import("../config/sessions/paths.js");
const { loadSessionStore, saveSessionStore } = await import("../config/sessions/store.js");

describe("runBootOnce", () => {
  const originalBootEntrypoint = process.env.OPENCLAW_BOOT_MD_ENTRYPOINT;
  const originalBootTimeout = process.env.OPENCLAW_BOOT_MD_CHILD_TIMEOUT_MS;
  const restartChecklistBoot = [
    "# BOOT.md - Gateway Restart Checklist",
    "",
    "First test whether `memory/restart-resume.json` exists. Do not read it unless",
    "the existence check succeeds; a missing file is the normal/no-op state.",
    "",
    "Track update state in `memory/upgrade-status.json`.",
  ].join("\n");

  type BootWorkspaceOptions = {
    bootAsDirectory?: boolean;
    bootContent?: string;
  };
  type MockChild = EventEmitter & {
    kill: ReturnType<typeof vi.fn>;
    pid: number;
    unref: ReturnType<typeof vi.fn>;
  };

  const resolveMainStore = (
    cfg: {
      session?: { store?: string; scope?: SessionScope; mainKey?: string };
      agents?: { list?: Array<{ id?: string; default?: boolean }> };
    } = {},
  ) => {
    const sessionKey = resolveMainSessionKey(cfg);
    const agentId = resolveAgentIdFromSessionKey(sessionKey);
    const storePath = resolveStorePath(cfg.session?.store, { agentId });
    return { sessionKey, storePath };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    spawnMock.mockReset();
    process.env.OPENCLAW_BOOT_MD_ENTRYPOINT = "/tmp/openclaw-entry.js";
    delete process.env.OPENCLAW_BOOT_MD_CHILD_TIMEOUT_MS;
    const { storePath } = resolveMainStore();
    await fs.rm(storePath, { force: true });
  });

  afterEach(() => {
    if (originalBootEntrypoint === undefined) {
      delete process.env.OPENCLAW_BOOT_MD_ENTRYPOINT;
    } else {
      process.env.OPENCLAW_BOOT_MD_ENTRYPOINT = originalBootEntrypoint;
    }
    if (originalBootTimeout === undefined) {
      delete process.env.OPENCLAW_BOOT_MD_CHILD_TIMEOUT_MS;
    } else {
      process.env.OPENCLAW_BOOT_MD_CHILD_TIMEOUT_MS = originalBootTimeout;
    }
  });

  const makeDeps = () => ({
    sendMessageWhatsApp: vi.fn(),
    sendMessageTelegram: vi.fn(),
    sendMessageDiscord: vi.fn(),
    sendMessageSlack: vi.fn(),
    sendMessageSignal: vi.fn(),
    sendMessageIMessage: vi.fn(),
  });

  const withBootWorkspace = async (
    options: BootWorkspaceOptions,
    run: (workspaceDir: string) => Promise<void>,
  ) => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-boot-"));
    try {
      const bootPath = path.join(workspaceDir, "BOOT.md");
      if (options.bootAsDirectory) {
        await fs.mkdir(bootPath, { recursive: true });
      } else if (typeof options.bootContent === "string") {
        await fs.writeFile(bootPath, options.bootContent, "utf-8");
      }
      await run(workspaceDir);
    } finally {
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  };

  const createMockChild = (): MockChild => {
    const child = new EventEmitter() as MockChild;
    child.kill = vi.fn(() => true);
    child.pid = 12345;
    child.unref = vi.fn();
    return child;
  };

  const mockBootChildExit = (options: {
    code?: number;
    signal?: NodeJS.Signals | null;
    stderr?: string;
    beforeClose?: (args: string[]) => Promise<void> | void;
  } = {}) => {
    spawnMock.mockImplementation((_command: string, args: string[]) => {
      const child = createMockChild();
      setImmediate(async () => {
        try {
          await options.beforeClose?.(args);
          child.emit("close", options.code ?? 0, options.signal ?? null);
        } catch (err) {
          child.emit("error", err);
        }
      });
      return child;
    });
  };

  const readArg = (args: string[], flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };

  const writeMemoryFile = async (workspaceDir: string, filename: string, content: string) => {
    const memoryDir = path.join(workspaceDir, "memory");
    await fs.mkdir(memoryDir, { recursive: true });
    await fs.writeFile(path.join(memoryDir, filename), content, "utf-8");
  };

  it("skips when BOOT.md is missing", async () => {
    await withBootWorkspace({}, async (workspaceDir) => {
      await expect(runBootOnce({ cfg: {}, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "skipped",
        reason: "missing",
      });
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  it("returns failed when BOOT.md cannot be read", async () => {
    await withBootWorkspace({ bootAsDirectory: true }, async (workspaceDir) => {
      const result = await runBootOnce({ cfg: {}, deps: makeDeps(), workspaceDir });
      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        expect(result.reason.length).toBeGreaterThan(0);
      }
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  it.each([
    { title: "empty", content: "   \n", reason: "empty" as const },
    { title: "whitespace-only", content: "\n\t ", reason: "empty" as const },
  ])("skips when BOOT.md is $title", async ({ content, reason }) => {
    await withBootWorkspace({ bootContent: content }, async (workspaceDir) => {
      await expect(runBootOnce({ cfg: {}, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "skipped",
        reason,
      });
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  it("builds the BOOT.md child-process invocation", () => {
    const invocation = __testing.buildLocalAgentBootInvocation({
      sessionKey: "agent:main:explicit:boot-session",
      sessionId: "boot-session",
      message: "check boot",
      env: {
        OPENCLAW_BOOT_MD_ENTRYPOINT: "/tmp/openclaw-entry.js",
        OPENCLAW_BOOT_MD_CHILD_TIMEOUT_MS: "600000",
      } as NodeJS.ProcessEnv,
    });

    expect(invocation.command).toBe("/usr/bin/nice");
    expect(invocation.args).toEqual([
      "-n",
      "10",
      process.execPath,
      "/tmp/openclaw-entry.js",
      "agent",
      "--local",
      "--json",
      "--session-key",
      "agent:main:explicit:boot-session",
      "--session-id",
      "boot-session",
      "--message",
      "check boot",
      "--timeout",
      "570",
    ]);
    expect(invocation.timeoutMs).toBe(600_000);
  });

  it("can disable low-priority nice wrapper for the BOOT.md child process", () => {
    const invocation = __testing.buildLocalAgentBootInvocation({
      sessionKey: "agent:main:explicit:boot-session",
      sessionId: "boot-session",
      message: "check boot",
      env: {
        OPENCLAW_BOOT_MD_ENTRYPOINT: "/tmp/openclaw-entry.js",
        OPENCLAW_BOOT_MD_CHILD_NICE: "0",
      } as NodeJS.ProcessEnv,
    });

    expect(invocation.command).toBe(process.execPath);
    expect(invocation.args.slice(0, 2)).toEqual(["/tmp/openclaw-entry.js", "agent"]);
  });

  it("runs agent command in a child process when BOOT.md exists", async () => {
    const content = "Say hello when you wake up.";
    await withBootWorkspace({ bootContent: content }, async (workspaceDir) => {
      mockBootChildExit();
      await expect(runBootOnce({ cfg: {}, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "ran",
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const args = spawnMock.mock.calls[0]?.[1] as string[];
      expect(args).toEqual(
        expect.arrayContaining([
          "agent",
          "--local",
          "--json",
          "--session-key",
          "--message",
        ]),
      );
      const sessionId = readArg(args, "--session-id");
      expect(readArg(args, "--session-key")).toBe(`agent:main:explicit:${sessionId}`);
      const message = readArg(args, "--message");
      expect(message).toContain("BOOT.md:");
      expect(message).toContain(content);
      expect(message).toContain("NO_REPLY");
    });
  });

  it("skips the restart checklist when no resume or upgrade work is pending", async () => {
    await withBootWorkspace({ bootContent: restartChecklistBoot }, async (workspaceDir) => {
      await writeMemoryFile(
        workspaceDir,
        "upgrade-status.json",
        JSON.stringify({
          currentVersion: "2026.5.7",
          targetVersion: "2026.5.7",
          status: "complete",
          failureReason: null,
          nextAction: "None. Already current.",
          questionsForScott: [],
        }),
      );

      await expect(runBootOnce({ cfg: {}, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "skipped",
        reason: "no-actionable-state",
      });
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  it("runs the restart checklist when restart-resume.json exists", async () => {
    await withBootWorkspace({ bootContent: restartChecklistBoot }, async (workspaceDir) => {
      await writeMemoryFile(workspaceDir, "restart-resume.json", JSON.stringify({ threads: [] }));
      mockBootChildExit();

      await expect(runBootOnce({ cfg: {}, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "ran",
      });
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });
  });

  it("runs the restart checklist when upgrade status is actionable", async () => {
    await withBootWorkspace({ bootContent: restartChecklistBoot }, async (workspaceDir) => {
      await writeMemoryFile(
        workspaceDir,
        "upgrade-status.json",
        JSON.stringify({
          currentVersion: "2026.5.7",
          targetVersion: "2026.5.8",
          status: "pending-retry",
          failureReason: "notarget",
          nextAction: "retry after publish",
          questionsForScott: [],
        }),
      );
      mockBootChildExit();

      await expect(runBootOnce({ cfg: {}, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "ran",
      });
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });
  });

  it("returns failed when the child agent command cannot be spawned", async () => {
    await withBootWorkspace({ bootContent: "Wake up and report." }, async (workspaceDir) => {
      spawnMock.mockImplementation(() => {
        throw new Error("spawn denied");
      });
      await expect(runBootOnce({ cfg: {}, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "failed",
        reason: expect.stringContaining("spawn denied"),
      });
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });
  });

  it("uses per-agent session key when agentId is provided", async () => {
    await withBootWorkspace({ bootContent: "Check status." }, async (workspaceDir) => {
      mockBootChildExit();
      const cfg = {};
      const agentId = "ops";
      await expect(runBootOnce({ cfg, deps: makeDeps(), workspaceDir, agentId })).resolves.toEqual({
        status: "ran",
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const args = spawnMock.mock.calls[0]?.[1] as string[];
      expect(readArg(args, "--session-key")).toBe(
        `agent:ops:explicit:${readArg(args, "--session-id")}`,
      );
    });
  });

  it("generates new session ID when no existing session exists", async () => {
    const content = "Say hello when you wake up.";
    await withBootWorkspace({ bootContent: content }, async (workspaceDir) => {
      mockBootChildExit();
      const cfg = {};
      await expect(runBootOnce({ cfg, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "ran",
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const args = spawnMock.mock.calls[0]?.[1] as string[];

      // Verify a boot-style session ID was generated (format: boot-YYYY-MM-DD_HH-MM-SS-xxx-xxxxxxxx)
      expect(readArg(args, "--session-id")).toMatch(
        /^boot-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}-[0-9a-f]{8}$/,
      );
      expect(readArg(args, "--session-key")).toBe(
        `agent:main:explicit:${readArg(args, "--session-id")}`,
      );
    });
  });

  it("uses a fresh boot session ID even when main session mapping already exists", async () => {
    const content = "Say hello when you wake up.";
    await withBootWorkspace({ bootContent: content }, async (workspaceDir) => {
      const cfg = {};
      const { sessionKey, storePath } = resolveMainStore(cfg);
      const existingSessionId = "main-session-abc123";

      await saveSessionStore(storePath, {
        [sessionKey]: {
          sessionId: existingSessionId,
          updatedAt: Date.now(),
        },
      });

      mockBootChildExit();
      await expect(runBootOnce({ cfg, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "ran",
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const args = spawnMock.mock.calls[0]?.[1] as string[];

      expect(readArg(args, "--session-id")).not.toBe(existingSessionId);
      expect(readArg(args, "--session-id")).toMatch(
        /^boot-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}-[0-9a-f]{8}$/,
      );
      expect(readArg(args, "--session-key")).not.toBe(sessionKey);
      expect(readArg(args, "--session-key")).toBe(
        `agent:main:explicit:${readArg(args, "--session-id")}`,
      );
    });
  });

  it("preserves the original main session mapping while boot uses an explicit session key", async () => {
    const content = "Check if the system is healthy.";
    await withBootWorkspace({ bootContent: content }, async (workspaceDir) => {
      const cfg = {};
      const { sessionKey, storePath } = resolveMainStore(cfg);
      const existingSessionId = "main-session-xyz789";

      await saveSessionStore(storePath, {
        [sessionKey]: {
          sessionId: existingSessionId,
          updatedAt: Date.now() - 60_000, // 1 minute ago
        },
      });

      mockBootChildExit();
      await expect(runBootOnce({ cfg, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "ran",
      });

      const restored = loadSessionStore(storePath, { skipCache: true });
      expect(restored[sessionKey]?.sessionId).toBe(existingSessionId);
    });
  });

  it("does not create a main-session mapping when none existed before", async () => {
    await withBootWorkspace({ bootContent: "health check" }, async (workspaceDir) => {
      const cfg = {};
      const { sessionKey, storePath } = resolveMainStore(cfg);

      mockBootChildExit();

      await expect(runBootOnce({ cfg, deps: makeDeps(), workspaceDir })).resolves.toEqual({
        status: "ran",
      });

      const restored = loadSessionStore(storePath, { skipCache: true });
      expect(restored[sessionKey]).toBeUndefined();
    });
  });
});
