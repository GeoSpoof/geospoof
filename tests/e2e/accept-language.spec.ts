/**
 * With a Reported Language, every request a page causes carries it in
 * `Accept-Language`: the navigation, its subresources, beacons and pings,
 * `<object>` and `<embed>` documents, CSP reports and WebSocket handshakes.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect } from "./fixtures";

const PATHS = [
  "/main",
  "/fetch",
  "/img",
  "/beacon",
  "/ping-attr",
  "/object-doc",
  "/embed-doc",
  "/csp-report",
  "/ws",
] as const;

const MAIN = `<!doctype html><html><head><title>m</title></head><body>
<a id="pinger" href="#x" ping="/ping-attr">p</a>
<object data="/object-doc" type="text/html"></object>
<embed src="/embed-doc" type="text/html">
<img src="/img">
<script>
navigator.sendBeacon("/beacon", "x");
fetch("/fetch");
new WebSocket("ws://" + location.host + "/ws");
</script></body></html>`;

test("every request a page causes carries the Reported Language", async ({
  context,
  extension,
}) => {
  await extension.setUpSpoof({ localeSpoofing: { mode: "custom", locale: "de-DE" } });
  const seen = new Map<string, string | null>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (!seen.has(path)) seen.set(path, req.headers["accept-language"] ?? null);
    req.resume();
    req.on("end", () => {
      if (path === "/main") {
        res.writeHead(200, {
          "content-type": "text/html",
          "cache-control": "no-store",
          "content-security-policy-report-only": "img-src 'none'; report-uri /csp-report",
        });
        return res.end(MAIN);
      }
      if (path === "/ws") {
        res.writeHead(400);
        return res.end();
      }
      const doc = path.endsWith("-doc");
      res.writeHead(200, { "content-type": doc ? "text/html" : "text/plain" });
      res.end(doc ? "<!doctype html><p>d</p>" : "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // The header rule is installed after the settings change; the first
    // navigation waits for it.
    await expect
      .poll(() =>
        extension.serviceWorker.evaluate(
          async () =>
            (
              await (
                globalThis as unknown as {
                  chrome: { declarativeNetRequest: { getSessionRules(): Promise<unknown[]> } };
                }
              ).chrome.declarativeNetRequest.getSessionRules()
            ).length
        )
      )
      .toBeGreaterThan(0);
    const page = await context.newPage();
    await page.goto(`${origin}/main`);
    await expect.poll(() => page.evaluate(() => navigator.language)).toBe("de-DE");
    await page.click("#pinger");
    await expect.poll(() => PATHS.filter((p) => !seen.has(p)), { timeout: 10_000 }).toEqual([]);
    for (const path of PATHS) {
      expect.soft(seen.get(path), path).toMatch(/^de-DE/);
    }
  } finally {
    server.close();
  }
});
