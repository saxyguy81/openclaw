import { describe, expect, it } from "vitest";
import { __testing } from "./agent-child-process.js";

const baseIngress = {
  message: "ping",
  sessionKey: "agent:main:slack:channel:c123",
  senderIsOwner: true,
  allowModelOverride: true,
} as const;

describe("gateway agent child process selection", () => {
  it("offloads deliverable channel runs by default", () => {
    expect(
      __testing.shouldRunGatewayAgentInChildProcess({
        ...baseIngress,
        channel: "slack",
        to: "C123",
      }, {}),
    ).toBe(true);
  });

  it("does not offload internal or disabled runs by default", () => {
    expect(
      __testing.shouldRunGatewayAgentInChildProcess({
        ...baseIngress,
        channel: "internal",
      }),
    ).toBe(false);
    expect(
      __testing.shouldRunGatewayAgentInChildProcess(
        {
          ...baseIngress,
          channel: "slack",
        },
        { OPENCLAW_GATEWAY_AGENT_CHILD_MODE: "off" },
      ),
    ).toBe(false);
    expect(
      __testing.shouldRunGatewayAgentInChildProcess(
        {
          ...baseIngress,
          channel: "slack",
        },
        { NODE_ENV: "test" },
      ),
    ).toBe(false);
  });

  it("keeps image and special model runs in process", () => {
    expect(
      __testing.shouldRunGatewayAgentInChildProcess({
        ...baseIngress,
        channel: "slack",
        images: [{ type: "image", data: "abc", mimeType: "image/png" }],
      }),
    ).toBe(false);
    expect(
      __testing.shouldRunGatewayAgentInChildProcess({
        ...baseIngress,
        channel: "slack",
        modelRun: true,
      }),
    ).toBe(false);
  });

  it("strips nonserializable abort signals from child payloads", () => {
    const abortController = new AbortController();
    const payload = __testing.serializeIngressOpts({
      ...baseIngress,
      channel: "slack",
      abortSignal: abortController.signal,
    });
    expect(payload).not.toHaveProperty("abortSignal");
    expect(payload).toMatchObject({
      message: "ping",
      sessionKey: "agent:main:slack:channel:c123",
      senderIsOwner: true,
      allowModelOverride: true,
    });
  });

  it("derives child timeout from agent timeout with a guard band", () => {
    expect(
      __testing.resolveChildTimeoutMs({
        opts: {
          ...baseIngress,
          timeout: "60",
        },
        env: {},
      }),
    ).toBe(90_000);
    expect(
      __testing.resolveChildTimeoutMs({
        opts: baseIngress,
        env: { OPENCLAW_GATEWAY_AGENT_CHILD_TIMEOUT_MS: "12345" },
      }),
    ).toBe(12_345);
  });
});
