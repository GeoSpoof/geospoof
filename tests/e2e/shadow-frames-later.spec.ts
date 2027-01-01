/**
 * Frames in closed roots of documents that load in several steps get the
 * page's settings: with page code running during the parse, with the parser
 * waiting for a script, a stylesheet or the response, and in documents written
 * in parts. Each frame's first address is `javascript:`, so its parent patches
 * it; the content script looks up what each record, script and write names
 * (`src/content/shadow-frames.ts`). Every frame posts what its
 * realm reads at once and a second later. Each case is its own same-origin
 * document in a frame of the top page.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect, SPOOF } from "./fixtures";

const TOKYO_NOON = Date.UTC(2024, 0, 15, 3);
const READ = `Intl.DateTimeFormat().resolvedOptions().timeZone+' '+(new Date(2024,0,15,12)-${TOKYO_NOON})/60000`;
const OK = `${SPOOF.timezone.identifier} 0`;
const js = (tag: string) =>
  `javascript:void(top.postMessage({tag:'${tag}',v:${READ}},'*'),setTimeout(function(){top.postMessage({tag:'${tag}_later',v:${READ}},'*')},1000))`;
const root = (tag: string) =>
  `<template shadowrootmode="closed"><iframe src="${js(tag)}"></iframe></template>`;
const esc = (s: string) => JSON.stringify(s).replace(/<\//g, "<\\/");
const INS = `document.head.appendChild(document.createElement('i'))`;
const END = `document.body.append(document.createElement('i'))`;
const DEF = (name: string, body: string) =>
  `<script>customElements.define('${name}',class extends HTMLElement{${body}})</script>`;
/** Page code that runs every millisecond, during the server's pause too. */
const tick = (body: string) =>
  `<script>window.__n=0;setInterval(function(){try{window.__n++;${body}}catch(e){}},1)</script>`;
/** Page code that runs once, 150 ms into the server's pause. */
const once = (body: string) =>
  `<script>setTimeout(function(){try{${body}}catch(e){}},150)</script>`;
/** Insertions into `<head>` every 20 ms while the parser waits. */
const POLLUTE = `<script>setInterval(function(){${INS}},20)</script>`;
const close = (d: string) => `setTimeout(function(){${d}.close()},2500)`;
/** A frame `w` of the case's document, opened and written by the case's script. */
const parts = (get: string, tag: string, pre = "") =>
  `<iframe id="w"></iframe><script>{${pre}var f=document.getElementById('w');var d=${get};d.open();d.write('<div>');setTimeout(function(){d.write(${esc(root(tag) + "</div>")})},50);${close("d")}}</script>`;
/** As `parts`, into a frame that was opened, written and closed once before. */
const again = (tag: string, pre = "") =>
  `<iframe id="w"></iframe><script>{${pre}var d=frames[0].document;d.open();d.write('<p>x</p>');d.close();setTimeout(function(){d.open();d.write('<div>');setTimeout(function(){d.write(${esc(root(tag) + "</div>")})},50);${close("d")}},200)}</script>`;
/** Listeners of the page's that stop every event GeoSpoof could follow, on window `w`. */
const STOP = (w: string) =>
  `${w}.addEventListener('error',function(e){if(e.target&&e.target.localName==='script')e.stopImmediatePropagation()},true);` +
  `${w}.addEventListener('readystatechange',function(e){e.stopImmediatePropagation()},true);` +
  `${w}.addEventListener('load',function(e){if(e.target&&e.target.localName==='script')e.stopImmediatePropagation()},true);` +
  `${w}.document.addEventListener('load',function(e){if(e.target&&e.target.localName==='script')e.stopImmediatePropagation()},true);`;
/** A host and its parser-blocking script, which fails after 400 ms. */
const SLOW_HOST = `<div><script src="/gone.js?ms=400"></script>`;
/** A host whose parser-blocking script fails after 400 ms, then the host's root. */
const blocked = (tag: string) => `<div><script src="/gone.js?ms=400"></script>${root(tag)}</div>`;
const FRAME = `var f=document.getElementById('w'),d=f.contentDocument,fw=f.contentWindow;`;
/**
 * A timer's writes into the case's document while its response is paused,
 * after `clear`; `opener` is a first write that parses nothing, followed by
 * the page's listeners.
 */
const opensLoading = (tag: string, clear: string, opener = "", first = SLOW_HOST) =>
  `<script>setTimeout(function(){${clear}${opener}${opener ? STOP("window") : ""}document.write(${esc(first)});${opener ? "" : STOP("window")}document.write(${esc(root(tag) + "</div>")})},150)</script>`;
const loadingOpen = (tag: string, clear: string, opener?: string, first?: string): Case => ({
  split: [opensLoading(tag, clear, opener, first), "<p>w</p>", "<p>rest</p>"],
});
const CLEAR = "document.replaceChildren();";
const nest = (n: number, tag: string): [string, string] => [
  `${"<div>".repeat(n - 1)}<div class="h">`,
  `${root(tag)}${"</div>".repeat(n)}<p>after</p>`,
];
const tables = (n: number, tag: string): [string, string] => [
  `${"<table><tr><td>".repeat(n)}<div class="h">`,
  `${root(tag)}</div>${"</td></tr></table>".repeat(n)}<p>after</p>`,
];

/**
 * A case: one document's body (and head), or a response the server pauses in
 * twice for 400 ms, after `split[1]` and after `split[2]`.
 */
type Case = ({ body: string } | { split: [string, string, string] }) & { head?: string };
const GROUPS: Record<string, Record<string, Case>> = {
  "page code in the host, in the parser's step": {
    script: { body: `<div><script>${INS}</script>${root("script")}</div><p>after</p>` },
    scriptAtEnd: { body: `<div><script>${INS}</script>${root("scriptAtEnd")}</div>` },
    scriptMovesParent: {
      body: `<div><span><script>document.body.append(document.currentScript.parentNode)</script></span>${root("scriptMovesParent")}</div><p>after</p>`,
    },
    observer: {
      body: `<script>let n=0;new MutationObserver(function(){if(n++<3)document.head.appendChild(document.createElement('b'))}).observe(document,{childList:true,subtree:true})</script><div><script>0</script>${root("observer")}</div><p>after</p>`,
    },
    nestedHost: {
      body: `<div><template shadowrootmode="closed"><span><script>${INS}</script>${root("nestedHost")}</span></template></div><p>after</p>`,
    },
    elementBefore: {
      body: `${DEF("x-a", `constructor(){super();${INS}}`)}<div><x-a></x-a>${root("elementBefore")}</div><p>after</p>`,
    },
    elementConnected: {
      body: `${DEF("x-c", `connectedCallback(){${INS}}`)}<div><x-c></x-c>${root("elementConnected")}</div><p>after</p>`,
    },
    elementAppends: {
      body: `${DEF("x-e", `connectedCallback(){${END}}`)}<div><x-e></x-e>${root("elementAppends")}</div><p>after</p>`,
    },
  },
  "the parser waiting in the host": {
    slowScript: {
      body: `<div><script src="/slow.js?ms=400"></script>${root("slowScript")}</div><p>after</p>`,
    },
    slowScriptAtEnd: {
      body: `<div><script src="/slow.js?ms=400"></script>${root("slowScriptAtEnd")}</div>`,
    },
    slowScriptInsertions: {
      body: `${POLLUTE}<div><script src="/slow.js?ms=400"></script>${root("slowScriptInsertions")}</div><p>after</p>`,
    },
    slowScriptInsertionsAtEnd: {
      body: `${POLLUTE}<div><script src="/slow.js?ms=400"></script>${root("slowScriptInsertionsAtEnd")}</div>`,
    },
    slowScriptInChild: {
      split: [
        "",
        `<div class="h"><span><script src="/gone.js?ms=400"></script></span>`,
        `${root("slowScriptInChild")}</div><p>after</p>`,
      ],
    },
    slowStylesheet: {
      body: `${POLLUTE}<link rel="stylesheet" href="/slow.css?ms=400"><div><script>0</script>${root("slowStylesheet")}</div><p>after</p>`,
    },
  },
  "the server pausing after the host": {
    plain: { split: ["", `<div class="h">`, `${root("plain")}</div><p>after</p>`] },
    fosterParented: {
      split: ["", `<table><div class="h">`, `${root("fosterParented")}</div></table><p>after</p>`],
    },
    fosterParentedRows: {
      split: [
        "",
        `<table><div class="h">`,
        `${root("fosterParentedRows")}</div><tr><td>x</td></tr></table><p>after</p>`,
      ],
    },
    nestedHostLightDom: {
      split: [
        "",
        `<div><template shadowrootmode="closed"><span class="h">`,
        `${root("nestedHostLightDom")}</span></template><b>light</b></div><p>after</p>`,
      ],
    },
    threeDeep: {
      split: [
        "",
        `<div><section><article class="h">`,
        `${root("threeDeep")}</article></section></div><p>after</p>`,
      ],
    },
    deep70: { split: ["", ...nest(70, "deep70")] },
    deep300: { split: ["", ...nest(300, "deep300")] },
    tables20: { split: ["", ...tables(20, "tables20")] },
    textAfter: { split: ["", `<div class="h">`, `${root("textAfter")}tail</div><p>after</p>`] },
    headInsertions: {
      split: [tick(INS), `<div class="h">`, `${root("headInsertions")}</div><p>after</p>`],
    },
    title: {
      split: [
        tick(`document.title='t'+window.__n`),
        `<div class="h">`,
        `${root("title")}</div><p>after</p>`,
      ],
    },
    rootElsewhere: {
      split: [
        once(
          `document.head.appendChild(document.createElement('div')).attachShadow({mode:'closed'}).innerHTML='<b></b>'`
        ),
        `<div class="h">`,
        `${root("rootElsewhere")}</div><p>after</p>`,
      ],
    },
    lastRemoved: {
      split: [
        tick(`var s=document.querySelector('.h>span');if(s)s.remove()`),
        `<div class="h"><span></span>`,
        `${root("lastRemoved")}</div><p>after</p>`,
      ],
    },
    hostReinserted: {
      split: [
        once(
          `var h=document.querySelector('.h');h.remove();setTimeout(function(){document.body.append(h)},100)`
        ),
        `<div class="h">`,
        `${root("hostReinserted")}</div><p>after</p>`,
      ],
    },
    caption: {
      split: [
        tick(
          `var t=document.querySelector('table');if(t&&!t.caption){var c=t.createCaption();c.innerText='a\\nb'}`
        ),
        `<table><tr><td><div class="h">`,
        `${root("caption")}</div></td></tr></table><p>after</p>`,
      ],
    },
    ignoredOpen: {
      split: [
        `<script>document.open()</script>`,
        `<div class="h">`,
        `${root("ignoredOpen")}</div><p>after</p>`,
      ],
    },
  },
  "documents written in parts": {
    thenClosed: {
      body: `<iframe id="w"></iframe><script>{var d=document.getElementById('w').contentDocument;d.open();d.write('<div>');setTimeout(function(){d.write(${esc(root("thenClosed"))});setTimeout(function(){d.write('</div><p>x</p>');d.close()},300)},300)}</script>`,
    },
    insertionBetween: {
      body: `<iframe id="w"></iframe><script>{var d=document.getElementById('w').contentDocument;d.open();d.write('<div>');setTimeout(function(){d.head.appendChild(d.createElement('i'));setTimeout(function(){d.write(${esc(root("insertionBetween"))});setTimeout(function(){d.write('</div><p>x</p>');d.close()},300)},100)},200)}</script>`,
    },
    ownWrite: { body: parts("f.contentDocument", "ownWrite") },
    parentWrite: {
      body: `<iframe id="w"></iframe><script>{${FRAME}Document.prototype.open.call(d);Document.prototype.write.call(d,'<div>');setTimeout(function(){Document.prototype.write.call(d,${esc(root("parentWrite") + "</div>")})},50);${close("d")}}</script>`,
    },
    throughFrames: { body: parts("frames[0].document", "throughFrames") },
    performanceReplaced: {
      body: `<script>window.performance={}</script>${parts("f.contentDocument", "performanceReplaced")}`,
    },
    performanceReplacedThroughFrames: {
      body: `<script>window.performance={}</script>${parts("frames[0].document", "performanceReplacedThroughFrames")}`,
    },
    writtenBefore: { body: again("writtenBefore") },
    writtenBeforePerformanceReplaced: {
      body: again("writtenBeforePerformanceReplaced", "frames[0].performance={};"),
    },
  },
  "page listeners that stop events": {
    firstScriptError: {
      head: `<script>${STOP("window")}</script>`,
      body: blocked("firstScriptError"),
    },
    firstScriptLoad: {
      head: `<script>${STOP("window")}</script>`,
      body: `<div><script src="/ok.js?ms=400"></script>${root("firstScriptLoad")}</div>`,
    },
    afterOpen: {
      body: `<iframe id="w"></iframe><script>{${FRAME}d.open();${STOP("fw")}d.write(${esc(blocked("afterOpen"))});${close("d")}}</script>`,
    },
    beforeOpen: {
      body: `<iframe id="w"></iframe><script>{${FRAME}${STOP("fw")}d.open();d.write(${esc(blocked("beforeOpen"))});${close("d")}}</script>`,
    },
    afterParentOpen: {
      body: `<iframe id="w"></iframe><script>{${FRAME}Document.prototype.open.call(d);${STOP("fw")}Document.prototype.write.call(d,${esc(blocked("afterParentOpen"))});${close("d")}}</script>`,
    },
    writeOpens: {
      body: `<iframe id="w"></iframe><script>{${FRAME}d.write(${esc(SLOW_HOST)});${STOP("fw")}d.write(${esc(root("writeOpens") + "</div>")})}</script>`,
    },
    writeOpensWhileLoading: {
      split: [
        `<script>setTimeout(function(){document.write(${esc(SLOW_HOST)});${STOP("window")}document.write(${esc(root("writeOpensWhileLoading") + "</div>")})},150)</script>`,
        "<p>w</p>",
        "<p>rest</p>",
      ],
    },
    writeOpensRootless: loadingOpen("writeOpensRootless", "document.documentElement.remove();"),
    writeOpensChildless: loadingOpen("writeOpensChildless", CLEAR),
    writeOpensChildlessEmpty: loadingOpen("writeOpensChildlessEmpty", CLEAR, `document.write('');`),
    writeOpensChildlessObject: loadingOpen(
      "writeOpensChildlessObject",
      CLEAR,
      `document.write({toString:function(){return ''}});`
    ),
    writeOpensChildlessComment: loadingOpen(
      "writeOpensChildlessComment",
      CLEAR,
      `document.write('<!-'+'-shadowrootmode');`,
      `-->${SLOW_HOST}`
    ),
    selfOpened: {
      body: `<script>onload=function(){setTimeout(function(){document.open();${STOP("window")}document.write(${esc(blocked("selfOpened"))});${close("document")}},0)}</script>`,
    },
  },
};

const HEAD = `<!doctype html><html><head><title>v</title>`;
const send = (res: ServerResponse, body: string, type = "text/html", code = 200): void => {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};
const later = (url: URL, run: () => void): void => {
  setTimeout(run, Number(url.searchParams.get("ms") ?? 0));
};
const caseOf = (url: URL): Case | undefined =>
  GROUPS[url.searchParams.get("g") ?? ""]?.[url.searchParams.get("n") ?? ""];

let origin = "";
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://x");
  switch (url.pathname) {
    case "/top": {
      const group = GROUPS[url.searchParams.get("g") ?? ""] ?? {};
      const frames = Object.keys(group)
        .map((n) => {
          const query = `?g=${encodeURIComponent(url.searchParams.get("g") ?? "")}&n=${n}`;
          return `<iframe src="/case${query}"></iframe>`;
        })
        .join("");
      return send(
        res,
        `${HEAD}<script>window.__reads={};addEventListener('message',function(e){if(e.data&&typeof e.data.tag==='string')(window.__reads[e.data.tag]=window.__reads[e.data.tag]||[]).push(e.data.v)})</script></head><body>${frames}</body></html>`
      );
    }
    case "/case": {
      const c = caseOf(url);
      if (!c) return send(res, `${HEAD}</head><body></body></html>`);
      if ("body" in c)
        return send(res, `${HEAD}${c.head ?? ""}</head><body>${c.body}</body></html>`);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      // Past the size browsers sniff, so the parser starts on what arrived.
      res.write(`${HEAD}</head><body><!--${" ".repeat(2048)}-->${c.split[0]}${c.split[1]}`);
      setTimeout(() => {
        res.write(c.split[2]);
        setTimeout(() => res.end(`<p>more</p></body></html>`), 400);
      }, 400);
      return;
    }
    case "/slow.js":
      return later(url, () => send(res, "void 0", "text/javascript"));
    case "/ok.js":
      return later(url, () => send(res, "window.__ok = 1", "text/javascript"));
    case "/gone.js":
      return later(url, () => send(res, "not found", "text/plain", 404));
    case "/slow.css":
      return later(url, () => send(res, "p { color: red }", "text/css"));
    default:
      return send(res, `${HEAD}</head><body></body></html>`);
  }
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

for (const [group, cases] of Object.entries(GROUPS)) {
  test(`frames in shadow roots that finish later read the page's zone: ${group}`, async ({
    context,
  }) => {
    const page = await context.newPage();
    // The settings and the early seeds are in place before the cases load.
    await page.goto(`${origin}/`);
    await expect
      .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe(SPOOF.timezone.identifier);
    await page.goto(`${origin}/top?g=${encodeURIComponent(group)}`, {
      waitUntil: "domcontentloaded",
    });
    const want = Object.fromEntries(
      Object.keys(cases).flatMap((tag) => [
        [tag, [OK]],
        [`${tag}_later`, [OK]],
      ])
    );
    const reads = () =>
      page.evaluate(() => {
        const all = (window as unknown as { __reads: Record<string, string[]> }).__reads;
        return Object.fromEntries(
          Object.entries(all).map(([tag, values]) => [tag, [...new Set(values)].sort()])
        );
      });
    await expect.poll(reads, { timeout: 15_000 }).toEqual(want);
    await page.close();
  });
}
