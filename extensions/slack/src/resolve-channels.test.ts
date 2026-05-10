import { describe, expect, it, vi } from "vitest";
import { resolveSlackChannelAllowlist } from "./resolve-channels.js";

describe("resolveSlackChannelAllowlist", () => {
  it("resolves by name and prefers active channels", async () => {
    const client = {
      conversations: {
        list: vi.fn().mockResolvedValue({
          channels: [
            { id: "C1", name: "general", is_archived: true },
            { id: "C2", name: "general", is_archived: false },
          ],
        }),
      },
    };

    const res = await resolveSlackChannelAllowlist({
      token: "xoxb-test",
      entries: ["#general"],
      client: client as never,
    });

    expect(res[0]?.resolved).toBe(true);
    expect(res[0]?.id).toBe("C2");
  });

  it("keeps unresolved entries", async () => {
    const client = {
      conversations: {
        list: vi.fn().mockResolvedValue({ channels: [] }),
      },
    };

    const res = await resolveSlackChannelAllowlist({
      token: "xoxb-test",
      entries: ["#does-not-exist"],
      client: client as never,
    });

    expect(res[0]?.resolved).toBe(false);
  });

  it("treats #C ids as ids but does not treat user targets as channels", async () => {
    const client = {
      conversations: {
        list: vi.fn().mockResolvedValue({
          channels: [{ id: "C123", name: "talk-max2", is_archived: false }],
        }),
      },
    };

    const res = await resolveSlackChannelAllowlist({
      token: "xoxb-test",
      entries: ["#C123", "slack:channel:C123", "slack:talk-max2", "slack:user:U123"],
      client: client as never,
    });

    expect(res[0]).toMatchObject({ input: "#C123", resolved: true, id: "C123" });
    expect(res[1]).toMatchObject({ input: "slack:channel:C123", resolved: true, id: "C123" });
    expect(res[2]).toMatchObject({ input: "slack:talk-max2", resolved: true, id: "C123" });
    expect(res[3]).toEqual({ input: "slack:user:U123", resolved: false });
  });
});
