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

/** `read(w)`: the realm's zone and the minutes between local noon there and Tokyo noon. */
const READ_FN = `(w) => { try { return w.Intl.DateTimeFormat().resolvedOptions().timeZone + " " + (new w.Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}) / 60000; } catch (e) { return "error " + e.name; } }`;
const OK = `${SPOOF.timezone.identifier} 0`;

async function spoofed(
  context: import("@playwright/test").BrowserContext,
  origin: string
): Promise<import("@playwright/test").Page> {
  const page = await context.newPage();
  await page.goto(`${origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  return page;
}

test("page code that runs inside the insertion reads the new frame spoofed", async ({
  context,
  server,
}) => {
  const page = await spoofed(context, server.origin);
  const seen = await page.evaluate(`(() => {
    const read = ${READ_FN};
    const out = {};
    let ce = null;
    customElements.define("gs-n1-el", class extends HTMLElement {
      connectedCallback() { ce = read(frames[frames.length - 1]); }
    });
    const frag = document.createDocumentFragment();
    frag.appendChild(document.createElement("iframe"));
    frag.appendChild(document.createElement("gs-n1-el"));
    document.body.append(frag);
    out.customElement = ce;
    const frag2 = document.createDocumentFragment();
    frag2.appendChild(document.createElement("iframe"));
    const script = document.createElement("script");
    script.textContent = "window.__fragRead = (" + ${JSON.stringify(READ_FN)} + ")(frames[frames.length - 1])";
    frag2.appendChild(script);
    document.body.append(frag2);
    out.fragmentScript = window.__fragRead;
    let load = "no load";
    const f = document.createElement("iframe");
    const index = frames.length;
    f.addEventListener("load", () => { if (load === "no load") load = read(frames[index]); });
    document.body.appendChild(f);
    out.loadEvent = load;
    const host = document.createElement("iframe");
    document.body.appendChild(host);
    const d = frames[frames.length - 1].document;
    d.open();
    d.write("<!doctype html><body><iframe></iframe><script>parent.__writeRead = (" + ${JSON.stringify(READ_FN)} + ")(frames[0])</scr" + "ipt></body>");
    d.close();
    out.documentWrite = window.__writeRead;
    return out;
  })()`);
  expect(seen).toEqual({ customElement: OK, fragmentScript: OK, loadEvent: OK, documentWrite: OK });
});

test("a frame inserted with its src, read by page code inside the insertion", async ({
  context,
  server,
}) => {
  test.info().annotations.push({
    type: "known limitation",
    description:
      "A frame inserted with a URL set has an initial document the browser runs no extension script in; page code that runs inside the insertion can read it before the insertion returns. docs/API.md Known Limitations #4.",
  });
  test.fail();
  const page = await spoofed(context, server.origin);
  const seen = await page.evaluate(`(() => {
    const read = ${READ_FN};
    let ce = null;
    customElements.define("gs-n1-src", class extends HTMLElement {
      connectedCallback() { ce = read(frames[frames.length - 1]); }
    });
    const frag = document.createDocumentFragment();
    const f = document.createElement("iframe");
    f.src = "/blank";
    frag.appendChild(f);
    frag.appendChild(document.createElement("gs-n1-src"));
    document.body.append(frag);
    return ce;
  })()`);
  expect(seen).toBe(OK);
});

test("srcdoc frames placed in shadow trees by every route report the spoofed zone", async ({
  context,
  server,
}) => {
  const page = await spoofed(context, server.origin);
  const seen = await page.evaluate(`(async () => {
    const got = {};
    addEventListener("message", (e) => { if (e.data && e.data.tag) got[e.data.tag] = e.data.read; });
    const frame = (tag) => '<iframe srcdoc="<script>parent.postMessage({ tag: &quot;' + tag +
      '&quot;, read: Intl.DateTimeFormat().resolvedOptions().timeZone + &quot; &quot; + (new Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}) / 60000 }, &quot;*&quot;)</script>"></iframe>';
    const h1 = document.body.appendChild(document.createElement("div"));
    const r1 = h1.attachShadow({ mode: "closed" }); r1.innerHTML = "<span></span>";
    r1.firstChild.insertAdjacentHTML("afterend", frame("insertAdjacentHTML"));
    const h2 = document.body.appendChild(document.createElement("div"));
    const r2 = h2.attachShadow({ mode: "closed" }); r2.innerHTML = "<span></span>";
    r2.firstChild.outerHTML = frame("outerHTML");
    const d = document.body.appendChild(document.createElement("div"));
    d.setHTMLUnsafe('<div><template shadowrootmode="closed">' + frame("setHTMLUnsafe") + '</template></div>');
    const doc = Document.parseHTMLUnsafe('<div id=h><template shadowrootmode="closed">' + frame("parseHTMLUnsafe") + '</template></div>');
    document.body.append(doc.getElementById("h"));
    const decoys = document.createElement("div");
    const target = document.createElement("div");
    target.attachShadow({ mode: "closed" }).innerHTML = frame("detachedBehindDecoys");
    for (let i = 0; i < 70; i++) {
      const decoy = document.createElement("div");
      decoy.attachShadow({ mode: "closed" }).innerHTML = "<iframe></iframe>";
      decoys.append(decoy);
    }
    document.body.append(target);
    for (let i = 0; i < 60 && Object.keys(got).length < 5; i++) await new Promise((r) => setTimeout(r, 50));
    return got;
  })()`);
  expect(seen).toEqual({
    insertAdjacentHTML: OK,
    outerHTML: OK,
    setHTMLUnsafe: OK,
    parseHTMLUnsafe: OK,
    detachedBehindDecoys: OK,
  });
});

test("javascript: frames placed in shadow trees read the spoofed zone", async ({
  context,
  server,
}) => {
  const page = await spoofed(context, server.origin);
  const seen = await page.evaluate(`(async () => {
    const got = {};
    addEventListener("message", (e) => { if (e.data && e.data.tag) got[e.data.tag] = e.data.read; });
    // The URL's document reports from its own script; a frame in a shadow
    // tree isn't in frames[n].
    const js = (tag) => '<iframe src="javascript:\\'<script>top.postMessage({ tag: &quot;' + tag +
      '&quot;, read: Intl.DateTimeFormat().resolvedOptions().timeZone + &quot; &quot; + (new Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}) / 60000 }, &quot;*&quot;)</scr\\' + \\'ipt>\\'"></iframe>';
    const h1 = document.body.appendChild(document.createElement("div"));
    const r1 = h1.attachShadow({ mode: "closed" }); r1.innerHTML = "<span></span>";
    r1.firstChild.insertAdjacentHTML("afterend", js("insertAdjacentHTML"));
    const h2 = document.body.appendChild(document.createElement("div"));
    const r2 = h2.attachShadow({ mode: "closed" }); r2.innerHTML = "<span></span>";
    r2.firstChild.outerHTML = js("outerHTML");
    const d = document.body.appendChild(document.createElement("div"));
    d.setHTMLUnsafe('<div><template shadowrootmode="open">' + js("setHTMLUnsafeOpen") + '</template></div>');
    const doc = Document.parseHTMLUnsafe('<div id=h><template shadowrootmode="open">' + js("parseHTMLUnsafeOpen") + '</template></div>');
    document.body.append(doc.getElementById("h"));
    for (let i = 0; i < 60 && Object.keys(got).length < 4; i++) await new Promise((r) => setTimeout(r, 50));
    return got;
  })()`);
  expect(seen).toEqual({
    insertAdjacentHTML: OK,
    outerHTML: OK,
    setHTMLUnsafeOpen: OK,
    parseHTMLUnsafeOpen: OK,
  });
});

test("javascript: frames in shadow trees read the spoofed zone after their host is put back", async ({
  context,
  server,
}) => {
  // A frame whose host leaves the document loses its window; putting the host
  // back gives it a new one, and the URL runs again there. Each case reports
  // twice, once per window, from the URL's own script.
  const page = await spoofed(context, server.origin);
  const seen = await page.evaluate(`(async () => {
    const got = {};
    addEventListener("message", (e) => {
      if (e.data && e.data.tag) (got[e.data.tag] = got[e.data.tag] || []).push(e.data.read);
    });
    const url = (tag) => "javascript:void(top.postMessage({ tag: '" + tag + "', read: Intl.DateTimeFormat().resolvedOptions().timeZone + ' ' + (new Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}) / 60000 }, '*'))";
    const frame = (tag) => {
      const f = document.createElement("iframe");
      f.src = url(tag);
      return f;
    };
    const wait = async (tag, n) => {
      for (let i = 0; i < 60 && (got[tag] || []).length < n; i++) await new Promise((r) => setTimeout(r, 50));
    };
    const cases = {
      closed: (h) => h.attachShadow({ mode: "closed" }).appendChild(frame("closed")),
      open: (h) => h.attachShadow({ mode: "open" }).appendChild(frame("open")),
      // The host of the frame's tree is itself in a shadow tree, whose host moves.
      nested: (h) => {
        const inner = h.attachShadow({ mode: "closed" }).appendChild(document.createElement("div"));
        inner.attachShadow({ mode: "closed" }).appendChild(frame("nested"));
      },
      // The host's parent leaves and comes back, with the host inside it.
      viaParent: (h) => h.attachShadow({ mode: "open" }).appendChild(frame("viaParent")),
      // A shadow root the HTML declares, inside the host.
      declared: (h) => h.setHTMLUnsafe('<div><template shadowrootmode="open"><iframe src="' + url("declared") + '"></iframe></template></div>'),
    };
    for (const [tag, build] of Object.entries(cases)) {
      const parent = document.body.appendChild(document.createElement("div"));
      const host = parent.appendChild(document.createElement("div"));
      build(host);
      await wait(tag, 1);
      if (tag === "viaParent") {
        parent.remove();
        await new Promise((r) => setTimeout(r, 50));
        document.body.insertBefore(parent, document.body.firstChild);
      } else {
        host.remove();
        await new Promise((r) => setTimeout(r, 50));
        document.body.append(host);
      }
      await wait(tag, 2);
    }
    return got;
  })()`);
  expect(seen).toEqual({
    closed: [OK, OK],
    open: [OK, OK],
    nested: [OK, OK],
    viaParent: [OK, OK],
    declared: [OK, OK],
  });
});

test("javascript: frames in copied open shadow trees read the spoofed zone", async ({
  context,
  server,
}) => {
  // A clonable shadow root is copied with its host, frames included, and no
  // insertion sees into the copy. Each case puts the copy in the page; the
  // frame reports from the URL's own script.
  const page = await spoofed(context, server.origin);
  const seen = await page.evaluate(`(async () => {
    const got = {};
    addEventListener("message", (e) => {
      if (e.data && e.data.tag) (got[e.data.tag] = got[e.data.tag] || []).push(e.data.read);
    });
    const url = (tag) => "javascript:void(top.postMessage({ tag: '" + tag + "', read: Intl.DateTimeFormat().resolvedOptions().timeZone + ' ' + (new Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}) / 60000 }, '*'))";
    const host = (tag) => {
      const h = document.createElement("div");
      const f = document.createElement("iframe");
      f.src = url(tag);
      h.attachShadow({ mode: "open", clonable: true }).appendChild(f);
      return h;
    };
    const wait = async (tag) => {
      for (let i = 0; i < 40 && !got[tag]; i++) await new Promise((r) => setTimeout(r, 50));
    };
    const cases = {
      // First, so no root made with attachShadow has been seen yet: one the HTML declares.
      declared: () => {
        const d = document.createElement("div");
        d.setHTMLUnsafe('<div><template shadowrootmode="open" shadowrootclonable><iframe src="' + url("declared") + '"></iframe></template></div>');
        return d.firstChild.cloneNode(true);
      },
      cloneNode: () => host("cloneNode").cloneNode(true),
      shallow: () => host("shallow").cloneNode(false),
      importNode: () => document.importNode(host("importNode"), true),
      // The host is inside what's copied.
      inside: () => {
        const d = document.createElement("div");
        d.append(host("inside"));
        return d.cloneNode(true);
      },
      // The host is in another host's clonable shadow root.
      nested: () => {
        const outer = document.createElement("div");
        outer.attachShadow({ mode: "open", clonable: true }).append(host("nested"));
        return outer.cloneNode(true);
      },
      template: () => {
        const t = document.createElement("template");
        t.content.append(host("template"));
        return document.importNode(t.content, true);
      },
      cloneContents: () => {
        const d = document.createElement("div");
        d.append(host("cloneContents"));
        const r = document.createRange();
        r.selectNodeContents(d);
        return r.cloneContents();
      },
    };
    for (const [tag, copy] of Object.entries(cases)) {
      document.body.append(copy());
      await wait(tag);
    }
    return got;
  })()`);
  expect(seen).toEqual({
    declared: [OK],
    cloneNode: [OK],
    shallow: [OK],
    importNode: [OK],
    inside: [OK],
    nested: [OK],
    template: [OK],
    cloneContents: [OK],
  });
});

for (const early of [true, false]) {
  test(`a frame the page changes inside its insertion stays single (early protection ${early ? "on" : "off"})`, async ({
    context,
    extension,
    server,
  }) => {
    if (!early) {
      const popup = await extension.openPopup();
      await popup.evaluate(() =>
        browser.runtime.sendMessage({ type: "SET_EARLY_PROTECTION", payload: { enabled: false } })
      );
      await popup.close();
    }
    const page = await spoofed(context, server.origin);
    const changes = {
      throwDTF: "W.Intl.DateTimeFormat = function DateTimeFormat() { throw new W.TypeError('p'); }",
      throwTZO:
        "W.Date.prototype.getTimezoneOffset = function getTimezoneOffset() { throw new W.TypeError('p'); }",
      proxyLM:
        "var P = W.Document.prototype, d = W.Object.getOwnPropertyDescriptor(P, 'lastModified'); W.Object.defineProperty(P, 'lastModified', { get: new W.Proxy(d.get, {}), set: undefined, configurable: true, enumerable: true })",
    };
    const seen = await page.evaluate(`(async () => {
      const fields = (s) => { const m = /(\\d+)\\/(\\d+)\\/(\\d+) (\\d+):(\\d+)/.exec(s || ""); return m ? m.slice(1).join() : String(s); };
      const read = (w) => {
        const t = (f) => { try { return f(); } catch (e) { return "x" + e.name; } };
        return [
          t(() => (new w.Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}) / 60000),
          t(() => (new w.Date("2024-01-15T12:00:00").getTime() - ${TOKYO_NOON}) / 60000),
          t(() => (w.Date.parse("2024-01-15T12:00:00") - ${TOKYO_NOON}) / 60000),
          t(() => fields(w.document.lastModified) === fields(document.lastModified)),
        ].join();
      };
      const out = {};
      for (const [k, src] of Object.entries(${JSON.stringify(changes)})) {
        const frag = document.createDocumentFragment();
        const f = document.createElement("iframe");
        const s = document.createElement("script");
        s.textContent = "(function(){ var W = frames[frames.length - 1]; " + src + "; })()";
        frag.append(f, s);
        document.body.append(frag);
        out[k] = read(f.contentWindow);
        await new Promise((r) => setTimeout(r, 1500));
        out[k + " later"] = read(f.contentWindow);
      }
      return out;
    })()`);
    const single = "0,0,0,true";
    expect(seen).toEqual(
      Object.fromEntries(
        ["throwDTF", "throwTZO", "proxyLM"].flatMap((k) => [
          [k, single],
          [`${k} later`, single],
        ])
      )
    );
  });
}

test("frames waiting in detached shadow trees don't slow other insertions", async ({
  context,
  server,
}) => {
  // 20,000 ordinary insertions, timed with no frames waiting and with 64
  // frames in the closed shadow roots of hosts not yet in the page, held by
  // the page. Best of seven rounds each; within twice the time with none.
  // Compared within the extension rather than with a browser without it:
  // the insertion wrappers' own cost is the same either way.
  const run = (held: number) => `(() => {
    window.__held = window.__held || [];
    while (window.__held.length < ${held}) {
      const host = document.createElement("div");
      host.attachShadow({ mode: "closed" }).appendChild(document.createElement("iframe"));
      window.__held.push(host);
    }
    const box = document.body.appendChild(document.createElement("div"));
    const t0 = performance.now();
    for (let i = 0; i < 20000; i++) box.appendChild(document.createElement("span"));
    const ms = performance.now() - t0;
    box.remove();
    return ms;
  })()`;
  // Two pages, rounds alternating between them, so load on the machine falls
  // on both alike.
  const pages = [await spoofed(context, server.origin), await spoofed(context, server.origin)];
  const best = [Infinity, Infinity];
  for (let i = 0; i < 7; i++) {
    for (const [k, held] of [0, 64].entries()) {
      best[k] = Math.min(best[k], await pages[k].evaluate<number>(run(held)));
    }
  }
  const [none, waiting] = best;
  test.info().annotations.push({
    type: "timing",
    description: `${none.toFixed(1)} ms with no frames waiting, ${waiting.toFixed(1)} ms with 64`,
  });
  expect(waiting).toBeLessThan(2 * none);
});

test("frames in the page's shadow trees cost insertions little", async ({ context, server }) => {
  // Each frame in a shadow tree is looked at once per microtask with an
  // insertion, a few native reads when nothing changed. 2,000 ordinary
  // insertions, each in a microtask of its own, timed with no frames and with
  // 64 in closed shadow roots in the page; best of seven rounds, alternating.
  // The difference stays under half a microsecond per frame and check:
  // measured 0.07 on an M4 and 0.2 on CI. A patch attempt per frame and check
  // measured 0.14 on the M4, so the bound catches work of a larger order, such
  // as scanning each frame's document, not every extra read.
  const run = (held: number) => `(async () => {
    window.__held = window.__held || [];
    while (window.__held.length < ${held}) {
      const host = document.body.appendChild(document.createElement("div"));
      host.attachShadow({ mode: "closed" }).appendChild(document.createElement("iframe"));
      window.__held.push(host);
    }
    await new Promise((r) => setTimeout(r, 0));
    const box = document.body.appendChild(document.createElement("div"));
    const t0 = performance.now();
    for (let i = 0; i < 2000; i++) {
      box.appendChild(document.createElement("span"));
      await null;
    }
    const ms = performance.now() - t0;
    box.remove();
    return ms;
  })()`;
  const pages = [await spoofed(context, server.origin), await spoofed(context, server.origin)];
  const best = [Infinity, Infinity];
  for (let i = 0; i < 7; i++) {
    for (const [k, held] of [0, 64].entries()) {
      best[k] = Math.min(best[k], await pages[k].evaluate<number>(run(held)));
    }
  }
  const [none, kept] = best;
  const perFrameUs = ((kept - none) * 1000) / (2000 * 64);
  test.info().annotations.push({
    type: "timing",
    description: `${none.toFixed(1)} ms with no frames, ${kept.toFixed(1)} ms with 64 (${perFrameUs.toFixed(3)} µs per frame and check)`,
  });
  expect(perFrameUs).toBeLessThan(0.5);
});

test("copying nodes costs about what it costs without the extension", async ({
  context,
  server,
}) => {
  // 2,000 deep copies of a 60-element subtree, with cloneNode and importNode,
  // in a page that has made no shadow root a copy would carry, timed against
  // the same copies in a cross-origin frame of that page, where GeoSpoof
  // installs no insertion wrappers (docs/API.md Known Limitations #4): the same
  // browser, flags and load, so only the wrappers differ. 21 pairs of rounds,
  // page and frame back to back, alternating which goes first; the median of
  // the pairs' ratios stays within 1.5 times. Walking every copy's elements
  // made them 1.7x (M4, 2026-12-31) and 1.8-1.9x before; the page measured
  // 1.0x against both this frame and a browser without the extension. Timing
  // against a separate browser read 1.5-1.6x on CI.
  //
  // Each side's best round, compared, failed twice on CI (2027-01-02) with no
  // cost in the code: CI's rounds vary up to 3x, and the frame had one round
  // 20-30% faster than any other while the page didn't (26.3 ms against 16.4,
  // 30.4 against 19.0). Those runs' traces give 1.13 and 1.26 as the median
  // pair ratio. Over 34 CI runs best against best read 0.64-1.60 (median 1.10),
  // the frame the slower side in 12. With every copy walked the median pair
  // ratio read 1.70-1.90 in 10 of 10 runs (M4).
  const run = `(() => {
    const src = document.createElement("div");
    src.innerHTML = "<ul>" + "<li><a href='#'>x</a><span>y</span></li>".repeat(20) + "</ul>";
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      src.cloneNode(true);
      document.importNode(src, true);
    }
    return performance.now() - t0;
  })()`;
  const page = await context.newPage();
  await page.goto(`${server.origin}/with-cross-origin-frame`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const frame = page.frames().find((f) => f.url().startsWith(server.crossOrigin));
  if (!frame) throw new Error("no cross-origin frame");
  const where = [page.mainFrame(), frame];
  const ratios: number[] = [];
  for (let i = 0; i < 21; i++) {
    const ms = [0, 0];
    for (const k of i % 2 ? [1, 0] : [0, 1]) ms[k] = await where[k].evaluate<number>(run);
    ratios.push(ms[0] / ms[1]);
  }
  ratios.sort((a, b) => a - b);
  const median = ratios[10];
  test.info().annotations.push({
    type: "timing",
    description: `${median.toFixed(2)}x the cross-origin frame, median of 21 pairs (${ratios[0].toFixed(2)}-${ratios[20].toFixed(2)})`,
  });
  expect(median).toBeLessThan(1.5);
});
test("a javascript: frame in a detached closed shadow tree, attached after 70 others", async ({
  context,
  server,
}) => {
  const page = await spoofed(context, server.origin);
  const seen = await page.evaluate(`(async () => {
    let got = "no report";
    addEventListener("message", (e) => { if (e.data && e.data.tag === "late") got = e.data.read; });
    const host = document.createElement("div");
    host.attachShadow({ mode: "closed" }).innerHTML = '<iframe src="javascript:\\'<script>top.postMessage({ tag: &quot;late&quot;, read: Intl.DateTimeFormat().resolvedOptions().timeZone + &quot; &quot; + (new Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}) / 60000 }, &quot;*&quot;)</scr\\' + \\'ipt>\\'"></iframe>';
    // Other frames that wait the same way, still held by the page.
    window.__decoys = [];
    for (let i = 0; i < 70; i++) {
      const h = document.createElement("div");
      h.attachShadow({ mode: "closed" }).appendChild(document.createElement("iframe"));
      window.__decoys.push(h);
    }
    document.body.appendChild(host);
    for (let i = 0; i < 60 && got === "no report"; i++) await new Promise((r) => setTimeout(r, 50));
    return got;
  })()`);
  expect(seen).toBe(OK);
});
test("many document.write calls cost about what they cost without the extension", async ({
  context,
  server,
}) => {
  // 20,000 writes, once by a page while it parses and once into a frame's
  // document from its parent, each with ten frames already in the document,
  // timed against the same writes in a cross-origin frame of the same page,
  // where GeoSpoof installs neither its insertion wrappers nor its shadow-root
  // watch (docs/API.md Known Limitations #4): the same browser, flags and
  // load. The page that parses is a frame on each side. Best of nine rounds,
  // alternating which goes first, within five times. On an M4: 2.4x while
  // parsing and 1.4x into a frame without the shadow-root watch, 2.9-3.1x and
  // 2.0-2.3x with it. Before #386 it was over 100x, which takes this test
  // about a minute to fail.
  test.setTimeout(150_000);
  const parse = (i: number) => `new Promise((resolve) => {
    const f = document.createElement("iframe");
    f.onload = () => {
      const ms = f.contentWindow.__ms;
      f.remove();
      resolve(ms);
    };
    f.src = "/document-write?${i}";
    document.body.appendChild(f);
  })`;
  const intoFrame = `(() => {
    const f = document.body.appendChild(document.createElement("iframe"));
    const d = f.contentDocument;
    d.open();
    d.write("${"<iframe></iframe>".repeat(10)}<table>");
    const t0 = performance.now();
    for (let i = 0; i < 20000; i++) d.write("<tr><td>" + i + "</td><td><span>x</span></td></tr>");
    const ms = performance.now() - t0;
    d.close();
    f.remove();
    return ms;
  })()`;
  const page = await context.newPage();
  await page.goto(`${server.origin}/with-cross-origin-frame`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const frame = page.frames().find((f) => f.url().startsWith(server.crossOrigin));
  if (!frame) throw new Error("no cross-origin frame");
  const where = [page.mainFrame(), frame];
  const best = { parse: [Infinity, Infinity], frame: [Infinity, Infinity] };
  for (let i = 0; i < 9; i++) {
    for (const k of i % 2 ? [1, 0] : [0, 1]) {
      best.parse[k] = Math.min(best.parse[k], await where[k].evaluate<number>(parse(i)));
      best.frame[k] = Math.min(best.frame[k], await where[k].evaluate<number>(intoFrame));
    }
  }
  test.info().annotations.push({
    type: "timing",
    description:
      `while parsing ${best.parse[0].toFixed(1)} ms (${best.parse[1].toFixed(1)} cross-origin), ` +
      `into a frame ${best.frame[0].toFixed(1)} ms (${best.frame[1].toFixed(1)} cross-origin)`,
  });
  expect(best.parse[0]).toBeLessThan(5 * best.parse[1]);
  expect(best.frame[0]).toBeLessThan(5 * best.frame[1]);
});
test("frames that document.write and execCommand make read the spoofed zone", async ({
  context,
  server,
}) => {
  const page = await spoofed(context, server.origin);
  // Each returns the new frame's window, read by its name: a named window is
  // a property of its parent no getter of GeoSpoof's sees. `d` is a fresh
  // frame's document holding one frame, `edit` a focused editable div.
  const z = `<iframe name="z"></iframe>`;
  const ways: Record<string, string> = {
    writeln: `d.open(); d.writeln('${z}'); d.close(); return d.defaultView.z;`,
    afterRows: `d.open(); for (let i = 0; i < 100; i++) d.write('<p>' + i + '</p>'); d.write('${z}'); d.close(); return d.defaultView.z;`,
    // The write opens the closed document: its one frame is replaced by another.
    replacing: `d.write('${z}'); d.close(); return d.defaultView.z;`,
    execCommandObject: `document.execCommand(new String('insertHTML'), false, '${z}'); return frames.z;`,
    // A selected frame, with another after it, is replaced by a new one: the
    // number of frames stays the same.
    execCommandReplacing: `edit.appendChild(document.createElement('iframe')); edit.after(document.createElement('iframe')); const r = document.createRange(); r.selectNode(edit.firstChild); getSelection().removeAllRanges(); getSelection().addRange(r); document.execCommand('insertHTML', false, '${z}'); return frames.z;`,
  };
  // The zone, and whether the parent patched the frame: unpatched, the
  // frame's own overrides print their source through the parent's toString.
  const seen = await page.evaluate(`(async () => {
    const zone = ${READ_FN};
    const toString = Function.prototype.toString;
    const read = (w) => zone(w) + ([w.Date, w.Intl.DateTimeFormat].every((f) => toString.call(f).includes("[native code]")) ? "" : " source");
    const out = {};
    for (const [name, code] of Object.entries(${JSON.stringify(ways)})) {
      document.body.replaceChildren();
      const holder = document.body.appendChild(document.createElement("iframe"));
      const d = holder.contentDocument;
      d.body.appendChild(d.createElement("iframe"));
      const edit = document.body.appendChild(document.createElement("div"));
      edit.contentEditable = "true";
      edit.focus();
      try {
        const w = new Function("d", "edit", code)(d, edit);
        out[name] = w ? read(w) : "no frame";
      } catch (e) {
        out[name] = "error " + e.message;
      }
    }
    return out;
  })()`);
  expect(seen).toEqual(Object.fromEntries(Object.keys(ways).map((name) => [name, OK])));
});
