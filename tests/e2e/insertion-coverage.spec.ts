/**
 * Every DOM method or setter that can put a node into a document is wrapped
 * in `insertion-wrappers.ts`, which scans what it inserted for frames before
 * it returns. The browser's own list is enumerated and each name must be
 * classified here: one the browser adds fails this test until someone decides
 * which list it belongs to.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect } from "./fixtures";

/** Insert synchronously, so the wrapper must scan: each must be named in insertion-wrappers.ts. */
const INSERTING = [
  "Node.appendChild",
  "Node.insertBefore",
  "Node.replaceChild",
  ...["Element", "Document", "DocumentFragment"].flatMap((p) =>
    ["append", "prepend", "replaceChildren", "moveBefore"].map((m) => `${p}.${m}`)
  ),
  ...["Element", "CharacterData", "DocumentType"].flatMap((p) =>
    ["after", "before", "replaceWith"].map((m) => `${p}.${m}`)
  ),
  "Range.insertNode",
  "Range.surroundContents",
  "Element.insertAdjacentElement",
  "Element.insertAdjacentHTML",
  "Element.innerHTML",
  "Element.outerHTML",
  "ShadowRoot.innerHTML",
  ...["Element", "ShadowRoot"].flatMap((p) =>
    [
      "setHTML",
      "setHTMLUnsafe",
      "appendHTML",
      "appendHTMLUnsafe",
      "prependHTML",
      "prependHTMLUnsafe",
    ].map((m) => `${p}.${m}`)
  ),
  ...["Element", "CharacterData"].flatMap((p) =>
    [
      "afterHTML",
      "afterHTMLUnsafe",
      "beforeHTML",
      "beforeHTMLUnsafe",
      "replaceWithHTML",
      "replaceWithHTMLUnsafe",
    ].map((m) => `${p}.${m}`)
  ),
  "Document.write",
  "Document.writeln",
  "Document.execCommand",
  "Document.body",
  "Document static.parseHTMLUnsafe",
  "Document static.parseHTML",
];

/**
 * Copy shadow roots the browser marks clonable, frames included, which no
 * insertion sees into later: wrapped to scan the copy's shadow roots.
 */
const COPYING = ["Node.cloneNode", "Document.importNode", "Range.cloneContents"];
/**
 * Insert only later, from a stream's writes after the call has returned: the
 * MutationObserver fallback and the frames' own scripts cover them.
 */
const LATER = /^(Element|ShadowRoot|CharacterData)\.stream[A-Za-z]*HTML(Unsafe)?$/;

/** Can't put a node into a document: they read, create detached nodes, remove, or set text. */
const NOT_INSERTING = new Set(
  (
    "Node.nodeValue Node.textContent Node.compareDocumentPosition Node.contains " +
    "Node.getRootNode Node.hasChildNodes Node.isDefaultNamespace Node.isEqualNode Node.isSameNode " +
    "Node.lookupNamespaceURI Node.lookupPrefix Node.normalize Node.removeChild " +
    "Element.id Element.className Element.classList Element.slot Element.part Element.scrollTop " +
    "Element.scrollLeft Element.elementTiming Element.role Element.animate Element.attachShadow " +
    "Element.checkVisibility Element.closest Element.computedStyleMap Element.getAnimations " +
    "Element.getAttribute Element.getAttributeNS Element.getAttributeNames Element.getAttributeNode " +
    "Element.getAttributeNodeNS Element.getBoundingClientRect Element.getClientRects " +
    "Element.getBoxQuads Element.convertQuadFromNode Element.convertRectFromNode " +
    "Element.convertPointFromNode Document.getBoxQuads Document.convertQuadFromNode " +
    "Document.convertRectFromNode Document.convertPointFromNode " +
    "Element.getElementsByClassName Element.getElementsByTagName Element.getElementsByTagNameNS " +
    "Element.getHTML Element.hasAttribute Element.hasAttributeNS Element.hasAttributes " +
    "Element.hasPointerCapture Element.insertAdjacentText Element.matches Element.querySelector " +
    "Element.querySelectorAll Element.releasePointerCapture Element.remove Element.removeAttribute " +
    "Element.removeAttributeNS Element.removeAttributeNode Element.requestFullscreen " +
    "Element.requestPointerLock Element.scroll Element.scrollBy Element.scrollIntoView " +
    "Element.scrollIntoViewIfNeeded Element.scrollTo Element.setAttribute Element.setAttributeNS " +
    "Element.setAttributeNode Element.setAttributeNodeNS Element.setPointerCapture " +
    "Element.startViewTransition Element.toggleAttribute Element.webkitMatchesSelector " +
    "Element.webkitRequestFullScreen Element.webkitRequestFullscreen Element.pseudo " +
    "CharacterData.data CharacterData.appendData CharacterData.deleteData CharacterData.insertData " +
    "CharacterData.remove CharacterData.replaceData CharacterData.substringData DocumentType.remove " +
    "Document.xmlVersion Document.xmlStandalone Document.domain Document.cookie Document.title " +
    "Document.dir Document.designMode Document.fgColor Document.linkColor Document.vlinkColor " +
    "Document.alinkColor Document.bgColor Document.fullscreenEnabled Document.fullscreen " +
    "Document.fullscreenElement Document.adoptedStyleSheets Document.adoptNode Document.captureEvents " +
    "Document.caretPositionFromPoint Document.caretRangeFromPoint Document.clear Document.close " +
    "Document.createAttribute Document.createAttributeNS Document.createCDATASection " +
    "Document.createComment Document.createDocumentFragment Document.createElement " +
    "Document.createElementNS Document.createEvent Document.createExpression Document.createNSResolver " +
    "Document.createNodeIterator Document.createProcessingInstruction Document.createRange " +
    "Document.createTextNode Document.createTreeWalker Document.elementFromPoint " +
    "Document.elementsFromPoint Document.evaluate Document.exitFullscreen " +
    "Document.exitPictureInPicture Document.exitPointerLock Document.getAnimations " +
    "Document.getElementById Document.getElementsByClassName Document.getElementsByName " +
    "Document.getElementsByTagName Document.getElementsByTagNameNS Document.getSelection " +
    "Document.hasFocus Document.hasStorageAccess Document.hasUnpartitionedCookieAccess " +
    "Document.queryCommandEnabled Document.queryCommandIndeterm " +
    "Document.queryCommandState Document.queryCommandSupported Document.queryCommandValue " +
    "Document.querySelector Document.querySelectorAll Document.releaseEvents " +
    "Document.requestStorageAccess Document.startViewTransition Document.webkitCancelFullScreen " +
    "Document.webkitExitFullscreen Document.open Document.hasPrivateToken Document.hasRedemptionRecord " +
    "DocumentFragment.getElementById DocumentFragment.querySelector DocumentFragment.querySelectorAll " +
    "ShadowRoot.fullscreenElement ShadowRoot.adoptedStyleSheets ShadowRoot.elementFromPoint " +
    "ShadowRoot.elementsFromPoint ShadowRoot.getAnimations ShadowRoot.getHTML ShadowRoot.getSelection " +
    "ShadowRoot.referenceTarget " +
    "Range.cloneRange Range.collapse Range.compareBoundaryPoints Range.comparePoint " +
    "Range.createContextualFragment Range.deleteContents Range.detach Range.expand Range.extractContents " +
    "Range.getBoundingClientRect Range.getClientRects Range.intersectsNode Range.isPointInRange " +
    "Range.selectNode Range.selectNodeContents Range.setEnd Range.setEndAfter Range.setEndBefore " +
    "Range.setStart Range.setStartAfter Range.setStartBefore Range.toString " +
    "HTMLElement.title HTMLElement.lang HTMLElement.translate HTMLElement.dir HTMLElement.hidden " +
    "HTMLElement.inert HTMLElement.accessKey HTMLElement.draggable HTMLElement.spellcheck " +
    "HTMLElement.autocapitalize HTMLElement.editContext HTMLElement.contentEditable " +
    "HTMLElement.enterKeyHint HTMLElement.inputMode HTMLElement.virtualKeyboardPolicy " +
    "HTMLElement.popover HTMLElement.innerText HTMLElement.outerText HTMLElement.writingSuggestions " +
    "HTMLElement.nonce HTMLElement.autofocus HTMLElement.tabIndex HTMLElement.style " +
    "HTMLElement.attachInternals HTMLElement.blur HTMLElement.click HTMLElement.focus " +
    "HTMLElement.hidePopover HTMLElement.showPopover HTMLElement.togglePopover HTMLElement.autocorrect " +
    "HTMLElement.focusGroup HTMLElement.focusGroupStart"
  ).split(" ")
);

const WRAPPERS = readFileSync(
  path.resolve(import.meta.dirname, "../../src/content/injected/insertion-wrappers.ts"),
  "utf8"
);

test("every insertion method the browser has is wrapped or classified", async ({
  context,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  const names = await page.evaluate(() => {
    const out: string[] = [];
    const w = window as unknown as Record<string, { prototype: object }>;
    const list = (label: string, o: object) => {
      for (const n of Object.getOwnPropertyNames(o)) {
        if (n === "constructor" || /^on/.test(n) || /^aria/.test(n) || /^[A-Z_]+$/.test(n))
          continue;
        const d = Object.getOwnPropertyDescriptor(o, n)!;
        if (typeof d.value === "function" || d.set) out.push(`${label}.${n}`);
      }
    };
    for (const n of [
      "Node",
      "Element",
      "CharacterData",
      "DocumentType",
      "Document",
      "DocumentFragment",
      "ShadowRoot",
      "Range",
      "HTMLElement",
    ]) {
      list(n, w[n].prototype);
    }
    for (const n of Object.getOwnPropertyNames(Document)) {
      if (typeof (Document as unknown as Record<string, unknown>)[n] === "function") {
        out.push(`Document static.${n}`);
      }
    }
    return out;
  });
  const inserting = new Set([...INSERTING, ...COPYING]);
  const unclassified = names.filter(
    (n) => !inserting.has(n) && !NOT_INSERTING.has(n) && !LATER.test(n)
  );
  expect(unclassified, "names to classify in this test").toEqual([]);
  const unwrapped = names
    .filter((n) => inserting.has(n))
    .filter((n) => !WRAPPERS.includes(`"${n.slice(n.indexOf(".") + 1)}"`));
  expect(unwrapped, "inserting or copying names insertion-wrappers.ts doesn't wrap").toEqual([]);
});
