/**
 * Every way of putting a frame into a page. `frames[n]` reads its window in the
 * next statement, past any getter or MutationObserver, so the insertion itself
 * has to patch it, and exactly once: a second patch shifts local times twice.
 */
import { test, expect, SPOOF } from "./fixtures";

/** Noon on 15 January 2024 in Tokyo, which `new Date(2024, 0, 15, 12)` must mean. */
const TOKYO_NOON = Date.UTC(2024, 0, 15, 3);
const SPOOFED = `0,-540,${SPOOF.timezone.identifier}`;

/** Each runs in the page with `mk()`, a new iframe, and `box()`, a new div in the body. */
const WAYS: Record<string, string> = {
  appendChild: "box().appendChild(mk())",
  append: "box().append(mk())",
  appendFragment: "const f = new DocumentFragment(); f.append(mk()); box().append(f)",
  after: "box().appendChild(document.createElement('span')).after(mk())",
  before: "box().appendChild(document.createElement('span')).before(mk())",
  textAfter: "box().appendChild(document.createTextNode('x')).after(mk())",
  replaceChildren: "box().replaceChildren(mk())",
  replaceWith: "box().appendChild(document.createTextNode('x')).replaceWith(mk())",
  innerHTML: "box().innerHTML = '<iframe></iframe>'",
  outerHTML: "box().outerHTML = '<div><iframe></iframe></div>'",
  setHTMLUnsafe: "box().setHTMLUnsafe('<iframe></iframe>')",
  rangeInsertNode:
    "const r = document.createRange(); r.selectNodeContents(box()); r.insertNode(mk())",
  documentWrite: "document.write('<iframe></iframe>')",
  execCommand:
    "const d = box(); d.contentEditable = 'true'; d.focus(); document.execCommand('insertHTML', false, '<iframe></iframe>')",
  object: "const o = document.createElement('object'); o.data = 'about:blank'; box().append(o)",
  embed: "const e = document.createElement('embed'); e.src = 'about:blank'; box().append(e)",
  insideFrame:
    "const outer = box().appendChild(mk()); const d = outer.contentDocument; d.body.appendChild(d.createElement('span')).after(d.createElement('iframe'))",
};

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

/**
 * A frame in a shadow tree isn't in `frames[n]`, but its `srcdoc` script can
 * post what it reads. `frame` is the markup of that iframe.
 */
const SHADOW_WAYS: Record<string, string> = {
  innerHTML: "box().attachShadow({ mode: 'closed' }).innerHTML = frame",
  setHTMLUnsafe: "box().attachShadow({ mode: 'closed' }).setHTMLUnsafe(frame)",
  appendChild: "box().attachShadow({ mode: 'closed' }).appendChild(element)",
  detached:
    "const host = document.createElement('div'); host.attachShadow({ mode: 'closed' }).appendChild(element); document.body.appendChild(host)",
};

test("a frame in a shadow tree gets the spoofed zone", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const seen = await page.evaluate(`(async () => {
    const box = () => document.body.appendChild(document.createElement("div"));
    const report = "parent.postMessage([new Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}, new Date(${TOKYO_NOON}).getTimezoneOffset(), Intl.DateTimeFormat().resolvedOptions().timeZone].join(), '*')";
    const out = {};
    for (const [name, code] of Object.entries(${JSON.stringify(SHADOW_WAYS)})) {
      document.body.replaceChildren();
      const element = document.createElement("iframe");
      element.srcdoc = "<script>" + report + "</" + "script>";
      const frame = element.outerHTML;
      const answer = new Promise((r) => {
        addEventListener("message", (e) => r(e.data), { once: true });
        setTimeout(() => r("no answer"), 3000);
      });
      try {
        new Function("box", "element", "frame", code)(box, element, frame);
        out[name] = await answer;
      } catch (e) {
        out[name] = "error " + e.message;
      }
    }
    return out;
  })()`);
  expect(seen).toEqual(Object.fromEntries(Object.keys(SHADOW_WAYS).map((name) => [name, SPOOFED])));
});

test("every insertion path gives a frame the spoofed zone", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const seen = await page.evaluate(`(async () => {
    const mk = () => document.createElement("iframe");
    const box = () => document.body.appendChild(document.createElement("div"));
    const read = (w) => w.eval("[new Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}, new Date(${TOKYO_NOON}).getTimezoneOffset(), Intl.DateTimeFormat().resolvedOptions().timeZone].join()");
    const out = {};
    for (const [name, code] of Object.entries(${JSON.stringify(WAYS)})) {
      document.body.replaceChildren();
      try {
        new Function("mk", "box", code)(mk, box);
        let w = window.frames[0];
        if (name === "insideFrame") w = w.frames[0];
        // object and embed make their window a moment after they're inserted.
        for (let i = 0; !w && i < 50; i++) {
          await new Promise((r) => setTimeout(r, 20));
          w = window.frames[0];
        }
        out[name] = w ? read(w) : "no frame";
      } catch (e) {
        out[name] = "error " + e.message;
      }
    }
    return out;
  })()`);
  expect(seen).toEqual(Object.fromEntries(Object.keys(WAYS).map((name) => [name, SPOOFED])));
});
