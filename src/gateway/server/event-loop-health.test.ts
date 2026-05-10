import { describe, expect, it } from "vitest";
import { resolveGatewayEventLoopHealthReasonsForSample } from "./event-loop-health.js";

describe("resolveGatewayEventLoopHealthReasonsForSample", () => {
  it("does not mark short CPU/utilization samples as degraded without delay", () => {
    expect(
      resolveGatewayEventLoopHealthReasonsForSample({
        intervalMs: 250,
        delayP99Ms: 0,
        delayMaxMs: 0,
        utilization: 1,
        cpuCoreRatio: 4,
      }),
    ).toEqual([]);
  });

  it("still reports event loop delay immediately", () => {
    expect(
      resolveGatewayEventLoopHealthReasonsForSample({
        intervalMs: 250,
        delayP99Ms: 0,
        delayMaxMs: 1_500,
        utilization: 0,
        cpuCoreRatio: 0,
      }),
    ).toEqual(["event_loop_delay"]);
  });

  it("reports sustained CPU and utilization pressure", () => {
    expect(
      resolveGatewayEventLoopHealthReasonsForSample({
        intervalMs: 5_000,
        delayP99Ms: 0,
        delayMaxMs: 0,
        utilization: 0.99,
        cpuCoreRatio: 1,
      }),
    ).toEqual(["event_loop_utilization", "cpu"]);
  });
});
