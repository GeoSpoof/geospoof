/**
 * Overrides hand the native the page's own arguments, count included (issue
 * #295 verification, P3). Passing named parameters on gave the native that
 * many arguments, so `insertBefore(node)` (one argument) succeeded where the
 * native throws, and a missing argument failed with a different message.
 */
/* eslint-disable @typescript-eslint/unbound-method -- methods are compared and applied with explicit receivers */
import { describe, test, expect, vi, beforeAll } from "vitest";

/** What `run` throws (or "ok"), as `name: message`. */
function outcome(run: () => unknown): string {
  try {
    run();
    return "ok";
  } catch (e) {
    return `${(e as Error).name}: ${(e as Error).message}`;
  }
}

describe("DOM insertion overrides", () => {
  const native = {
    insertBefore: Node.prototype.insertBefore,
    replaceChild: Node.prototype.replaceChild,
    insertAdjacentElement: Element.prototype.insertAdjacentElement,
    insertAdjacentHTML: Element.prototype.insertAdjacentHTML,
  };
  /** Call a method with exactly the arguments given, as a page can. */
  const call1 = (host: HTMLElement, method: string, arg: unknown): unknown =>
    Reflect.apply((host as unknown as Record<string, (...a: unknown[]) => unknown>)[method], host, [
      arg,
    ]);
  const callN = (host: HTMLElement, method: string, args: unknown[]): unknown =>
    Reflect.apply(
      (host as unknown as Record<string, (...a: unknown[]) => unknown>)[method],
      host,
      args
    );
  const calls: Array<[string, (host: HTMLElement) => unknown]> = [
    [
      "insertBefore with one argument",
      (h) => call1(h, "insertBefore", document.createElement("i")),
    ],
    [
      "replaceChild with one argument",
      (h) => call1(h, "replaceChild", document.createElement("i")),
    ],
    [
      "insertAdjacentElement with one argument",
      (h) => call1(h, "insertAdjacentElement", "beforeend"),
    ],
    ["insertAdjacentHTML with one argument", (h) => call1(h, "insertAdjacentHTML", "beforeend")],
    // The fragment check reads the argument before the native runs; it must
    // not throw first, with an error of its own.
    ...(["appendChild", "insertBefore", "replaceChild"] as const).flatMap(
      (method): Array<[string, (host: HTMLElement) => unknown]> => [
        [`${method} with no argument`, (h) => callN(h, method, [])],
        [`${method} with a non-Node argument`, (h) => callN(h, method, [{}, null])],
        [
          `${method} on a non-Node receiver with no argument`,
          () =>
            Reflect.apply(
              Node.prototype[method] as (...a: unknown[]) => unknown,
              Object.create(null),
              []
            ),
        ],
        [
          `${method} on a non-Node receiver`,
          () =>
            Reflect.apply(
              Node.prototype[method] as (...a: unknown[]) => unknown,
              Object.create(null),
              [document.createElement("i"), null]
            ),
        ],
      ]
    ),
  ];
  const expected: Record<string, string> = {};

  beforeAll(async () => {
    for (const [label, call] of calls)
      expected[label] = outcome(() => call(document.createElement("div")));
    vi.resetModules();
    const { installDomInsertionWrapping } = await import("@/content/injected/dom-insertion");
    installDomInsertionWrapping();
  });

  test("the overrides are installed", () => {
    expect(Node.prototype.insertBefore).not.toBe(native.insertBefore);
    expect(Element.prototype.insertAdjacentHTML).not.toBe(native.insertAdjacentHTML);
  });

  for (const [label, call] of calls) {
    test(`${label} fails as the native does`, () => {
      expect(expected[label]).not.toBe("ok");
      expect(outcome(() => call(document.createElement("div")))).toBe(expected[label]);
    });
  }
});

describe("iframe accessors", () => {
  const get = (key: string) =>
    Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, key)?.get as () => unknown;
  const expected: Record<string, string> = {};
  beforeAll(async () => {
    for (const key of ["contentWindow", "contentDocument"])
      expected[key] = outcome(() => Reflect.apply(get(key), Object.create(null), []));
    vi.resetModules();
    const { installIframePatching } = await import("@/content/injected/iframe-patching");
    installIframePatching();
  });
  for (const key of ["contentWindow", "contentDocument"]) {
    test(`${key} on a non-iframe receiver fails as the native does`, () => {
      expect(expected[key]).not.toBe("ok");
      expect(outcome(() => Reflect.apply(get(key), Object.create(null), []))).toBe(expected[key]);
    });
  }
});
