/**
 * Wrap every DOM method that can put a frame into a document, in one realm.
 *
 * A frame's window can be read through `window[n]` in the statement after the
 * one that inserted it, which no `contentWindow` getter or MutationObserver
 * sees. So each insertion method scans what it inserted before it returns. A
 * method left out here is a frame with the real time zone and position.
 */
import {
  ArrayFrom,
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  childNodesOf,
  nativeCall,
  nodeTypeOf,
  parentElementOf,
  stringToLowerCase,
} from "@/shared/intrinsics";
import {
  accessorMaskName,
  callNative,
  disguiseAsNative,
  installOverride,
  registerOverride,
  stripConstruct,
} from "./function-masking";

type Method = (...args: unknown[]) => unknown;

/** Run `run` for each name. Indexed: `for…of` runs the page's array iterator. */
function each<T>(names: readonly T[], run: (name: T) => void): void {
  for (let i = 0; i < names.length; i++) run(names[i]);
}

/**
 * The nodes an insertion of `args` puts in place. A DocumentFragment's
 * children move out of it, so they're read first. Never throws: a missing or
 * non-Node argument reaches the native, which throws its own error.
 */
function insertedNodes(args: ArrayLike<unknown>, count: number): Node[] {
  const out: Node[] = [];
  for (let i = 0; i < count; i++) {
    const node = args[i];
    if (typeof node !== "object" || node === null) continue;
    try {
      const nodes =
        nodeTypeOf(node) === 11 ? ArrayFrom(childNodesOf(node as Node)) : [node as Node];
      for (let j = 0; j < nodes.length; j++) out[out.length] = nodes[j];
    } catch {
      // Not a Node; the native rejects it.
    }
  }
  return out;
}

export function installInsertionWrappers(
  realm: Window & typeof globalThis,
  scan: (node: Node) => void
): void {
  const scanEach = (nodes: Node[]): void => {
    for (let i = 0; i < nodes.length; i++) scan(nodes[i]);
  };
  const prototypeOf = (name: string): object | undefined =>
    (realm as unknown as Record<string, { prototype?: object } | undefined>)[name]?.prototype;

  /** Wrap `proto[name]`, if it's there, with the native and a scan around it. */
  const wrap = (
    proto: object | undefined,
    name: string,
    run: (native: Method, self: unknown, args: unknown[]) => unknown
  ): void => {
    const native = proto && (proto as Record<string, unknown>)[name];
    if (!proto || typeof native !== "function") return;
    installOverride(proto, name, function (this: unknown, ...args: unknown[]): unknown {
      return run(native as Method, this, args);
    });
  };

  /** A method whose Node arguments are what it inserts. */
  const inserting = (
    proto: object | undefined,
    name: string,
    count: (args: unknown[]) => number = (args) => args.length
  ): void => {
    wrap(proto, name, (native, self, args) => {
      const nodes = insertedNodes(args, count(args));
      const result = callNative<unknown>(native, self, args);
      scanEach(nodes);
      return result;
    });
  };

  const node = prototypeOf("Node");
  // The second argument of these is the node to insert before, or the one removed.
  inserting(node, "appendChild", () => 1);
  inserting(node, "insertBefore", () => 1);
  inserting(node, "replaceChild", () => 1);
  each(["Element", "Document", "DocumentFragment"], (name) => {
    const proto = prototypeOf(name);
    inserting(proto, "append");
    inserting(proto, "prepend");
    inserting(proto, "replaceChildren");
    inserting(proto, "moveBefore", () => 1);
  });
  each(["Element", "CharacterData", "DocumentType"], (name) => {
    const proto = prototypeOf(name);
    inserting(proto, "before");
    inserting(proto, "after");
    inserting(proto, "replaceWith");
  });

  const range = prototypeOf("Range");
  inserting(range, "insertNode", () => 1);
  inserting(range, "surroundContents", () => 1);

  const element = prototypeOf("Element");
  wrap(element, "insertAdjacentElement", (native, self, args) => {
    const result = callNative<unknown>(native, self, args);
    scan(args[1] as Node);
    return result;
  });
  wrap(element, "insertAdjacentHTML", (native, self, args) => {
    callNative<void>(native, self, args);
    scan(parentElementOf(self) ?? (self as Element));
  });

  // Methods that parse HTML into `this`.
  each(["Element", "ShadowRoot"], (name) => {
    each(["setHTML", "setHTMLUnsafe"], (method) => {
      wrap(prototypeOf(name), method, (native, self, args) => {
        const result = callNative<unknown>(native, self, args);
        scan(self as Node);
        return result;
      });
    });
  });

  // The parser, which writes anywhere in the document.
  const document = prototypeOf("Document");
  each(["write", "writeln"], (name) => {
    wrap(document, name, (native, self, args) => {
      const result = callNative<unknown>(native, self, args);
      scan(self as Node);
      return result;
    });
  });
  wrap(document, "execCommand", (native, self, args) => {
    const result = callNative<unknown>(native, self, args);
    const command = args[0];
    if (typeof command === "string" && stringToLowerCase(command) === "inserthtml") {
      scan(self as Node);
    }
    return result;
  });

  /**
   * Wrap an HTML-parsing setter. `target` picks what to scan, read before the
   * native runs: setting `outerHTML` removes the element from its parent.
   */
  const wrapSetter = (
    proto: object | undefined,
    name: "innerHTML" | "outerHTML",
    target: (self: Element) => Node
  ): void => {
    const desc = proto && ObjectGetOwnPropertyDescriptor(proto, name);
    if (!proto || !desc?.set) return;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: re-bound via nativeCall inside the wrapper
    const nativeSet = desc.set;
    const setter = stripConstruct(function (this: Element, value: string) {
      let scanned: Node | null = null;
      try {
        scanned = target(this);
      } catch {
        // A foreign receiver: the native setter throws for it.
      }
      nativeCall(nativeSet, this, value);
      if (scanned) scan(scanned);
    });
    // Native accessor shape: `name` "set innerHTML", and the engine's own
    // accessor toString (see accessorMaskName), as for the iframe getters.
    registerOverride(setter, accessorMaskName("set", name));
    disguiseAsNative(setter, `set ${name}`, 1);
    ObjectDefineProperty(proto, name, {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: passing the original getter to defineProperty
      get: desc.get,
      set: setter,
      configurable: desc.configurable,
      enumerable: desc.enumerable,
    });
  };
  wrapSetter(element, "innerHTML", (self) => self);
  wrapSetter(element, "outerHTML", (self) => parentElementOf(self) ?? self);
  wrapSetter(prototypeOf("ShadowRoot"), "innerHTML", (self) => self);
}
