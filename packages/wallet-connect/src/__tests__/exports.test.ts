import { describe, expect, it } from "vitest";
import * as exports from "../index.js";

describe("exports", () => {
  it("resolves the published types subpath", async () => {
    const types = await import("applesauce-wallet-connect/types");

    expect(Object.keys(types)).toEqual([]);
  });

  it("should export the expected functions", () => {
    expect(Object.keys(exports).sort()).toMatchInlineSnapshot(`
      [
        "Factories",
        "Helpers",
        "WalletConnect",
        "WalletService",
        "getConnectionMethods",
      ]
    `);
  });
});
