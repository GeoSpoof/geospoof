/**
 * Safari: when the native a wrapper replaces refuses the receiver, the wrapper
 * hands the call back to the native from its `catch`, in tail position. The
 * error the page gets is then the one the native throws for that last call, so
 * JavaScriptCore reports it as thrown from the page's own call.
 */
/* eslint-disable @typescript-eslint/unbound-method -- natives and getters are taken off their objects on purpose */
import { describe, expect, test } from "vitest";
import { installOverride, installScrubbedAccessor } from "@/content/injected/function-masking";
import { notADate } from "@/content/injected/date-receiver";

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
});
