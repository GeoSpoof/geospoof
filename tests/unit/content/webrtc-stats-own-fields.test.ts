/**
 * The `getStats()` wrapper clears a local candidate's address fields only where
 * the entry has them. A field the entry lacks is neither looked up nor written
 * through `Object.prototype`, so an accessor the page put there never runs.
 */
import { describe, test, expect, beforeAll, afterEach, vi } from "vitest";

let installRTCPrototypeOverrides: (proto: RTCPeerConnection) => void;
let setWebRTCProtectionEnabled: (v: boolean) => void;

beforeAll(async () => {
  // jsdom has no WebRTC; a Map stands in for the report, as the native is map-like.
  (globalThis as Record<string, unknown>).RTCStatsReport = class RTCStatsReport extends Map {};
  vi.resetModules();
  ({ installRTCPrototypeOverrides } = await import("@/content/injected/webrtc"));
  ({ setWebRTCProtectionEnabled } = await import("@/content/injected/state"));
});

const added: string[] = [];
afterEach(() => {
  for (const key of added) delete (Object.prototype as Record<string, unknown>)[key];
  added.length = 0;
});

function statsProto(entry: Record<string, unknown>): RTCPeerConnection {
  const Report = (globalThis as unknown as { RTCStatsReport: new (e: unknown) => unknown })
    .RTCStatsReport;
  const report = new Report([["candidate", entry]]);
  const proto = {
    setConfiguration() {},
    getStats() {
      return Promise.resolve(report);
    },
  } as unknown as RTCPeerConnection;
  installRTCPrototypeOverrides(proto);
  return proto;
}

describe("getStats scrub", () => {
  test("clears the address an entry has", async () => {
    setWebRTCProtectionEnabled(true);
    const entry = { type: "local-candidate", address: "192.0.2.1", ip: "192.0.2.1" };
    await statsProto(entry).getStats();
    expect(entry.address).toBeUndefined();
    expect(entry.ip).toBeUndefined();
  });

  test("runs no accessor on Object.prototype for a field the entry lacks", async () => {
    setWebRTCProtectionEnabled(true);
    const calls: string[] = [];
    for (const key of ["address", "ip", "relatedAddress"]) {
      added.push(key);
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        get() {
          calls.push("get " + key);
          return undefined;
        },
        set() {
          calls.push("set " + key);
        },
      });
    }
    const entry = { type: "local-candidate", port: 9 };
    await statsProto(entry).getStats();
    expect(calls).toEqual([]);
  });
});
