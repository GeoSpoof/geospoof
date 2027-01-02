/**
 * A patched realm's layer computes local time from GeoSpoof's own view: the
 * realm's Date only constructs the result from a number, and the realm's
 * lastModified getter is never asked for a document's string. So the layer is
 * single over whatever the realm holds (its own GeoSpoof layer, settled or
 * not, or the page's changes).
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import * as state from "@/content/injected/state";
import { installDateConstructorOn } from "@/content/injected/date-constructor";
import {
  closureLastModifiedGetter,
  installLastModifiedOverride,
} from "@/content/injected/document-overrides";

const TOKYO = { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 };
const TOKYO_NOON = Date.UTC(2024, 0, 15, 3);

beforeEach(() => {
  state.setSpoofingEnabled(true);
  state.setTimezoneData(TOKYO);
});
afterEach(() => {
  state.setSpoofingEnabled(false);
  state.setTimezoneData(null);
});

/**
 * A realm whose Date records what it receives and parses every string 17 h
 * off (as a realm already spoofed by another layer would), and whose
 * getTimezoneOffset and Intl.DateTimeFormat throw.
 */
function poisonedRealm() {
  const received: unknown[][] = [];
  const RealmDate = function (this: unknown, ...a: unknown[]) {
    received.push(a);
    const shifted =
      a.length === 1 && typeof a[0] === "string" ? [Date.parse(a[0]) - 17 * 3600000] : a;
    return Reflect.construct(
      Date,
      shifted,
      (new.target as unknown as typeof Date | undefined) ?? Date
    ) as object;
  } as unknown as DateConstructor;
  Object.defineProperty(RealmDate, "prototype", { value: Date.prototype });
  const R = RealmDate as unknown as Record<string, unknown>;
  R.parse = (s: string) => Date.parse(s) - 17 * 3600000;
  R.UTC = Date.UTC;
  R.now = Date.now;
  const target: Record<string, unknown> = {
    Intl: {
      DateTimeFormat() {
        throw new TypeError("page");
      },
    },
  };
  installDateConstructorOn({
    target,
    originalDate: RealmDate,
    functionProto: Function.prototype,
    dateUTC: Date.UTC as (...a: unknown[]) => number,
    dateToPrimitive: (Date.prototype as unknown as Record<symbol, (h: string) => unknown>)[
      Symbol.toPrimitive
    ],
  });
  return { D: target.Date as DateConstructor, received };
}

describe("the frame layer's Date constructor and Date.parse", () => {
  test("the realm's Date receives only numbers", () => {
    const { D, received } = poisonedRealm();
    new D(2024, 0, 15, 12);
    new D("2024-01-15T12:00:00");
    new D("2024-01-15T12:00:00Z");
    new D("not a date");
    new D({ toString: () => "2024-01-15T12:00:00" } as unknown as string);
    expect(received.length).toBe(5);
    for (const args of received) {
      expect(args).toHaveLength(1);
      expect(typeof args[0]).toBe("number");
    }
  });

  test("results equal the top realm's, whatever the realm's Date parses", () => {
    const { D } = poisonedRealm();
    expect(new D(2024, 0, 15, 12).getTime()).toBe(TOKYO_NOON);
    expect(new D("2024-01-15T12:00:00").getTime()).toBe(TOKYO_NOON);
    expect(new D("2024-01-15T12:00:00Z").getTime()).toBe(Date.UTC(2024, 0, 15, 12));
    expect(D.parse("2024-01-15T12:00:00")).toBe(TOKYO_NOON);
    expect(new D("not a date").getTime()).toBeNaN();
  });
});

describe("the frame layer's lastModified", () => {
  test("parses the closure's getter's string, never calling the frame's for a document", () => {
    const closureGet = closureLastModifiedGetter();
    expect(closureGet).toBeTypeOf("function");
    let frameCalls = 0;
    const frameProto = Object.create(Document.prototype) as object;
    Object.defineProperty(frameProto, "lastModified", {
      get() {
        frameCalls++;
        throw new Error("the frame's getter was called");
      },
      configurable: true,
      enumerable: true,
    });
    installLastModifiedOverride(frameProto, closureGet);
    const doc = document.implementation.createHTMLDocument("x");
    Object.setPrototypeOf(doc, frameProto);
    const read = (doc as unknown as { lastModified: string }).lastModified;
    expect(read).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/);
    expect(frameCalls).toBe(0);
  });

  test("a receiver that isn't a Document gets the frame's own error", () => {
    const closureGet = closureLastModifiedGetter()!;
    class FrameTypeError extends Error {}
    const frameProto = Object.create(Document.prototype) as object;
    Object.defineProperty(frameProto, "lastModified", {
      get() {
        throw new FrameTypeError("frame brand check");
      },
      configurable: true,
      enumerable: true,
    });
    // jsdom throws its brand-check error from its own realm's TypeError; in a
    // browser the closure's getter throws the closure realm's, as this one does.
    const brandChecked = function (this: Document): string {
      if (!(this instanceof Document)) throw new TypeError("Illegal invocation");
      return closureGet.call(this);
    };
    installLastModifiedOverride(frameProto, brandChecked);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with a receiver below
    const get = Object.getOwnPropertyDescriptor(frameProto, "lastModified")!.get as (
      this: unknown
    ) => string;
    expect(() => get.call({})).toThrow(FrameTypeError);
  });
});
