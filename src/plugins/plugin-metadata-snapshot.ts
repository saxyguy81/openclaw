import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  emitDiagnosticsTimelineEvent,
  measureDiagnosticsTimelineSpanSync,
} from "../infra/diagnostics-timeline.js";
import { resolveInstalledPluginIndexPolicyHash } from "./installed-plugin-index-policy.js";
import type { InstalledPluginIndex } from "./installed-plugin-index.js";
import {
  loadPluginManifestRegistryForInstalledIndex,
  resolveInstalledManifestRegistryIndexFingerprint,
} from "./manifest-registry-installed.js";
import { loadPluginManifestRegistry, type PluginManifestRecord } from "./manifest-registry.js";
import { resolvePluginControlPlaneFingerprint } from "./plugin-control-plane-context.js";
import type {
  LoadPluginMetadataSnapshotParams,
  PluginMetadataSnapshot,
  PluginMetadataSnapshotOwnerMaps,
} from "./plugin-metadata-snapshot.types.js";
import { createPluginRegistryIdNormalizer } from "./plugin-registry-id-normalizer.js";
import { loadPluginRegistrySnapshotWithMetadata } from "./plugin-registry.js";

const PLUGIN_METADATA_SCAN_CACHE_TTL_MS_ENV = "OPENCLAW_PLUGIN_METADATA_SCAN_CACHE_TTL_MS";
const DEFAULT_PLUGIN_METADATA_SCAN_CACHE_TTL_MS = 60_000;
const MAX_PLUGIN_METADATA_SCAN_CACHE_ENTRIES = 16;

type PluginMetadataSnapshotCacheEntry = {
  key: string;
  snapshot: PluginMetadataSnapshot;
  createdAtMs: number;
  expiresAtMs: number;
};

const pluginMetadataSnapshotCache = new Map<string, PluginMetadataSnapshotCacheEntry>();

export type {
  LoadPluginMetadataSnapshotParams,
  PluginMetadataManifestView,
  PluginMetadataRegistryView,
  PluginMetadataSnapshot,
  PluginMetadataSnapshotMetrics,
  PluginMetadataSnapshotOwnerMaps,
  PluginMetadataSnapshotRegistryDiagnostic,
} from "./plugin-metadata-snapshot.types.js";

function parsePluginMetadataScanCacheTtlMs(env: NodeJS.ProcessEnv): number {
  const raw = env[PLUGIN_METADATA_SCAN_CACHE_TTL_MS_ENV]?.trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") {
    return 0;
  }
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  if (env.NODE_ENV === "test") {
    return 0;
  }
  return DEFAULT_PLUGIN_METADATA_SCAN_CACHE_TTL_MS;
}

function resolvePluginMetadataSnapshotCacheKey(params: LoadPluginMetadataSnapshotParams): string {
  const policyHash = resolveInstalledPluginIndexPolicyHash(params.config);
  return JSON.stringify({
    fingerprint: resolvePluginMetadataControlPlaneFingerprint({
      config: params.config,
      env: params.env,
      index: params.index,
      policyHash,
      workspaceDir: params.workspaceDir,
    }),
    indexFingerprint: params.index
      ? resolveInstalledManifestRegistryIndexFingerprint(params.index)
      : "",
    preferPersisted: params.preferPersisted ?? null,
    stateDir: params.stateDir ?? "",
  });
}

function getCachedPluginMetadataSnapshot(params: {
  key: string;
  ttlMs: number;
  nowMs: number;
  request: LoadPluginMetadataSnapshotParams;
}): PluginMetadataSnapshot | undefined {
  const cached = pluginMetadataSnapshotCache.get(params.key);
  if (cached && params.ttlMs > 0 && cached.expiresAtMs > params.nowMs) {
    return markPluginMetadataSnapshotCacheHit({
      entry: cached,
      exact: true,
      nowMs: params.nowMs,
      request: params.request,
      ttlMs: params.ttlMs,
    });
  }
  if (cached) {
    pluginMetadataSnapshotCache.delete(params.key);
  }

  for (const [key, entry] of pluginMetadataSnapshotCache) {
    if (params.ttlMs <= 0 || entry.expiresAtMs <= params.nowMs) {
      pluginMetadataSnapshotCache.delete(key);
      continue;
    }
    if (
      isPluginMetadataSnapshotCompatible({
        snapshot: entry.snapshot,
        config: params.request.config,
        env: params.request.env,
        workspaceDir: params.request.workspaceDir,
        index: params.request.index,
      })
    ) {
      return markPluginMetadataSnapshotCacheHit({
        entry,
        exact: false,
        nowMs: params.nowMs,
        request: params.request,
        ttlMs: params.ttlMs,
      });
    }
  }

  return undefined;
}

function markPluginMetadataSnapshotCacheHit(params: {
  entry: PluginMetadataSnapshotCacheEntry;
  exact: boolean;
  nowMs: number;
  request: LoadPluginMetadataSnapshotParams;
  ttlMs: number;
}): PluginMetadataSnapshot {
  pluginMetadataSnapshotCache.delete(params.entry.key);
  pluginMetadataSnapshotCache.set(params.entry.key, params.entry);
  emitDiagnosticsTimelineEvent(
    {
      type: "mark",
      name: "plugins.metadata.cache_hit",
      phase: "startup",
      attributes: {
        ageMs: params.nowMs - params.entry.createdAtMs,
        exact: params.exact,
        hasWorkspaceDir: params.request.workspaceDir !== undefined,
        hasInstalledIndex: params.request.index !== undefined,
        ttlMs: params.ttlMs,
      },
    },
    { config: params.request.config, env: params.request.env },
  );
  return params.entry.snapshot;
}

function rememberPluginMetadataSnapshot(params: {
  key: string;
  snapshot: PluginMetadataSnapshot;
  ttlMs: number;
  nowMs: number;
}): void {
  if (params.ttlMs <= 0) {
    return;
  }
  pluginMetadataSnapshotCache.set(params.key, {
    key: params.key,
    snapshot: params.snapshot,
    createdAtMs: params.nowMs,
    expiresAtMs: params.nowMs + params.ttlMs,
  });
  while (pluginMetadataSnapshotCache.size > MAX_PLUGIN_METADATA_SCAN_CACHE_ENTRIES) {
    const oldestKey = pluginMetadataSnapshotCache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    pluginMetadataSnapshotCache.delete(oldestKey);
  }
}

export function clearPluginMetadataSnapshotCache(): void {
  pluginMetadataSnapshotCache.clear();
}

function resolvePluginMetadataControlPlaneFingerprint(
  params: Pick<LoadPluginMetadataSnapshotParams, "config" | "env" | "workspaceDir"> & {
    index?: InstalledPluginIndex;
    policyHash?: string;
  },
): string {
  return resolvePluginControlPlaneFingerprint(params);
}

function indexesMatch(
  left: InstalledPluginIndex | undefined,
  right: InstalledPluginIndex | undefined,
): boolean {
  if (!left || !right) {
    return true;
  }
  return (
    resolveInstalledManifestRegistryIndexFingerprint(left) ===
    resolveInstalledManifestRegistryIndexFingerprint(right)
  );
}

function normalizeInstalledPluginIndex(index: InstalledPluginIndex): InstalledPluginIndex {
  return {
    version: index.version ?? 1,
    hostContractVersion: index.hostContractVersion ?? "",
    compatRegistryVersion: index.compatRegistryVersion ?? "",
    migrationVersion: index.migrationVersion ?? 1,
    policyHash: index.policyHash ?? "",
    generatedAtMs: index.generatedAtMs ?? 0,
    installRecords: index.installRecords ?? {},
    plugins: index.plugins ?? [],
    diagnostics: index.diagnostics ?? [],
    ...(index.warning ? { warning: index.warning } : {}),
    ...(index.refreshReason ? { refreshReason: index.refreshReason } : {}),
  } as InstalledPluginIndex;
}

export function isPluginMetadataSnapshotCompatible(params: {
  snapshot: Pick<
    PluginMetadataSnapshot,
    "configFingerprint" | "index" | "policyHash" | "workspaceDir"
  >;
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
  index?: InstalledPluginIndex;
}): boolean {
  const env = params.env ?? process.env;
  return (
    params.snapshot.policyHash === resolveInstalledPluginIndexPolicyHash(params.config) &&
    (!params.snapshot.configFingerprint ||
      params.snapshot.configFingerprint ===
        resolvePluginMetadataControlPlaneFingerprint({
          config: params.config,
          env,
          index: params.index ?? params.snapshot.index,
          policyHash: params.snapshot.policyHash,
          workspaceDir: params.workspaceDir,
        })) &&
    (params.snapshot.workspaceDir ?? "") === (params.workspaceDir ?? "") &&
    indexesMatch(params.snapshot.index, params.index)
  );
}

function appendOwner(owners: Map<string, string[]>, ownedId: string, pluginId: string): void {
  const existing = owners.get(ownedId);
  if (existing) {
    existing.push(pluginId);
    return;
  }
  owners.set(ownedId, [pluginId]);
}

function freezeOwnerMap(owners: Map<string, string[]>): ReadonlyMap<string, readonly string[]> {
  return new Map(
    [...owners.entries()].map(([ownedId, pluginIds]) => [ownedId, Object.freeze([...pluginIds])]),
  );
}

function buildPluginMetadataOwnerMaps(
  plugins: readonly PluginManifestRecord[],
): PluginMetadataSnapshotOwnerMaps {
  const channels = new Map<string, string[]>();
  const channelConfigs = new Map<string, string[]>();
  const providers = new Map<string, string[]>();
  const modelCatalogProviders = new Map<string, string[]>();
  const cliBackends = new Map<string, string[]>();
  const setupProviders = new Map<string, string[]>();
  const commandAliases = new Map<string, string[]>();
  const contracts = new Map<string, string[]>();

  for (const plugin of plugins) {
    for (const channelId of plugin.channels ?? []) {
      appendOwner(channels, channelId, plugin.id);
    }
    for (const channelId of Object.keys(plugin.channelConfigs ?? {})) {
      appendOwner(channelConfigs, channelId, plugin.id);
    }
    for (const providerId of plugin.providers ?? []) {
      appendOwner(providers, providerId, plugin.id);
    }
    for (const providerId of Object.keys(plugin.modelCatalog?.providers ?? {})) {
      appendOwner(modelCatalogProviders, providerId, plugin.id);
    }
    for (const providerId of Object.keys(plugin.modelCatalog?.aliases ?? {})) {
      appendOwner(modelCatalogProviders, providerId, plugin.id);
    }
    for (const cliBackendId of plugin.cliBackends ?? []) {
      appendOwner(cliBackends, cliBackendId, plugin.id);
    }
    for (const cliBackendId of plugin.setup?.cliBackends ?? []) {
      appendOwner(cliBackends, cliBackendId, plugin.id);
    }
    for (const setupProvider of plugin.setup?.providers ?? []) {
      appendOwner(setupProviders, setupProvider.id, plugin.id);
    }
    for (const commandAlias of plugin.commandAliases ?? []) {
      appendOwner(commandAliases, commandAlias.name, plugin.id);
    }
    for (const [contract, values] of Object.entries(plugin.contracts ?? {})) {
      if (Array.isArray(values) && values.length > 0) {
        appendOwner(contracts, contract, plugin.id);
      }
    }
  }

  return {
    channels: freezeOwnerMap(channels),
    channelConfigs: freezeOwnerMap(channelConfigs),
    providers: freezeOwnerMap(providers),
    modelCatalogProviders: freezeOwnerMap(modelCatalogProviders),
    cliBackends: freezeOwnerMap(cliBackends),
    setupProviders: freezeOwnerMap(setupProviders),
    commandAliases: freezeOwnerMap(commandAliases),
    contracts: freezeOwnerMap(contracts),
  };
}

export function listPluginOriginsFromMetadataSnapshot(
  snapshot: Pick<PluginMetadataSnapshot, "plugins">,
): ReadonlyMap<string, PluginManifestRecord["origin"]> {
  return new Map(snapshot.plugins.map((record) => [record.id, record.origin]));
}

export function loadPluginMetadataSnapshot(
  params: LoadPluginMetadataSnapshotParams,
): PluginMetadataSnapshot {
  const ttlMs = parsePluginMetadataScanCacheTtlMs(params.env);
  const cacheKey = resolvePluginMetadataSnapshotCacheKey(params);
  const nowMs = Date.now();
  const cached = getCachedPluginMetadataSnapshot({
    key: cacheKey,
    ttlMs,
    nowMs,
    request: params,
  });
  if (cached) {
    return cached;
  }
  const snapshot = measureDiagnosticsTimelineSpanSync(
    "plugins.metadata.scan",
    () => loadPluginMetadataSnapshotImpl(params),
    {
      phase: "startup",
      config: params.config,
      env: params.env,
      attributes: {
        hasWorkspaceDir: params.workspaceDir !== undefined,
        hasInstalledIndex: params.index !== undefined,
      },
    },
  );
  rememberPluginMetadataSnapshot({
    key: cacheKey,
    snapshot,
    ttlMs,
    nowMs,
  });
  return snapshot;
}

function loadPluginMetadataSnapshotImpl(
  params: LoadPluginMetadataSnapshotParams,
): PluginMetadataSnapshot {
  const totalStartedAt = performance.now();
  const registryStartedAt = performance.now();
  const registryResult = loadPluginRegistrySnapshotWithMetadata({
    config: params.config,
    workspaceDir: params.workspaceDir,
    ...(params.stateDir ? { stateDir: params.stateDir } : {}),
    env: params.env,
    ...(params.preferPersisted !== undefined ? { preferPersisted: params.preferPersisted } : {}),
    ...(params.index ? { index: params.index } : {}),
  }) ?? {
    source: "derived" as const,
    snapshot: { plugins: [] },
    diagnostics: [],
  };
  const registrySnapshotMs = performance.now() - registryStartedAt;
  const index = normalizeInstalledPluginIndex(registryResult.snapshot);
  const manifestStartedAt = performance.now();
  const manifestRegistry =
    index.plugins.length === 0
      ? loadPluginManifestRegistry({
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
          diagnostics: [...index.diagnostics],
          installRecords: index.installRecords,
        })
      : loadPluginManifestRegistryForInstalledIndex({
          index,
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
          includeDisabled: true,
        });
  const manifestRegistryMs = performance.now() - manifestStartedAt;
  const normalizePluginId = createPluginRegistryIdNormalizer(index, { manifestRegistry });
  const byPluginId = new Map(manifestRegistry.plugins.map((plugin) => [plugin.id, plugin]));
  const ownerMapsStartedAt = performance.now();
  const owners = buildPluginMetadataOwnerMaps(manifestRegistry.plugins);
  const ownerMapsMs = performance.now() - ownerMapsStartedAt;
  const totalMs = performance.now() - totalStartedAt;

  return {
    policyHash: index.policyHash,
    configFingerprint: resolvePluginMetadataControlPlaneFingerprint({
      config: params.config,
      env: params.env,
      index,
      policyHash: index.policyHash,
      workspaceDir: params.workspaceDir,
    }),
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    index,
    registryDiagnostics: registryResult.diagnostics,
    manifestRegistry,
    plugins: manifestRegistry.plugins,
    diagnostics: manifestRegistry.diagnostics,
    byPluginId,
    normalizePluginId,
    owners,
    metrics: {
      registrySnapshotMs,
      manifestRegistryMs,
      ownerMapsMs,
      totalMs,
      indexPluginCount: index.plugins.length,
      manifestPluginCount: manifestRegistry.plugins.length,
    },
  };
}
