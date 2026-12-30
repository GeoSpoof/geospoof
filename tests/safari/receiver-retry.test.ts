/**
 * Safari: when the native a wrapper replaces refuses the receiver, the wrapper
 * hands the call back to the native from its `catch`, in tail position. The
 * error the page gets is then the one the native throws for that last call, so
 * JavaScriptCore reports it as thrown from the page's own call.
 */
/* eslint-disable @typescript-eslint/unbound-method -- natives and getters are taken off their objects on purpose */
import { describe, expect, test } from "vitest";
import {
  installFramePass,
  installOverride,
  installScrubbedAccessor,
} from "@/content/injected/function-masking";
import { notADate } from "@/content/injected/date-receiver";
import {
  installGeolocationMethodsOn,
  type GeolocationOverrides,
} from "@/content/injected/geolocation";

const getTime = Date.prototype.getTime;

/** A Date-like native that records each call and the error it throws. */
function recordingNative() {
  const calls: Array<{ self: unknown; args: unknown[] }> = [];
  const errors: unknown[] = [];
  // A method, as natives are: no prototype, not a constructor.
  const native = {
    getHours(this: unknown, ...args: unknown[]): number {
      calls.push({ self: this, args });
      try {
        return getTime.call(this);
      } catch (e) {
        errors.push(e);
        throw e;
      }
    },
  }.getHours;
  return { native, calls, errors };
}

function thrown(f: () => unknown): unknown {
  try {
    f();
  } catch (e) {
    return e;
  }
  throw new Error("didn't throw");
}

describe("Safari: a receiver the native refuses goes back to the native", () => {
  test("a Date method on a receiver that isn't a Date", () => {
    const { native, calls, errors } = recordingNative();
    const proto = { getHours: native };
    installOverride(
      proto,
      "getHours",
      function (this: unknown): number {
        return native.call(this);
      },
      undefined,
      notADate
    );
    calls.length = 0;
    const receiver = {};
    const page = proto.getHours;
    const e = thrown(() => page.call(receiver, 1, 2));
    expect(e).toBeInstanceOf(TypeError);
    expect(calls.length).toBe(2);
    expect(calls[1]).toEqual({ self: receiver, args: [1, 2] });
    expect(e).toBe(errors[errors.length - 1]);
  });

  test("a Date whose override throws is not handed back", () => {
    const { native, calls } = recordingNative();
    const proto = { getHours: native };
    const ours = new RangeError("ours");
    installOverride(
      proto,
      "getHours",
      function (): number {
        throw ours;
      },
      undefined,
      notADate
    );
    calls.length = 0;
    const page = proto.getHours;
    expect(thrown(() => page.call(new Date(0)))).toBe(ours);
    expect(calls.length).toBe(0);
  });

  test("a getter on a receiver its native refuses", () => {
    const { native, calls, errors } = recordingNative();
    const proto = {};
    Object.defineProperty(proto, "value", { get: native, configurable: true });
    installScrubbedAccessor(proto, "value", {
      get(this: unknown) {
        return native.call(this);
      },
    });
    const get = Object.getOwnPropertyDescriptor(proto, "value")!.get!;
    const receiver = {};
    const e = thrown(() => get.call(receiver));
    expect(e).toBeInstanceOf(TypeError);
    expect(calls[calls.length - 1]).toEqual({ self: receiver, args: [] });
    expect(e).toBe(errors[errors.length - 1]);
    expect(errors.length).toBeGreaterThan(1);
  });

  test("a getter whose override throws where the native answers keeps its own error", () => {
    const { native } = recordingNative();
    const proto = {};
    Object.defineProperty(proto, "value", { get: native, configurable: true });
    const ours = new RangeError("ours");
    installScrubbedAccessor(proto, "value", {
      get() {
        throw ours;
      },
    });
    const get = Object.getOwnPropertyDescriptor(proto, "value")!.get!;
    expect(thrown(() => get.call(new Date(0)))).toBe(ours);
  });

  test("a getter that fails for lack of stack keeps its error, though the native would answer", () => {
    // Fails with a RangeError while `overflow` lasts, as a native at the
    // stack limit does; answers 0 for a Date otherwise.
    let overflow = 0;
    const native = {
      get value(): number {
        if (overflow > 0) {
          overflow--;
          throw new RangeError("Maximum call stack size exceeded.");
        }
        return getTime.call(this);
      },
    };
    const nativeGet = Object.getOwnPropertyDescriptor(native, "value")!.get!;
    const proto = {};
    Object.defineProperty(proto, "value", { get: nativeGet, configurable: true });
    installScrubbedAccessor(proto, "value", {
      get(this: unknown) {
        return 42 + (nativeGet.call(this) as number) * 0;
      },
    });
    const get = Object.getOwnPropertyDescriptor(proto, "value")!.get!;
    expect(get.call(new Date(0))).toBe(42);
    overflow = 2;
    expect(thrown(() => get.call(new Date(0)))).toBeInstanceOf(RangeError);
  });

  test("an override's own error on a receiver its native refuses is kept", () => {
    const { native, calls } = recordingNative();
    const proto = {};
    Object.defineProperty(proto, "value", { get: native, configurable: true });
    const ours = new RangeError("ours");
    installScrubbedAccessor(proto, "value", {
      get() {
        throw ours;
      },
    });
    const get = Object.getOwnPropertyDescriptor(proto, "value")!.get!;
    const before = calls.length;
    expect(thrown(() => get.call({}))).toBe(ours);
    // The receiver test ran; the native was not called a second time.
    expect(calls.length - before).toBe(1);
  });

  test("a geolocation method on a receiver its native refuses", () => {
    const geolocations = new WeakSet<object>();
    const calls: Array<{ name: string; self: unknown; args: unknown[] }> = [];
    const errors: unknown[] = [];
    function brand(name: string, self: unknown, args: unknown[]): void {
      calls.push({ name, self, args });
      if (typeof self !== "object" || self === null || !geolocations.has(self)) {
        const e = new TypeError("Type error");
        errors.push(e);
        throw e;
      }
    }
    const proto = {
      getCurrentPosition(this: unknown, ...args: unknown[]): void {
        brand("getCurrentPosition", this, args);
      },
      watchPosition(this: unknown, ...args: unknown[]): number {
        brand("watchPosition", this, args);
        return 1;
      },
      clearWatch(this: unknown, ...args: unknown[]): void {
        brand("clearWatch", this, args);
      },
    };
    const natives = { ...proto };
    // Function expressions, as the real overrides are (installOverride wraps them).
    const overrides = {
      getCurrentPosition: function (this: unknown, ...args: unknown[]): void {
        natives.getCurrentPosition.apply(this, args);
      },
      watchPosition: function (this: unknown, ...args: unknown[]): number {
        return natives.watchPosition.apply(this, args);
      },
      clearWatch: function (this: unknown, ...args: unknown[]): void {
        natives.clearWatch.apply(this, args);
      },
    } as unknown as GeolocationOverrides;
    installGeolocationMethodsOn(proto, overrides, natives.clearWatch);
    const geolocation = Object.create(proto) as object;
    geolocations.add(geolocation);

    const success = (): void => {};
    calls.length = 0;
    const e = thrown(() => proto.getCurrentPosition.call({}, success));
    expect(e).toBeInstanceOf(TypeError);
    expect(e).toBe(errors[errors.length - 1]);
    expect(calls[calls.length - 1]).toEqual({
      name: "getCurrentPosition",
      self: {},
      args: [success],
    });
    // The receiver test is the native clearWatch(0).
    expect(calls).toContainEqual({ name: "clearWatch", self: {}, args: [0] });

    // A receiver the native accepts is not tested again or handed back.
    calls.length = 0;
    proto.watchPosition.call(geolocation, success);
    expect(calls.map((c) => c.name)).toEqual(["watchPosition"]);
  });

  test("in a frame's pass nothing of the frame's is called that the page didn't call", () => {
    const { native, calls } = recordingNative();
    const proto = {};
    Object.defineProperty(proto, "value", { get: native, configurable: true });
    installFramePass(() => {
      installScrubbedAccessor(proto, "value", {
        get(this: unknown) {
          return native.call(this);
        },
      });
    });
    expect(calls.length).toBe(0);
    const get = Object.getOwnPropertyDescriptor(proto, "value")!.get!;
    expect(thrown(() => get.call({}))).toBeInstanceOf(TypeError);
    expect(calls.length).toBe(1);
  });
});
