import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { allowSlowConnections } from "../src/connections";

const initial = net.getDefaultAutoSelectFamilyAttemptTimeout();
afterEach(() => net.setDefaultAutoSelectFamilyAttemptTimeout(initial));

describe("allowSlowConnections", () => {
  it("raises Node's older, shorter time per address", () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(250);
    allowSlowConnections();
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(500);
  });

  it("keeps a longer time", () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(2_000);
    allowSlowConnections();
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(2_000);
  });
});
