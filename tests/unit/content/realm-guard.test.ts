/**
 * The parent's claim on a realm: once per document, whatever layer the
 * realm already holds, and again for the next document in the same window.
 */
import { describe, test, expect, vi, afterEach } from "vitest";

afterEach(() => {
  vi.resetModules();
});

/** A window showing a new document. */
function realm(): Window {
  return { document: {} } as unknown as Window;
}

describe("claimRealm", () => {
  test("a realm is patched once", async () => {
    const guard = await import("@/content/injected/realm-guard");
    const win = realm();
    expect(guard.claimRealm(win)).toBe(true);
    expect(guard.claimRealm(win)).toBe(false);
  });

  test("a new document in the same window (the window the browser keeps for it) is patched again", async () => {
    const guard = await import("@/content/injected/realm-guard");
    const win = realm() as unknown as { document: object };
    expect(guard.claimRealm(win as unknown as Window)).toBe(true);
    win.document = {};
    expect(guard.claimRealm(win as unknown as Window)).toBe(true);
    expect(guard.claimRealm(win as unknown as Window)).toBe(false);
  });

  test("a realm whose own layer already spoofs is patched too", async () => {
    const guard = await import("@/content/injected/realm-guard");
    const win = realm() as unknown as Record<string, unknown>;
    win.Intl = { DateTimeFormat: Intl.DateTimeFormat };
    expect(guard.claimRealm(win as unknown as Window)).toBe(true);
  });

  test("a cross-origin window (no readable document): not patched", async () => {
    const guard = await import("@/content/injected/realm-guard");
    const win = {
      get document(): never {
        throw new DOMException("Blocked a frame", "SecurityError");
      },
    } as unknown as Window;
    expect(guard.claimRealm(win)).toBe(false);
  });
});
