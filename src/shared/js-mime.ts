/**
 * Whether a MIME type value names JavaScript, as a browser decides it for a
 * script response: Fetch's "extract a MIME type". The value is split at commas
 * outside quoted strings, each part is parsed as a MIME type, and the last part
 * that parses (and isn't the wildcard type) wins; its essence must be one of the WHATWG
 * MIME Sniffing standard's JavaScript MIME type essences. Those are the only
 * types a browser runs as a module script, and the only types Firefox runs as a
 * worker script.
 *
 * `value` is a Blob's `type`, a `data:` URL's type before the comma, or every
 * `Content-Type` header value of a response joined with ", " (the order the
 * headers came in).
 *
 * Self-contained, referring to nothing outside itself, because the nested
 * worker wrapper embeds its source text (`worker-patching.ts`): one
 * implementation serves Firefox's response filter, the page's worklet and
 * module-worker wrappers, and every worker. Characters are read only through
 * `codeUnitAt`, a captured `String.prototype.charCodeAt` in the page realm.
 */
export function isJavaScriptMimeType(
  value: string,
  codeUnitAt: (s: string, i: number) => number
): boolean {
  const essences = [
    "application/ecmascript",
    "application/javascript",
    "application/x-ecmascript",
    "application/x-javascript",
    "text/ecmascript",
    "text/javascript",
    "text/javascript1.0",
    "text/javascript1.1",
    "text/javascript1.2",
    "text/javascript1.3",
    "text/javascript1.4",
    "text/javascript1.5",
    "text/jscript",
    "text/livescript",
    "text/x-ecmascript",
    "text/x-javascript",
  ];
  const len = value.length;
  // Tab, LF, FF, CR, space. FF is stripped too: a data: URL's type loses
  // ASCII white space before it is parsed.
  function white(c: number): boolean {
    return c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
  }
  // HTTP token code points.
  function token(c: number): boolean {
    return (
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 33 ||
      (c >= 35 && c <= 39) ||
      c === 42 ||
      c === 43 ||
      c === 45 ||
      c === 46 ||
      (c >= 94 && c <= 96) ||
      c === 124 ||
      c === 126
    );
  }
  function lower(c: number): number {
    return c >= 65 && c <= 90 ? c + 32 : c;
  }
  // The essence of value[start, end) parsed as a MIME type: [typeStart,
  // slash, subtypeEnd] or null when it doesn't parse.
  function parse(start: number, end: number): number[] | null {
    while (start < end && white(codeUnitAt(value, start))) start++;
    while (end > start && white(codeUnitAt(value, end - 1))) end--;
    let slash = start;
    while (slash < end && codeUnitAt(value, slash) !== 47) {
      if (!token(codeUnitAt(value, slash))) return null;
      slash++;
    }
    if (slash === start || slash >= end) return null;
    let sub = slash + 1;
    while (sub < end && codeUnitAt(value, sub) !== 59) sub++;
    let subEnd = sub;
    while (subEnd > slash + 1 && white(codeUnitAt(value, subEnd - 1))) subEnd--;
    if (subEnd === slash + 1) return null;
    for (let i = slash + 1; i < subEnd; i++) if (!token(codeUnitAt(value, i))) return null;
    if (slash - start === 1 && codeUnitAt(value, start) === 42) {
      if (subEnd - slash === 2 && codeUnitAt(value, slash + 1) === 42) return null;
    }
    return [start, slash, subEnd];
  }
  let last: number[] | null = null;
  let i = 0;
  let start = 0;
  for (;;) {
    // To the next comma outside a quoted string (a backslash escapes one).
    while (i < len) {
      const c = codeUnitAt(value, i);
      if (c === 44) break;
      i++;
      if (c !== 34) continue;
      while (i < len) {
        const q = codeUnitAt(value, i);
        i += q === 92 ? 2 : 1;
        if (q === 34) break;
      }
    }
    const end = i < len ? i : len;
    const parsed = parse(start, end);
    if (parsed !== null) last = parsed;
    if (i >= len) break;
    i++;
    start = i;
  }
  if (last === null) return false;
  const from = last[0];
  const n = last[2] - from;
  for (let e = 0; e < essences.length; e++) {
    const candidate = essences[e];
    if (candidate.length !== n) continue;
    let same = true;
    for (let i = 0; i < n && same; i++) {
      same = lower(codeUnitAt(value, from + i)) === codeUnitAt(candidate, i);
    }
    if (same) return true;
  }
  return false;
}
