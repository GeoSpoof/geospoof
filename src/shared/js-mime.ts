/**
 * The WHATWG MIME Sniffing standard's JavaScript MIME type essences: the only
 * types a browser runs as a module script, and the only types Firefox runs as
 * a worker script. Checked by the worklet and module-worker wrappers
 * (`src/content/injected/worklet-patching.ts`), inside workers by the
 * nested-worker wrapper (`worker-patching.ts`), and by Firefox's worker
 * response filter (`src/background/worker-request-filter.ts`).
 */
export const JS_MIME_ESSENCES = [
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
