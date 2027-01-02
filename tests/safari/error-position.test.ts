/**
 * Safari: an error the engine throws inside one of GeoSpoof's wrappers reaches
 * the page with the page's own position. JavaScriptCore shows every extension
 * script's frames as `webkit-masked-url://hidden/` and records the topmost
 * non-native frame's position on the error itself (own `sourceURL`, `line`,
 * `column`), so both the stack and those three fields have to name the page.
 */
import { describe, expect, test, vi } from "vitest";
vi.mock("@/shared/intrinsics", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/intrinsics")>();
  // The stack JavaScriptCore gives an error made inside the injected script.
  class InjectedScriptError {
    stack = "@webkit-masked-url://hidden/:12:30\nglobal code@webkit-masked-url://hidden/:9999:5";
  }
  return { ...actual, NativeError: InjectedScriptError };
});
const PAGE = "https://example.test/app/page.html";
/** A TypeError shaped as JavaScriptCore shapes one thrown through a wrapper. */
function jscError(): TypeError & { line: number; column: number; sourceURL: string } {
  const e = new TypeError("Type error");
  const own = (key: string, value: unknown): void => {
    Object.defineProperty(e, key, { value, writable: true, enumerable: false, configurable: true });
  };
  own("line", 3118);
  own("column", 21);
  own("sourceURL", "webkit-masked-url://hidden/");
  own(
    "stack",
    [
      "getTimezoneOffset@[native code]",
      "method@webkit-masked-url://hidden/:3118:21",
      `@${PAGE}:7:59`,
      `props@${PAGE}:4:33`,
      `global code@${PAGE}:18:3`,
    ].join("\n")
  );
  return e as TypeError & { line: number; column: number; sourceURL: string };
}
describe("Safari: errors thrown through a wrapper carry the page's position", () => {
  test("the stack loses GeoSpoof's frames and the position is the page's call site", async () => {
    const { stripExtensionFramesFromStack } = await import("@/content/injected/function-masking");
    const e = jscError();
    stripExtensionFramesFromStack(e);
    expect(e.stack).toBe(
      [
        "getTimezoneOffset@[native code]",
        `@${PAGE}:7:59`,
        `props@${PAGE}:4:33`,
        `global code@${PAGE}:18:3`,
      ].join("\n")
    );
    expect([e.sourceURL, e.line, e.column]).toEqual([PAGE, 7, 59]);
    // The fields keep the engine's descriptor flags.
    expect(Object.getOwnPropertyDescriptor(e, "line")).toEqual({
      value: 7,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  });
  test("an error the page's own code positioned is left as it is", async () => {
    const { stripExtensionFramesFromStack } = await import("@/content/injected/function-masking");
    const e = jscError();
    Object.defineProperty(e, "sourceURL", { value: PAGE, writable: true, configurable: true });
    Object.defineProperty(e, "line", { value: 40, writable: true, configurable: true });
    stripExtensionFramesFromStack(e);
    expect([e.sourceURL, e.line, e.column]).toEqual([PAGE, 40, 21]);
  });
  test("the Reflect.construct frame of a wrapper goes with it, the page's own stays", async () => {
    const { stripExtensionFramesFromStack } = await import("@/content/injected/function-masking");
    const e = jscError();
    e.stack = [
      "DateTimeFormat@[native code]",
      "construct@[native code]",
      "@webkit-masked-url://hidden/:4013:24",
      "construct@[native code]",
      `@${PAGE}:8:45`,
    ].join("\n");
    stripExtensionFramesFromStack(e);
    expect(e.stack).toBe(
      ["DateTimeFormat@[native code]", "construct@[native code]", `@${PAGE}:8:45`].join("\n")
    );
    expect([e.sourceURL, e.line, e.column]).toEqual([PAGE, 8, 45]);
  });
  test("a caller in eval code leaves the error with no own sourceURL", async () => {
    const { stripExtensionFramesFromStack } = await import("@/content/injected/function-masking");
    const e = jscError();
    e.stack = [
      "getTimezoneOffset@[native code]",
      "method@webkit-masked-url://hidden/:3118:21",
      "eval code@",
      "eval@[native code]",
      `global code@${PAGE}:2:11`,
    ].join("\n");
    stripExtensionFramesFromStack(e);
    expect(e.stack).toBe(
      [
        "getTimezoneOffset@[native code]",
        "eval code@",
        "eval@[native code]",
        `global code@${PAGE}:2:11`,
      ].join("\n")
    );
    expect(Object.prototype.hasOwnProperty.call(e, "sourceURL")).toBe(false);
  });

  test("a page function whose name contains the native marker is the caller", async () => {
    const { stripExtensionFramesFromStack } = await import("@/content/injected/function-masking");
    const e = jscError();
    e.stack = [
      "getTimezoneOffset@[native code]",
      "method@webkit-masked-url://hidden/:3118:21",
      `y@[native code]@${PAGE}:4:77`,
      `global code@${PAGE}:5:8`,
    ].join("\n");
    stripExtensionFramesFromStack(e);
    expect([e.line, e.column]).toEqual([4, 77]);
  });
});
