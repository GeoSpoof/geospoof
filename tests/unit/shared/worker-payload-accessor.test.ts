/**
 * The worker's navigator.language and languages getters print as the native
 * getter they replace prints: SpiderMonkey and JavaScriptCore print a WebIDL
 * getter without the `get ` prefix, V8 with it.
 */
import vm from "node:vm";
import { buildStandaloneWorkerPayload } from "@/shared/worker-payload";
const LOCALE = { tag: "fr-FR", languages: ["fr-FR", "fr"] };
const TZ = "Asia/Kolkata";
interface Realm {
  evalInRealm: <T>(expr: string) => T;
}
describe("worker payload — navigator.language getter toString", () => {
  function realmWithGetter(get: () => unknown): Realm {
    function WorkerNavigator(this: unknown): void {
      /* shape only */
    }
    Object.defineProperty(WorkerNavigator.prototype, "language", {
      get,
      configurable: true,
      enumerable: true,
    });
    const navigator = new (WorkerNavigator as unknown as new () => object)();
    const sandbox: Record<string, unknown> = { self: {}, WorkerNavigator, navigator };
    vm.createContext(sandbox);
    vm.runInContext(buildStandaloneWorkerPayload(TZ, LOCALE, false, false), sandbox);
    return { evalInRealm: <T>(expr: string): T => vm.runInContext(expr, sandbox) as T };
  }
  const SRC = `Function.prototype.toString.call(Object.getOwnPropertyDescriptor(WorkerNavigator.prototype, "language").get)`;
  it("prints without the prefix when the native getter does", () => {
    // A bound function prints `function () { [native code] }`, the unprefixed
    // native form SpiderMonkey and JavaScriptCore give a WebIDL getter.
    const r = realmWithGetter(
      function (this: unknown) {
        return "en-US";
      }.bind(null)
    );
    const src = r.evalInRealm<string>(SRC);
    expect(src).toContain("language()");
    expect(src).not.toContain("get language");
    expect(
      r.evalInRealm<string>(
        `Object.getOwnPropertyDescriptor(WorkerNavigator.prototype, "language").get.name`
      )
    ).toBe("get language");
  });
  it("keeps the prefix when the native getter isn't native code", () => {
    const r = realmWithGetter(() => "en-US");
    expect(r.evalInRealm<string>(SRC)).toContain("get language()");
  });
});
