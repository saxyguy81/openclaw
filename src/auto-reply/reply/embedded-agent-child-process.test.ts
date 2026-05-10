import { describe, expect, it, vi } from "vitest";
import type { RunEmbeddedPiAgentParams } from "../../agents/pi-embedded-runner/run/params.js";
import { __testing } from "./embedded-agent-child-process.js";

const baseParams = {
  sessionId: "session",
  sessionKey: "agent:main:slack:channel:c123",
  sessionFile: "/tmp/session.jsonl",
  workspaceDir: "/tmp/workspace",
  prompt: "ping",
  timeoutMs: 60_000,
  runId: "run-1",
  senderIsOwner: true,
  messageChannel: "slack",
  messageProvider: "slack",
} satisfies Partial<RunEmbeddedPiAgentParams> as RunEmbeddedPiAgentParams;

describe("auto-reply embedded agent child process selection", () => {
  it("offloads deliverable channel runs by default outside tests", () => {
    expect(__testing.shouldRunEmbeddedAgentInChildProcess(baseParams, {})).toBe(true);
  });

  it("does not offload internal, model probe, test, or disabled runs", () => {
    expect(
      __testing.shouldRunEmbeddedAgentInChildProcess(
        {
          ...baseParams,
          messageChannel: "internal",
          messageProvider: "internal",
        },
        {},
      ),
    ).toBe(false);
    expect(__testing.shouldRunEmbeddedAgentInChildProcess({ ...baseParams, modelRun: true }, {}))
      .toBe(false);
    expect(__testing.shouldRunEmbeddedAgentInChildProcess(baseParams, { NODE_ENV: "test" })).toBe(
      false,
    );
    expect(
      __testing.shouldRunEmbeddedAgentInChildProcess(baseParams, {
        OPENCLAW_AUTO_REPLY_AGENT_CHILD_MODE: "off",
      }),
    ).toBe(false);
  });

  it("serializes only child-safe fields and snapshots tool-result gates", () => {
    const abortController = new AbortController();
    const payload = __testing.serializeEmbeddedAgentParams({
      ...baseParams,
      abortSignal: abortController.signal,
      replyOperation: { abortSignal: abortController.signal } as RunEmbeddedPiAgentParams["replyOperation"],
      enqueue: vi.fn(),
      shouldEmitToolResult: () => true,
      shouldEmitToolOutput: () => false,
      hasRepliedRef: { value: true },
      onPartialReply: vi.fn(),
      onToolResult: vi.fn(),
    });

    expect(payload.shouldEmitToolResult).toBe(true);
    expect(payload.shouldEmitToolOutput).toBe(false);
    expect(payload.params).not.toHaveProperty("abortSignal");
    expect(payload.params).not.toHaveProperty("replyOperation");
    expect(payload.params).not.toHaveProperty("enqueue");
    expect(payload.params).not.toHaveProperty("onPartialReply");
    expect(payload.params.hasRepliedRef).toEqual({ value: true });
  });

  it("strips runtime-only resolved skills before child payload serialization", () => {
    const payload = __testing.serializeEmbeddedAgentParams({
      ...baseParams,
      skillsSnapshot: {
        prompt: "Use available skills.",
        skills: [{ name: "gog", description: "Google docs helper" }],
        resolvedSkills: [
          {
            name: "gog",
            path: "/tmp/SKILL.md",
            content: "x".repeat(100_000),
          },
        ],
        version: 1,
      } as unknown as RunEmbeddedPiAgentParams["skillsSnapshot"],
    });

    expect(payload.params.skillsSnapshot).toMatchObject({
      prompt: "Use available skills.",
      version: 1,
    });
    expect(payload.params.skillsSnapshot).not.toHaveProperty("resolvedSkills");
    expect(JSON.stringify(payload).length).toBeLessThan(2_000);
  });

  it("replays child callback events and updates parent reply state", async () => {
    const calls: string[] = [];
    const params: RunEmbeddedPiAgentParams = {
      ...baseParams,
      hasRepliedRef: { value: false },
      onPartialReply: async (payload) => {
        calls.push(`partial:${payload.text}`);
      },
      onBlockReply: async (payload) => {
        calls.push(`block:${payload.text}`);
      },
      onAgentEvent: async (payload) => {
        calls.push(`event:${payload.stream}`);
      },
    };

    await __testing.applyEmbeddedAgentChildEvent(
      { type: "partialReply", payload: { text: "one" } },
      params,
    );
    await __testing.applyEmbeddedAgentChildEvent(
      { type: "blockReply", payload: { text: "two" } },
      params,
    );
    await __testing.applyEmbeddedAgentChildEvent(
      { type: "agentEvent", payload: { stream: "tool", data: { phase: "start" } } },
      params,
    );
    await __testing.applyEmbeddedAgentChildEvent(
      { type: "result", result: { meta: { durationMs: 1 } }, hasRepliedRefValue: true },
      params,
    );

    expect(calls).toEqual(["partial:one", "block:two", "event:tool"]);
    expect(params.hasRepliedRef?.value).toBe(true);
  });

  it("derives child timeout from embedded run timeout with a guard band", () => {
    expect(__testing.resolveChildTimeoutMs({ opts: { ...baseParams, timeoutMs: 60_000 }, env: {} }))
      .toBe(90_000);
    expect(
      __testing.resolveChildTimeoutMs({
        opts: baseParams,
        env: { OPENCLAW_AUTO_REPLY_AGENT_CHILD_TIMEOUT_MS: "12345" },
      }),
    ).toBe(12_345);
  });

  it("defaults child process scheduling to low priority but allows disabling it", () => {
    expect(__testing.resolveChildNice({})).toBe(10);
    expect(__testing.resolveChildNice({ OPENCLAW_AUTO_REPLY_AGENT_CHILD_NICE: "0" })).toBe(0);
    expect(__testing.resolveChildNice({ OPENCLAW_AUTO_REPLY_AGENT_CHILD_NICE: "5" })).toBe(5);
  });

  it("treats plain stdout from plugins as non-protocol output", () => {
    expect(() => __testing.parseChildEventLine("[plugins] Prompt Preprocessor plugin registered"))
      .toThrow(/non-protocol stdout/);
    expect(
      __testing.parseChildEventLine(
        JSON.stringify({ type: "result", result: { meta: { durationMs: 1 } } }),
      ),
    ).toMatchObject({ type: "result" });
  });
});
