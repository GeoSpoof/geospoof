/**
 * Frames in shadow roots the injected script can't open: closed roots, roots
 * the parser declares, and copies of clonable roots. A frame whose first
 * address is `javascript:` runs no extension script of its own, so its parent
 * patches it; the content script finds it in the root and hands it over
 * (`src/content/shadow-frames.ts`). Each frame posts what its realm reads at
 * once and a second later.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect, SPOOF } from "./fixtures";

const TOKYO_NOON = Date.UTC(2024, 0, 15, 3);
const READ = `Intl.DateTimeFormat().resolvedOptions().timeZone + ' ' + (new Date(2024, 0, 15, 12) - ${TOKYO_NOON}) / 60000`;
const OK = `${SPOOF.timezone.identifier} 0`;

/**
 * A `javascript:` frame that posts `{ tag, v }` to the top at once and a
 * second later. `where` names the id of its host's parent, so a copy or a
 * moved host reports apart from the original.
 */
const where = `(function () { try { var h = frameElement.getRootNode().host; return h && h.parentNode && h.parentNode.id ? ':' + h.parentNode.id : ''; } catch (e) { return ':?'; } })()`;
const js = (tag: string) =>
  `javascript:void((function(){var t='${tag}'+${where};top.postMessage({tag:t,v:${READ}},'*');setTimeout(function(){top.postMessage({tag:t+'_later',v:${READ}},'*')},1000)})())`;
const frame = (tag: string) => `<iframe src="${js(tag)}"></iframe>`;
const root = (mode: "open" | "closed", inner: string, extra = "") =>
  `<template shadowrootmode="${mode}"${extra}>${inner}</template>`;

/** Markup the page's parser takes in one step: written by an inline script. */
const written = (html: string) => `<script>document.write(${JSON.stringify(html)})</script>`;

const HEAD = `<!doctype html><html><head><title>shadow frames</title><script>
window.__reads = {};
addEventListener("message", (e) => { if (e.data && typeof e.data.tag === "string") (window.__reads[e.data.tag] ||= []).push(e.data.v); });
</script></head><body>`;
const TAIL = `</body></html>`;

/** Each case: the page's body, and the tags whose reads must all be spoofed. */
const CASES: Record<string, { body: string; tags: string[] }> = {
  // The page's parser declares these roots. Written with `document.write`, the
  // host and its root come in one parser step, as they do in a page that
  // arrives in one piece; roots the parser makes in a later step than their
  // host are a separate case.
  "a parser-made closed root": {
    body: `${written(`<div>${root("closed", frame("closed"))}</div>`)}<p>after</p>`,
    tags: ["closed"],
  },
  "a parser-made open root": {
    body: `${written(`<div>${root("open", frame("open"))}</div>`)}<p>after</p>`,
    tags: ["open"],
  },
  "nested parser-made closed roots": {
    body: `${written(`<div>${root("closed", `<section>${root("closed", frame("nested"))}</section>`)}</div>`)}<p>after</p>`,
    tags: ["nested"],
  },
  "a host inside an open parser-made root": {
    body: written(
      `<div>${root("open", `<span><x-host>${root("closed", frame("inOpen"))}</x-host></span>`)}</div>`
    ),
    tags: ["inOpen"],
  },
  "a closed root at the end of the document": {
    body: `<p>before</p>${written(`<div>${root("closed", frame("atEnd"))}</div>`)}`,
    tags: ["atEnd"],
  },
  "a closed root from setHTMLUnsafe while the page loads": {
    body: `<div id="box"></div><script>
      box.setHTMLUnsafe(${JSON.stringify(`<section><div>${root("closed", frame("setHTMLLoading"))}</div></section>`)});
    </script><p>after</p>`,
    tags: ["setHTMLLoading"],
  },
  "a closed root from setHTMLUnsafe after load": {
    body: `<div id="box"></div><script>
      addEventListener("load", () => box.setHTMLUnsafe(${JSON.stringify(`<section><div>${root("closed", frame("setHTMLLoaded"))}</div></section>`)}));
    </script>`,
    tags: ["setHTMLLoaded"],
  },
  "a closed root from parseHTMLUnsafe": {
    body: `<div id="box"></div><script>
      addEventListener("load", () => {
        const parsed = Document.parseHTMLUnsafe(${JSON.stringify(`<section><div>${root("closed", frame("parsed"))}</div></section>`)});
        box.append(parsed.body.firstChild);
      });
    </script>`,
    tags: ["parsed"],
  },
  "copies of parser-made clonable roots": {
    body: `<div id="orig"><div id="o1">${root("open", frame("clonableOpen"), " shadowrootclonable")}</div><div id="o2">${root("closed", frame("clonableClosed"), " shadowrootclonable")}</div></div>
      <div id="copy"></div><script>
      addEventListener("load", () => { copy.append(o1.cloneNode(true), document.importNode(o2, true)); });
    </script>`,
    tags: ["clonableOpen:orig", "clonableOpen:copy", "clonableClosed:orig", "clonableClosed:copy"],
  },
  "a copy of a script-made closed clonable root": {
    body: `<div id="copy"></div><script>
      addEventListener("load", () => {
        const host = document.createElement("div");
        host.attachShadow({ mode: "closed", clonable: true }).innerHTML = ${JSON.stringify(frame("scriptClonable"))};
        copy.append(host.cloneNode(true));
      });
    </script>`,
    tags: ["scriptClonable:copy"],
  },
  "a moved host": {
    body: `<div id="a"><div id="h">${root("closed", frame("moved"))}</div></div><div id="b"></div><script>
      addEventListener("load", () => setTimeout(() => b.append(h), 1300));
    </script>`,
    tags: ["moved:a", "moved:b"],
  },
  "a closed root written into a frame's document in one write": {
    body: `<script>
      addEventListener("load", () => {
        const d = document.body.appendChild(document.createElement("iframe")).contentDocument;
        d.open();
        d.write(${JSON.stringify(`<div>${root("closed", frame("written"))}</div>`)});
        d.close();
      });
    </script>`,
    tags: ["written"],
  },
  "a closed root written into a frame's document in two writes, then closed": {
    body: `<script>
      addEventListener("load", () => {
        const d = document.body.appendChild(document.createElement("iframe")).contentDocument;
        d.open();
        d.write(${JSON.stringify(`<div>${root("closed", frame("writtenTwo"))}`)});
        d.write("</div>");
        d.close();
      });
    </script>`,
    tags: ["writtenTwo"],
  },
  "a closed root written in two writes with an insertion between, then closed": {
    body: `<script>
      addEventListener("load", () => {
        const d = document.body.appendChild(document.createElement("iframe")).contentDocument;
        d.open();
        d.write(${JSON.stringify(`<div>${root("closed", frame("writtenBetween"))}`)});
        d.head.appendChild(d.createElement("meta"));
        d.write("</div>");
        d.close();
      });
    </script>`,
    tags: ["writtenBetween"],
  },
  "javascript: frames that write a closed root into their own document": {
    body: `<script>
      window.__inner = ${JSON.stringify(`<div>${root("closed", frame("innerWrite"))}</div>`)};
    </script>
    <iframe id="light" src="javascript:void((document.write(top.__inner), document.close()))"></iframe>
    <div>${root("closed", `<iframe src="javascript:void((document.write(top.__inner), document.close()))"></iframe>`)}</div>`,
    tags: ["innerWrite"],
  },
  "a javascript: URL that returns a document in a closed root": {
    body: `<div>${root("closed", `<iframe src="javascript:'<script>var p = function (s) { top.postMessage({ tag: &quot;returned&quot; + s, v: ${READ.replace(/'/g, "&quot;")} }, &quot;*&quot;) }; p(&quot;&quot;); setTimeout(function () { p(&quot;_later&quot;) }, 1000)</scr' + 'ipt>'"></iframe>`)}</div>`,
    tags: ["returned"],
  },
};

let origin = "";
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const name = new URL(req.url ?? "/", "http://x").searchParams.get("case") ?? "";
  res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
  res.end(HEAD + (CASES[name]?.body ?? "") + TAIL);
});
test.beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => {
  server.close();
});
test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

for (const [name, { tags }] of Object.entries(CASES)) {
  test(`frames in shadow roots read the page's zone: ${name}`, async ({ context }) => {
    const page = await context.newPage();
    // The settings and the early seeds are in place before the page loads.
    await page.goto(`${origin}/`);
    await expect
      .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe(SPOOF.timezone.identifier);
    await page.goto(`${origin}/?case=${encodeURIComponent(name)}`, {
      waitUntil: "domcontentloaded",
    });
    // Each tag's distinct reads, at once and a second later.
    const want = Object.fromEntries(
      tags.flatMap((t) => [
        [t, [OK]],
        [`${t}_later`, [OK]],
      ])
    );
    const reads = () =>
      page.evaluate(() => {
        const all = (window as unknown as { __reads: Record<string, string[]> }).__reads;
        return Object.fromEntries(
          Object.entries(all).map(([tag, values]) => [tag, [...new Set(values)].sort()])
        );
      });
    await expect.poll(reads, { timeout: 8000 }).toEqual(want);
    await page.close();
  });
}
