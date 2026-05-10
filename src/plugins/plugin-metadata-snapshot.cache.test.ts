import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveInstalledPluginIndexPolicyHash } from "./installed-plugin-index-policy.js";
import type { PluginManifestRegistry } from "./manifest-registry.js";
import type { PluginRegistrySnapshot } from "./plugin-registry-snapshot.js";

const loadPluginRegistrySnapshotWithMetadata = vi.hoisted(() => vi.fn());
const loadPluginManifestRegistry = vi.hoisted(() => vi.fn());
const loadPluginManifestRegistryForInstalledIndex = vi.hoisted(() => vi.fn());

vi.mock("./plugin-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./plugin-registry.js")>();
  return {
    ...actual,
    loadPluginRegistrySnapshotWithMetadata: (params: unknown) =>
      loadPluginRegistrySnapshotWithMetadata(params),
  };
});

vi.mock("./manifest-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./manifest-registry.js")>();
  return {
    ...actual,
    loadPluginManifestRegistry: (params: unknown) => loadPluginManifestRegistry(params),
  };
});

vi.mock("./manifest-registry-installed.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./manifest-registry-installed.js")>();
  return {
    ...actual,
    loadPluginManifestRegistryForInstalledIndex: (params: unknown) =>
      loadPluginManifestRegistryForInstalledIndex(params),
  };
});

const emptyRegistry = {
  plugins: [],
  diagnostics: [],
} as unknown as PluginManifestRegistry;

function createIndex(policyHash = "policy"): PluginRegistrySnapshot {
  return {
    version: 1,
    hostContractVersion: "test",
    compatRegistryVersion: "test",
    migrationVersion: 1,
    policyHash,
    generatedAtMs: 1,
    installRecords: {},
    diagnostics: [],
    plugins: [],
  };
}

describe("loadPluginMetadataSnapshot cache", () => {
  beforeEach(async () => {
    vi.useRealTimers();
    loadPluginRegistrySnapshotWithMetadata.mockReset().mockReturnValue({
      source: "persisted",
      snapshot: createIndex(resolveInstalledPluginIndexPolicyHash({} as OpenClawConfig)),
      diagnostics: [],
    });
    loadPluginManifestRegistry.mockReset().mockReturnValue(emptyRegistry);
    loadPluginManifestRegistryForInstalledIndex.mockReset().mockReturnValue(emptyRegistry);
    const { clearPluginMetadataSnapshotCache } = await import("./plugin-metadata-snapshot.js");
    clearPluginMetadataSnapshotCache();
  });

  it("reuses metadata scans for the same config and workspace within the TTL", async () => {
    const { loadPluginMetadataSnapshot } = await import("./plugin-metadata-snapshot.js");
    const config = {} as OpenClawConfig;
    const env = {
      NODE_ENV: "production",
      OPENCLAW_PLUGIN_METADATA_SCAN_CACHE_TTL_MS: "60000",
    } as NodeJS.ProcessEnv;

    const first = loadPluginMetadataSnapshot({ config, env, workspaceDir: "/workspace/a" });
    const second = loadPluginMetadataSnapshot({ config, env, workspaceDir: "/workspace/a" });

    expect(second).toBe(first);
    expect(loadPluginRegistrySnapshotWithMetadata).toHaveBeenCalledTimes(1);
    expect(loadPluginManifestRegistry).toHaveBeenCalledTimes(1);
  });

  it("keeps workspace-scoped metadata snapshots separate", async () => {
    const { loadPluginMetadataSnapshot } = await import("./plugin-metadata-snapshot.js");
    const config = {} as OpenClawConfig;
    const env = {
      NODE_ENV: "production",
      OPENCLAW_PLUGIN_METADATA_SCAN_CACHE_TTL_MS: "60000",
    } as NodeJS.ProcessEnv;

    const first = loadPluginMetadataSnapshot({ config, env, workspaceDir: "/workspace/a" });
    const second = loadPluginMetadataSnapshot({ config, env, workspaceDir: "/workspace/b" });

    expect(second).not.toBe(first);
    expect(loadPluginRegistrySnapshotWithMetadata).toHaveBeenCalledTimes(2);
    expect(loadPluginManifestRegistry).toHaveBeenCalledTimes(2);
  });

  it("reuses compatible metadata snapshots when request flags vary but inventory does not", async () => {
    const { loadPluginMetadataSnapshot } = await import("./plugin-metadata-snapshot.js");
    const config = {} as OpenClawConfig;
    const env = {
      NODE_ENV: "production",
      OPENCLAW_PLUGIN_METADATA_SCAN_CACHE_TTL_MS: "60000",
    } as NodeJS.ProcessEnv;

    const first = loadPluginMetadataSnapshot({ config, env, preferPersisted: false });
    const second = loadPluginMetadataSnapshot({ config, env });

    expect(second).toBe(first);
    expect(loadPluginRegistrySnapshotWithMetadata).toHaveBeenCalledTimes(1);
    expect(loadPluginManifestRegistry).toHaveBeenCalledTimes(1);
  });

  it("can be disabled explicitly", async () => {
    const { loadPluginMetadataSnapshot } = await import("./plugin-metadata-snapshot.js");
    const config = {} as OpenClawConfig;
    const env = {
      NODE_ENV: "production",
      OPENCLAW_PLUGIN_METADATA_SCAN_CACHE_TTL_MS: "0",
    } as NodeJS.ProcessEnv;

    const first = loadPluginMetadataSnapshot({ config, env });
    const second = loadPluginMetadataSnapshot({ config, env });

    expect(second).not.toBe(first);
    expect(loadPluginRegistrySnapshotWithMetadata).toHaveBeenCalledTimes(2);
    expect(loadPluginManifestRegistry).toHaveBeenCalledTimes(2);
  });

  it("expires entries after the configured TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T18:00:00.000Z"));
    const { loadPluginMetadataSnapshot } = await import("./plugin-metadata-snapshot.js");
    const config = {} as OpenClawConfig;
    const env = {
      NODE_ENV: "production",
      OPENCLAW_PLUGIN_METADATA_SCAN_CACHE_TTL_MS: "1000",
    } as NodeJS.ProcessEnv;

    const first = loadPluginMetadataSnapshot({ config, env });
    vi.setSystemTime(new Date("2026-05-10T18:00:01.001Z"));
    const second = loadPluginMetadataSnapshot({ config, env });

    expect(second).not.toBe(first);
    expect(loadPluginRegistrySnapshotWithMetadata).toHaveBeenCalledTimes(2);
    expect(loadPluginManifestRegistry).toHaveBeenCalledTimes(2);
  });
});
