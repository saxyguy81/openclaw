import { describe, expect, it } from "vitest";
import { __testing } from "./agent-child.js";

describe("agent-child payload validation", () => {
  it("requires ingress trust flags", () => {
    expect(() =>
      __testing.assertIngressPayload({
        message: "ping",
        senderIsOwner: true,
      }),
    ).toThrow(/allowModelOverride/);
    expect(() =>
      __testing.assertIngressPayload({
        message: "ping",
        allowModelOverride: true,
      }),
    ).toThrow(/senderIsOwner/);
  });

  it("accepts a valid serialized ingress payload", () => {
    expect(
      __testing.assertIngressPayload({
        message: "ping",
        sessionKey: "agent:main:slack:channel:c123",
        senderIsOwner: false,
        allowModelOverride: false,
      }),
    ).toMatchObject({
      message: "ping",
      sessionKey: "agent:main:slack:channel:c123",
      senderIsOwner: false,
      allowModelOverride: false,
    });
  });
});
