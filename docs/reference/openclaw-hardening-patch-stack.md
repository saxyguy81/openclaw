# OpenClaw hardening patch stack

This branch keeps the May 2026 Slack/Zulip/gateway recovery work as small,
ordered patches that can be rebased onto later OpenClaw releases. The base used
for this stack is `v2026.5.7` (`eeef4864`). Local backup files are not part of
the patch series; the recovery backups from this maintenance pass were preserved
outside the repository.

## Patch order

1. `a9ddc6e4 feat(cli): add hidden child agent transports`
   - Adds hidden internal CLI commands for agent child processes and a direct
     session-key route for gateway agent runs.
   - Primary files: `src/commands/agent-child.ts`,
     `src/commands/embedded-agent-child.ts`,
     `src/gateway/server-methods/agent-child-process.ts`,
     `src/auto-reply/reply/embedded-agent-child-process.ts`, and CLI command
     registry descriptors.
   - Internal surface: `AgentCommandIngressOpts`, `RunEmbeddedPiAgentParams`,
     CLI descriptor registration, runtime JSON output.
   - Adapter boundary: callers should use the child-process facade modules
     rather than spawning the hidden commands directly.

2. `84774907 feat(recovery): resume interrupted task flows visibly`
   - Resumes or explicitly fails interrupted task flows, watchdog terminations,
     restart sentinels, and queued auto-replies instead of letting work go dark.
   - Primary files: `src/agents/main-session-restart-recovery.ts`,
     `src/gateway/server-restart-sentinel.ts`, `src/tasks/task-flow-registry.ts`,
     and auto-reply queue drain code.
   - Internal surface: task-flow registry storage, session slot keys, queue drain
     state, daemon restart-health checks.
   - Adapter boundary: restart entry points accept explicit scheduling options so
     gateway startup code does not reach into task registry details.

3. `0e65a311 feat(gateway): gate startup work and offload boot agents`
   - Keeps channel startup ahead of agent work, holds the `agent` gateway method
     through a short startup grace period, skips OpenAI Codex model prewarm, and
     runs BOOT.md recovery through a child agent process.
   - Primary files: `src/gateway/server-startup-post-attach.ts`,
     `src/gateway/boot.ts`, `src/gateway/server/event-loop-health.ts`, and
     `src/hooks/bundled/boot-md/handler.ts`.
   - Internal surface: gateway post-attach lifecycle, startup-unavailable method
     set, restart sentinel scheduling, boot hook handler.
   - Config surface: `OPENCLAW_AGENT_STARTUP_GRACE_MS` and
     `OPENCLAW_SKIP_STARTUP_MODEL_PREWARM`.

4. `cde85f15 feat(agent): offload channel replies from gateway`
   - Routes channel auto-replies and supported gateway agent runs through the
     child-process facades so heavy model/tool/image/browser work cannot stall
     the Slack socket or gateway event loop.
   - Primary files: `src/gateway/server-methods/agent.ts`,
     `src/auto-reply/reply/agent-runner-execution.ts`, and
     `src/auto-reply/reply/session-updates.ts`.
   - Internal surface: reply runner parameters and gateway agent method options.
   - Config surface: `OPENCLAW_GATEWAY_AGENT_CHILD_MODE`,
     `OPENCLAW_GATEWAY_AGENT_CHILD_TIMEOUT_MS`,
     `OPENCLAW_AUTO_REPLY_AGENT_CHILD_MODE`,
     `OPENCLAW_AUTO_REPLY_AGENT_CHILD_TIMEOUT_MS`, and
     `OPENCLAW_AUTO_REPLY_AGENT_CHILD_NICE`.

5. `591b64f3 fix(slack): fail closed for unresolved targets`
   - Requires Slack sends to use explicit IDs, mentions, or already-resolved
     targets. Names must go through directory resolution and ambiguous or invalid
     names cannot fall through to guessed channel IDs.
   - Primary files: `extensions/slack/src/target-parsing.ts`,
     `extensions/slack/src/send.ts`, `extensions/slack/src/channel.ts`, and
     Slack directory resolution modules.
   - Internal surface: Slack extension parser and Slack Web API directory cache.
   - Adapter boundary: outbound call sites should resolve display names first and
     pass only IDs or mentions to the final send layer.

6. `84a92bf9 feat(outbound): trace target resolution outcomes`
   - Adds structured diagnostic events for target resolution start/completion/
     error and normalizes provider-prefixed targets before directory lookup.
   - Primary files: `src/infra/outbound/target-resolver.ts`,
     `src/infra/diagnostic-events.ts`, and `src/logging/diagnostic-stability.ts`.
   - Internal surface: channel plugin target resolver metadata, directory cache,
     diagnostic event schema.
   - Adapter boundary: consumers use `resolveMessagingTarget`; diagnostics stay
     behind `emitDiagnosticEvent`.

7. `bcbf1700 perf(plugins): cache metadata snapshot scans`
   - Adds a short-lived in-process cache around plugin metadata scans to reduce
     repeated filesystem work and token-heavy skill hydration during idle loops.
   - Primary files: `src/plugins/plugin-metadata-snapshot.ts` and
     `src/plugins/current-plugin-metadata-snapshot.ts`.
   - Internal surface: plugin metadata snapshot shape.
   - Config surface: `OPENCLAW_PLUGIN_METADATA_SCAN_CACHE_TTL_MS`.

8. `0fd2a048 fix(browser): relax CDP startup timing`
   - Raises browser/CDP launch readiness timeouts so slow Chrome startup does not
     create false negatives or repeated process churn.
   - Primary files: `extensions/browser/src/browser/constants.ts` and its config
     tests.
   - Internal surface: browser extension constants only.

9. `7e442e66 deps: include optional sharp image backend`
   - Keeps the native image backend available to tooling without making source
     callers depend directly on platform-specific install details.
   - Primary files: `package.json` and `pnpm-lock.yaml`.
   - Internal surface: package dependency graph only.

10. `1abda9b2 feat(gog): add quota-safe docs writes`
    - Adds a Google Docs safe-write wrapper with read-before-write,
      unchanged-content skipping, backup-before-change, retry of the same failed
      write after quota responses, and fail-closed find-replace behavior.
    - Primary files: `scripts/gog-docs-safe-write.sh`, `skills/gog/SKILL.md`,
      and `tests/test_gog_docs_safe_write.py`.
    - Internal surface: none in TypeScript runtime; this is a tool/skill patch.

## Rebase procedure

1. Rebase this branch onto the new upstream release with `git rebase <release>`.
2. Resolve conflicts one patch at a time, preserving the adapter boundaries above.
3. Keep local deployment config, logs, backups, and machine-specific paths out of
   source commits.
4. If an upstream internal API moved, update the smallest facade module first,
   then rerun the focused tests below before touching callers.
5. Rebuild from source and install only after the patch stack is clean.

## Focused verification map

- CLI child transports: `src/commands/agent-child.test.ts`,
  `src/commands/embedded-agent-child.test.ts`,
  `src/gateway/server-methods/agent-child-process.test.ts`,
  `src/auto-reply/reply/embedded-agent-child-process.test.ts`, and CLI registry
  tests.
- Restart/resume/watchdog: `src/agents/main-session-restart-recovery.test.ts`,
  `src/gateway/server-restart-sentinel.test.ts`,
  `src/tasks/task-flow-registry.test.ts`,
  `src/tasks/task-flow-registry.maintenance.test.ts`,
  `src/auto-reply/reply/queue.drain-restart.test.ts`, and restart-health tests.
- Gateway startup/event loop/BOOT: `src/gateway/server-startup-post-attach.test.ts`,
  `src/gateway/server-startup.test.ts`, `src/gateway/server-channels.test.ts`,
  `src/gateway/server/event-loop-health.test.ts`, `src/gateway/boot.test.ts`,
  and `src/hooks/bundled/boot-md/handler.test.ts`.
- Agent offload: `src/auto-reply/reply/agent-runner-execution.test.ts` and
  `src/auto-reply/reply/session-updates.test.ts`.
- Slack routing: `extensions/slack/src/targets.test.ts`,
  `extensions/slack/src/resolve-users.test.ts`,
  `extensions/slack/src/resolve-channels.test.ts`, and
  `extensions/slack/src/send.blocks.test.ts`.
- Outbound diagnostics: `src/infra/outbound/target-resolver.test.ts`.
- Plugin metadata cache: `src/plugins/plugin-metadata-snapshot.cache.test.ts`.
- Browser/CDP: `extensions/browser/src/browser/config.test.ts` and the browser
  Chrome tests.
- Google Docs safe writes: `python3 tests/test_gog_docs_safe_write.py`.
- Whole stack: typecheck, build, and `git diff --check` before packaging.
