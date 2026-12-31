/**
 * Shared by the parser-request tests (`tests/unit/content/parser-requests.test.ts`
 * and `tests/safari/parser-report.test.ts`): stand-ins for the `performance`
 * objects the injected script's requests go to outside Safari, and a record of
 * what arrives.
 *
 * jsdom's captured EventTarget methods work on its window only, so a test file
 * using this mocks `eventTargetDispatchEvent` (see the files). The getters are
 * replaced before the intrinsics first load, which capture them once.
 */
import { vi } from "vitest";
import { WATCH_EVENT } from "./channel";

export type Received = Array<[string, unknown]>;

/** An EventTarget standing in for a `performance`, with what it received. */
export function standIn(): { target: EventTarget; got: Received } {
  const target = Object.assign(new EventTarget(), { now: () => Date.now() });
  const got: Received = [];
  target.addEventListener(WATCH_EVENT, (e) => {
    got.push([(e as MessageEvent).data as string, (e as MessageEvent).source]);
  });
  return { target, got };
}

const realPerformance = window.performance;
const realParent = window.parent;
/** The window's `performance` and `parent` getters, replaced for the whole file. */
export const performanceGetter = vi.spyOn(window, "performance", "get");
export const parentGetter = vi.spyOn(window, "parent", "get");
export function resetGetters(): void {
  performanceGetter.mockReturnValue(realPerformance);
  parentGetter.mockReturnValue(realParent);
}
resetGetters();
