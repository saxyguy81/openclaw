import { describe, expect, it } from "vitest";
import {
  looksLikeSlackTargetId,
  normalizeSlackMessagingTarget,
  parseSlackTarget,
  resolveSlackChannelId,
} from "./targets.js";

describe("parseSlackTarget", () => {
  it("parses user mentions and prefixes", () => {
    const cases = [
      { input: "<@U123>", id: "U123", normalized: "user:u123" },
      { input: "user:U456", id: "U456", normalized: "user:u456" },
      { input: "slack:U789", id: "U789", normalized: "user:u789" },
      { input: "slack:user:U789", id: "U789", normalized: "user:u789" },
      { input: "@U789", id: "U789", normalized: "user:u789" },
    ] as const;
    for (const testCase of cases) {
      expect(parseSlackTarget(testCase.input), testCase.input).toMatchObject({
        kind: "user",
        id: testCase.id,
        normalized: testCase.normalized,
      });
    }
  });

  it("parses channel targets", () => {
    const cases = [
      { input: "channel:C123", id: "C123", normalized: "channel:c123" },
      { input: "#C999", id: "C999", normalized: "channel:c999" },
      { input: "<#C999|alerts>", id: "C999", normalized: "channel:c999" },
      { input: "slack:channel:C999", id: "C999", normalized: "channel:c999" },
      { input: "slack:group:G999", id: "G999", normalized: "channel:g999" },
    ] as const;
    for (const testCase of cases) {
      expect(parseSlackTarget(testCase.input), testCase.input).toMatchObject({
        kind: "channel",
        id: testCase.id,
        normalized: testCase.normalized,
      });
    }
  });

  it("parses provider-prefixed DM targets as user ids", () => {
    expect(parseSlackTarget("slack:dm:U999")).toMatchObject({
      kind: "user",
      id: "U999",
      normalized: "user:u999",
    });
    expect(parseSlackTarget("slack:dm:D999")).toBeUndefined();
  });

  it("rejects invalid @ and # targets", () => {
    const cases = [
      { input: "@bob-1", expectedMessage: /Slack DMs require a user id/ },
      { input: "#general-1", expectedMessage: /Slack channels require a channel id/ },
      { input: "user:Scott Hanan", expectedMessage: /Slack DMs require a user id/ },
      { input: "channel:talk-max2", expectedMessage: /Slack channels require a channel id/ },
    ] as const;
    for (const testCase of cases) {
      expect(() => parseSlackTarget(testCase.input), testCase.input).toThrow(
        testCase.expectedMessage,
      );
    }
  });

  it("does not invent targets from provider-prefixed names", () => {
    for (const input of ["slack:talk-max2", "slack:user:Scott Hanan", "slack:channel:talk-max2"]) {
      expect(parseSlackTarget(input), input).toBeUndefined();
      expect(looksLikeSlackTargetId(input), input).toBe(false);
    }
  });
});

describe("resolveSlackChannelId", () => {
  it("strips channel: prefix and accepts raw ids", () => {
    expect(resolveSlackChannelId("channel:C123")).toBe("C123");
    expect(resolveSlackChannelId("C123")).toBe("C123");
  });

  it("rejects user targets", () => {
    expect(() => resolveSlackChannelId("user:U123")).toThrow(/channel id is required/i);
  });
});

describe("normalizeSlackMessagingTarget", () => {
  it("defaults raw ids to channels", () => {
    expect(normalizeSlackMessagingTarget("C123")).toBe("channel:c123");
  });

  it("does not normalize names into channel ids", () => {
    expect(normalizeSlackMessagingTarget("talk-max2")).toBeUndefined();
  });
});

describe("looksLikeSlackTargetId", () => {
  it("only accepts Slack ids and mentions", () => {
    expect(looksLikeSlackTargetId("U123")).toBe(true);
    expect(looksLikeSlackTargetId("C123")).toBe(true);
    expect(looksLikeSlackTargetId("<@U123>")).toBe(true);
    expect(looksLikeSlackTargetId("<#C123|general>")).toBe(true);
    expect(looksLikeSlackTargetId("user:Scott")).toBe(false);
    expect(looksLikeSlackTargetId("channel:general")).toBe(false);
    expect(looksLikeSlackTargetId("@Scott")).toBe(false);
    expect(looksLikeSlackTargetId("#general")).toBe(false);
  });
});
