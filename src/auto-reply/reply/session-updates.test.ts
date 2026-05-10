import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  buildWorkspaceSkillSnapshotMock,
  ensureSkillsWatcherMock,
  getSkillsSnapshotVersionMock,
  shouldRefreshSnapshotForVersionMock,
  getRemoteSkillEligibilityMock,
  resolveAgentConfigMock,
  resolveSessionAgentIdMock,
  resolveAgentIdFromSessionKeyMock,
} = vi.hoisted(() => ({
  buildWorkspaceSkillSnapshotMock: vi.fn(() => ({ prompt: "", skills: [], resolvedSkills: [] })),
  ensureSkillsWatcherMock: vi.fn(),
  getSkillsSnapshotVersionMock: vi.fn(() => 0),
  shouldRefreshSnapshotForVersionMock: vi.fn(() => false),
  getRemoteSkillEligibilityMock: vi.fn(() => ({
    platforms: [],
    hasBin: () => false,
    hasAnyBin: () => false,
  })),
  resolveAgentConfigMock: vi.fn(() => undefined),
  resolveSessionAgentIdMock: vi.fn(() => "writer"),
  resolveAgentIdFromSessionKeyMock: vi.fn(() => "main"),
}));

vi.mock("../../agents/agent-scope.js", () => ({
  resolveAgentConfig: resolveAgentConfigMock,
  resolveSessionAgentId: resolveSessionAgentIdMock,
}));

vi.mock("../../agents/skills.js", () => ({
  buildWorkspaceSkillSnapshot: buildWorkspaceSkillSnapshotMock,
}));

vi.mock("../../agents/skills/refresh.js", () => ({
  ensureSkillsWatcher: ensureSkillsWatcherMock,
  getSkillsSnapshotVersion: getSkillsSnapshotVersionMock,
  shouldRefreshSnapshotForVersion: shouldRefreshSnapshotForVersionMock,
}));

vi.mock("../../config/sessions.js", () => ({
  updateSessionStore: vi.fn(),
  resolveSessionFilePath: vi.fn(),
  resolveSessionFilePathOptions: vi.fn(),
}));

vi.mock("../../infra/skills-remote.js", () => ({
  getRemoteSkillEligibility: getRemoteSkillEligibilityMock,
}));

vi.mock("../../routing/session-key.js", () => ({
  normalizeAgentId: (id: string) => id,
  normalizeMainKey: (key?: string) => key ?? "main",
  resolveAgentIdFromSessionKey: resolveAgentIdFromSessionKeyMock,
}));

const { ensureSkillSnapshot } = await import("./session-updates.js");

describe("ensureSkillSnapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    buildWorkspaceSkillSnapshotMock.mockReturnValue({ prompt: "", skills: [], resolvedSkills: [] });
    getSkillsSnapshotVersionMock.mockReturnValue(0);
    shouldRefreshSnapshotForVersionMock.mockReturnValue(false);
    getRemoteSkillEligibilityMock.mockReturnValue({
      platforms: [],
      hasBin: () => false,
      hasAnyBin: () => false,
    });
    resolveAgentConfigMock.mockReturnValue(undefined);
    resolveSessionAgentIdMock.mockReturnValue("writer");
    resolveAgentIdFromSessionKeyMock.mockReturnValue("main");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses config-aware session agent resolution for legacy session keys", async () => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");

    await ensureSkillSnapshot({
      sessionKey: "main",
      isFirstTurnInSession: false,
      workspaceDir: "/tmp/workspace",
      cfg: {
        agents: {
          list: [{ id: "writer", default: true }],
        },
      },
    });

    expect(resolveSessionAgentIdMock).toHaveBeenCalledWith({
      sessionKey: "main",
      config: {
        agents: {
          list: [{ id: "writer", default: true }],
        },
      },
    });
    expect(buildWorkspaceSkillSnapshotMock).toHaveBeenCalledWith(
      "/tmp/workspace",
      expect.objectContaining({ agentId: "writer" }),
    );
    expect(resolveAgentIdFromSessionKeyMock).not.toHaveBeenCalled();
  });

  it("does not hydrate cached resolved skills when deferred to a child process", async () => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    const sessionKey = "agent:main:slack:channel:c123";
    const sessionEntry = {
      sessionId: "session-1",
      updatedAt: 1,
      skillsSnapshot: {
        prompt: "cached prompt",
        skills: [{ name: "cached" }],
        version: 0,
      },
    };

    const result = await ensureSkillSnapshot({
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      isFirstTurnInSession: false,
      workspaceDir: "/tmp/workspace",
      cfg: {},
      deferResolvedSkills: true,
    });

    expect(buildWorkspaceSkillSnapshotMock).not.toHaveBeenCalled();
    expect(result.skillsSnapshot).toEqual(sessionEntry.skillsSnapshot);
    expect(result.skillsSnapshot).not.toHaveProperty("resolvedSkills");
  });

  it("strips freshly built resolved skills when deferred to a child process", async () => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    shouldRefreshSnapshotForVersionMock.mockReturnValue(true);
    buildWorkspaceSkillSnapshotMock.mockReturnValue({
      prompt: "fresh prompt",
      skills: [{ name: "fresh" }],
      resolvedSkills: [{ name: "fresh", content: "large body" }],
      version: 1,
    });

    const result = await ensureSkillSnapshot({
      sessionKey: "agent:main:slack:channel:c123",
      isFirstTurnInSession: false,
      workspaceDir: "/tmp/workspace",
      cfg: {},
      deferResolvedSkills: true,
    });

    expect(buildWorkspaceSkillSnapshotMock).toHaveBeenCalledTimes(1);
    expect(result.skillsSnapshot).toMatchObject({
      prompt: "fresh prompt",
      skills: [{ name: "fresh" }],
      version: 1,
    });
    expect(result.skillsSnapshot).not.toHaveProperty("resolvedSkills");
  });
});
