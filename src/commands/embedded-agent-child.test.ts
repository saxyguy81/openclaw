import { describe, expect, it } from "vitest";
import { __testing } from "./embedded-agent-child.js";

const basePayload = {
  params: {
    sessionId: "session",
    sessionFile: "/tmp/session.jsonl",
    workspaceDir: "/tmp/workspace",
    prompt: "ping",
    timeoutMs: 60_000,
    runId: "run-1",
    senderIsOwner: false,
  },
};

describe("embedded-agent-child payload validation", () => {
  it("requires trust and run identity fields", () => {
    expect(() =>
      __testing.assertEmbeddedAgentPayload({
        params: {
          ...basePayload.params,
          senderIsOwner: undefined,
        },
      }),
    ).toThrow(/senderIsOwner/);
    expect(() =>
      __testing.assertEmbeddedAgentPayload({
        params: {
          ...basePayload.params,
          runId: "",
        },
      }),
    ).toThrow(/runId/);
  });

  it("accepts a valid serialized embedded run payload", () => {
    expect(__testing.assertEmbeddedAgentPayload(basePayload)).toMatchObject(basePayload);
  });

  it("reconstructs constant tool-result gate callbacks", () => {
    const params = __testing.buildChildParams({
      ...basePayload,
      shouldEmitToolResult: true,
      shouldEmitToolOutput: false,
    });
    expect(params.shouldEmitToolResult?.()).toBe(true);
    expect(params.shouldEmitToolOutput?.()).toBe(false);
    expect(params.cleanupBundleMcpOnRunEnd).toBe(true);
  });

  it("compacts large run-result strings before stdout transport", () => {
    const compacted = __testing.compactEmbeddedRunResultForTransport(
      {
        payloads: [{ text: "ok" }],
        meta: {
          durationMs: 1,
          finalPromptText: "x".repeat(100),
          executionTrace: {
            prompt: "y".repeat(100),
          } as never,
        },
        diagnosticTrace: {
          events: ["z".repeat(100)],
        } as never,
      },
      { OPENCLAW_AUTO_REPLY_AGENT_CHILD_MAX_TRANSPORT_STRING_CHARS: "12" },
    );

    expect(compacted.payloads?.[0]?.text).toBe("ok");
    expect(compacted.meta.finalPromptText).toContain("transport truncated");
    expect(JSON.stringify(compacted.meta.executionTrace)).toContain("transport truncated");
    expect(JSON.stringify(compacted.diagnosticTrace)).toContain("transport truncated");
  });
});
