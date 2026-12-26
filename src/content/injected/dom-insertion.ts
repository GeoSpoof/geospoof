/* eslint-disable prefer-rest-params -- overrides pass the page's own `arguments` to the native (`callNative`), so a missing argument fails as it does natively. */
/**
 * DOM insertion method wrapping.
 *
 * Arkenfox creates iframes via innerHTML + appendChild and immediately
 * accesses window[numberOfIframes] synchronously. MutationObserver is
 * async and fires too late. We wrap DOM insertion methods to synchronously
 * scan inserted nodes for iframes and patch them before the next line
 * of JS executes.
 */

import {
  ArrayFrom,
  NativeMutationObserver,
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  addedNodesOf,
  childNodesOf,
  mutationObserverObserve,
  nativeApply,
  nativeCall,
  nodeTypeOf,
  parentElementOf,
} from "@/shared/intrinsics";
import { scanAndPatchIframes } from "./iframe-patching";
import {
  originalAppendChild,
  originalInsertBefore,
  originalReplaceChild,
  originalAppend,
  originalPrepend,
  originalReplaceWith,
  originalInsertAdjacentElement,
  originalInsertAdjacentHTML,
} from "./state";
import {
  callNative,
  installOverride,
  registerOverride,
  accessorMaskName,
  disguiseAsNative,
  stripConstruct,
} from "./function-masking";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/**
 * The children of `node` when it's a DocumentFragment (they move out on
 * insertion, so they're read first), else null. Never throws: a missing or
 * non-Node argument reaches the native, which throws its own error.
 */
function fragmentChildren(node: unknown): Node[] | null {
  try {
    return nodeTypeOf(node) === 11 ? ArrayFrom(childNodesOf(node)) : null; // DOCUMENT_FRAGMENT_NODE
  } catch {
    return null;
  }
}

/**
 * Install DOM insertion method wrappers and MutationObserver fallback.
 * Called by index.ts during initialization.
 */
export function installDomInsertionWrapping(): void {
  // Wrap Node.prototype.appendChild
  // When a DocumentFragment is appended, its children move to the parent
  // and the fragment becomes empty. We snapshot children before insertion.
  installOverride(Node.prototype, "appendChild", function <T extends Node>(this: Node, node: T): T {
    const children = fragmentChildren(node);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any
    const result = callNative<any>(originalAppendChild, this, arguments);
    if (children) {
      logger.trace("DOM insertion (appendChild): DocumentFragment, scanning children");
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        scanAndPatchIframes(child);
      }
    } else {
      scanAndPatchIframes(node);
    }

    return result;
  });

  // Wrap Node.prototype.insertBefore
  installOverride(Node.prototype, "insertBefore", function <
    T extends Node,
  >(this: Node, node: T, _ref: Node | null): T {
    const children = fragmentChildren(node);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any
    const result = callNative<any>(originalInsertBefore, this, arguments);
    if (children) {
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        scanAndPatchIframes(child);
      }
    } else {
      scanAndPatchIframes(node);
    }

    return result;
  });

  // Wrap Node.prototype.replaceChild
  installOverride(Node.prototype, "replaceChild", function <
    T extends Node,
  >(this: Node, node: Node, _old: T): T {
    const children = fragmentChildren(node);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any
    const result = callNative<any>(originalReplaceChild, this, arguments);
    if (children) {
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        scanAndPatchIframes(child);
      }
    } else {
      scanAndPatchIframes(node);
    }

    return result;
  });

  // Wrap Element.prototype.append
  installOverride(
    Element.prototype,
    "append",
    function (this: Element, ...nodes: (Node | string)[]): void {
      nativeApply(originalAppend, this, nodes);
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (typeof n === "object") scanAndPatchIframes(n);
      }
    }
  );

  // Wrap Element.prototype.prepend
  installOverride(
    Element.prototype,
    "prepend",
    function (this: Element, ...nodes: (Node | string)[]): void {
      nativeApply(originalPrepend, this, nodes);
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (typeof n === "object") scanAndPatchIframes(n);
      }
    }
  );

  // Wrap Element.prototype.replaceWith
  installOverride(
    Element.prototype,
    "replaceWith",
    function (this: Element, ...nodes: (Node | string)[]): void {
      nativeApply(originalReplaceWith, this, nodes);
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (typeof n === "object") scanAndPatchIframes(n);
      }
    }
  );

  // Wrap Element.prototype.insertAdjacentElement
  installOverride(
    Element.prototype,
    "insertAdjacentElement",
    function (this: Element, position: InsertPosition, element: Element): Element | null {
      const result = callNative<Element | null>(originalInsertAdjacentElement, this, arguments);
      scanAndPatchIframes(element);
      return result;
    }
  );

  // Wrap Element.prototype.insertAdjacentHTML — parses HTML string which
  // may contain <iframe> elements. After insertion we scan the parent.
  installOverride(
    Element.prototype,
    "insertAdjacentHTML",
    function (this: Element, _position: InsertPosition, _text: string): void {
      callNative<void>(originalInsertAdjacentHTML, this, arguments);
      logger.trace("DOM insertion (insertAdjacentHTML): scanning for iframes");
      scanAndPatchIframes(parentElementOf(this) ?? this);
    }
  );

  // Wrap innerHTML setter — arkenfox uses div.innerHTML = `<iframe>` then
  // appends the div. We intercept innerHTML to patch iframes immediately.
  const innerHTMLDesc = ObjectGetOwnPropertyDescriptor(Element.prototype, "innerHTML");
  if (innerHTMLDesc?.set) {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: re-bound via .call(this) inside the wrapper
    const originalInnerHTMLSet = innerHTMLDesc.set;

    const innerHTMLSetter = stripConstruct(function (this: Element, value: string) {
      nativeCall(originalInnerHTMLSet, this, value);
      logger.trace("DOM insertion (innerHTML): scanning for iframes");
      scanAndPatchIframes(this);
    });
    // Native accessor shape: `name` "set innerHTML", and the engine's own
    // accessor toString (see accessorMaskName), as for the iframe getters.
    registerOverride(innerHTMLSetter, accessorMaskName("set", "innerHTML"));
    disguiseAsNative(innerHTMLSetter, "set innerHTML", 1);
    ObjectDefineProperty(Element.prototype, "innerHTML", {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: passing original getter descriptor to Object.defineProperty
      get: innerHTMLDesc.get,
      set: innerHTMLSetter,
      configurable: innerHTMLDesc.configurable,
      enumerable: innerHTMLDesc.enumerable,
    });
  }

  // Fallback: MutationObserver for edge cases (e.g., iframes created by
  // browser internals or patterns we haven't wrapped).
  const iframeObserver = new NativeMutationObserver((mutations) => {
    for (let i = 0; i < mutations.length; i++) {
      const mutation = mutations[i];
      const items = addedNodesOf(mutation);
      for (let j = 0; j < items.length; j++) {
        const node = items[j];
        scanAndPatchIframes(node);
      }
    }
  });

  if (document.documentElement) {
    mutationObserverObserve(iframeObserver, document.documentElement, {
      childList: true,
      subtree: true,
    });
  }
}
