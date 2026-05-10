import {
  buildMessagingTarget,
  requireTargetKind,
  type MessagingTarget,
  type MessagingTargetKind,
  type MessagingTargetParseOptions,
} from "openclaw/plugin-sdk/messaging-targets";

export type SlackTargetKind = MessagingTargetKind;

export type SlackTarget = MessagingTarget;

export type SlackTargetParseOptions = MessagingTargetParseOptions;

const SLACK_USER_ID_PATTERN = /^[UW](?=[A-Z0-9]*\d)[A-Z0-9]+$/i;
const SLACK_CONVERSATION_ID_PATTERN = /^[CGD](?=[A-Z0-9]*\d)[A-Z0-9]+$/i;
const SLACK_USER_MENTION_PATTERN = /^<@([UW][A-Z0-9]+)>$/i;
const SLACK_CHANNEL_MENTION_PATTERN = /^<#([CGD][A-Z0-9]+)(?:\|[^>]+)?>$/i;

function isSlackUserId(candidate: string): boolean {
  return SLACK_USER_ID_PATTERN.test(candidate.trim());
}

function isSlackConversationId(candidate: string): boolean {
  return SLACK_CONVERSATION_ID_PATTERN.test(candidate.trim());
}

function parseSlackUserIdTarget(raw: string, original: string): SlackTarget | undefined {
  const trimmed = raw.trim();
  const mention = trimmed.match(SLACK_USER_MENTION_PATTERN);
  const id = mention?.[1] ?? trimmed.replace(/^@/, "");
  if (!isSlackUserId(id)) {
    return undefined;
  }
  return buildMessagingTarget("user", id, original);
}

function parseSlackConversationIdTarget(raw: string, original: string): SlackTarget | undefined {
  const trimmed = raw.trim();
  const mention = trimmed.match(SLACK_CHANNEL_MENTION_PATTERN);
  const id = mention?.[1] ?? trimmed.replace(/^#/, "");
  if (!isSlackConversationId(id)) {
    return undefined;
  }
  return buildMessagingTarget("channel", id, original);
}

function parseSlackProviderTarget(raw: string): SlackTarget | undefined {
  const body = raw.replace(/^slack:/i, "").trim();
  if (!body) {
    return undefined;
  }
  const typed = body.match(/^(user|dm|channel|group):(.+)$/i);
  if (typed) {
    const kind = typed[1]?.toLowerCase();
    const value = typed[2]?.trim() ?? "";
    if (kind === "user" || kind === "dm") {
      return parseSlackUserIdTarget(value, raw);
    }
    return parseSlackConversationIdTarget(value, raw);
  }
  return parseSlackUserIdTarget(body, raw) ?? parseSlackConversationIdTarget(body, raw);
}

export function parseSlackTarget(
  raw: string,
  options: SlackTargetParseOptions = {},
): SlackTarget | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }

  if (/^slack:/i.test(trimmed)) {
    return parseSlackProviderTarget(trimmed);
  }

  const prefixed = trimmed.match(/^(user|dm|channel|group):(.+)$/i);
  if (prefixed) {
    const kind = prefixed[1]?.toLowerCase();
    const value = prefixed[2]?.trim() ?? "";
    const target =
      kind === "user" || kind === "dm"
        ? parseSlackUserIdTarget(value, trimmed)
        : parseSlackConversationIdTarget(value, trimmed);
    if (!target) {
      throw new Error(
        kind === "user" || kind === "dm"
          ? "Slack DMs require a user id (use user:<id> or <@id>)"
          : "Slack channels require a channel id (use channel:<id> or <#id>)",
      );
    }
    return target;
  }

  if (trimmed.startsWith("@")) {
    const target = parseSlackUserIdTarget(trimmed, trimmed);
    if (!target) {
      throw new Error("Slack DMs require a user id (use user:<id> or <@id>)");
    }
    return target;
  }

  if (trimmed.startsWith("#")) {
    const target = parseSlackConversationIdTarget(trimmed, trimmed);
    if (!target) {
      throw new Error("Slack channels require a channel id (use channel:<id> or <#id>)");
    }
    return target;
  }

  const idTarget =
    parseSlackUserIdTarget(trimmed, trimmed) ?? parseSlackConversationIdTarget(trimmed, trimmed);
  if (idTarget) {
    return idTarget;
  }

  if (options.defaultKind && looksLikeSlackTargetId(trimmed)) {
    return buildMessagingTarget(options.defaultKind, trimmed, trimmed);
  }
  return undefined;
}

export function resolveSlackChannelId(raw: string): string {
  const target = parseSlackTarget(raw, { defaultKind: "channel" });
  return requireTargetKind({ platform: "Slack", target, kind: "channel" });
}

export function normalizeSlackMessagingTarget(raw: string): string | undefined {
  return parseSlackTarget(raw, { defaultKind: "channel" })?.normalized;
}

export function looksLikeSlackTargetId(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  if (SLACK_USER_MENTION_PATTERN.test(trimmed) || SLACK_CHANNEL_MENTION_PATTERN.test(trimmed)) {
    return true;
  }
  const prefixed = trimmed.match(/^(user|dm|channel|group):(.+)$/i);
  if (prefixed) {
    const kind = prefixed[1]?.toLowerCase();
    const value = prefixed[2]?.trim() ?? "";
    return kind === "user" || kind === "dm"
      ? Boolean(parseSlackUserIdTarget(value, trimmed))
      : Boolean(parseSlackConversationIdTarget(value, trimmed));
  }
  if (trimmed.startsWith("@")) {
    return Boolean(parseSlackUserIdTarget(trimmed, trimmed));
  }
  if (trimmed.startsWith("#")) {
    return Boolean(parseSlackConversationIdTarget(trimmed, trimmed));
  }
  if (/^slack:/i.test(trimmed)) {
    return Boolean(parseSlackProviderTarget(trimmed));
  }
  return isSlackUserId(trimmed) || isSlackConversationId(trimmed);
}
