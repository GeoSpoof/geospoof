/**
 * Temporal's `toLocaleString` formats in the default zone and locale, so it has
 * to use the spoofed zone and Reported Language like `Date`'s does.
 */
import { test, expect, SPOOF } from "./fixtures";

/** A function expression: the same moment formatted by Temporal and by Date. */
const READ = `() => {
  const ms = Date.UTC(2024, 0, 15, 3);
  const instant = Temporal.Instant.fromEpochMilliseconds(ms);
  const options = { timeZoneName: "long" };
  return {
    language: instant.toLocaleString() === instant.toLocaleString("ja-JP"),
    zone: instant.toLocaleString("en", options).includes("Japan Standard Time"),
    explicit: instant.toLocaleString("en", { ...options, timeZone: "UTC" }).includes("Coordinated Universal Time"),
    plain: Temporal.PlainDate.from("2024-01-15").toLocaleString() === new Intl.DateTimeFormat("ja-JP").format(new Date(ms)),
  };
}`;
const ALL = { language: true, zone: true, explicit: true, plain: true };

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof({ localeSpoofing: { mode: "custom", locale: "ja-JP" } });
});

test("Temporal formats in the spoofed zone and language", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() =>
      page.evaluate(() => [Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language])
    )
    .toEqual([SPOOF.timezone.identifier, "ja-JP"]);
  const seen = await page.evaluate(`(async () => {
    const read = ${READ};
    const frame = document.body.appendChild(document.createElement("iframe"));
    const code = "postMessage((" + read + ")())";
    const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
    return {
      top: read(),
      frame: frame.contentWindow.eval("(" + read + ")()"),
      worker: await new Promise((r) => (worker.onmessage = (e) => r(e.data))),
    };
  })()`);
  expect(seen).toEqual({ top: ALL, frame: ALL, worker: ALL });
});
