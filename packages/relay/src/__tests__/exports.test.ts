import { describe, expect, it } from "vitest";
import * as exports from "../index.js";

describe("exports", () => {
  it("should export the expected functions", () => {
    expect(Object.keys(exports).sort()).toMatchInlineSnapshot(`
      [
        "AuthHandlerError",
        "AuthRequiredError",
        "AuthTimeoutError",
        "DEFAULT_INFORMATION_CACHE_MS",
        "Relay",
        "RelayAuthChallengeChangedError",
        "RelayAuthChallengeStaleError",
        "RelayAuthChallengeTimeoutError",
        "RelayClosedError",
        "RelayConnectionClosedError",
        "RelayConnectionError",
        "RelayCountResponseError",
        "RelayCountTimeoutError",
        "RelayEventTimeoutError",
        "RelayEventVerdictError",
        "RelayFirstResponseTimeoutError",
        "RelayGroup",
        "RelayGroupError",
        "RelayLiveness",
        "RelayManagement",
        "RelayManagementError",
        "RelayPool",
        "SyncDirection",
        "completeOnEose",
        "estimateHllCardinality",
        "ignoreUnhealthyMailboxes",
        "ignoreUnhealthyRelays",
        "ignoreUnhealthyRelaysOnPointers",
        "isGroupReqProgress",
        "isReqProgress",
        "mergeHllRegisters",
        "onlyEvents",
        "reverseSwitchMap",
        "storeEvents",
      ]
    `);
  });
});
