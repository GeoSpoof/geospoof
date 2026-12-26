/**
 * Run `callback` before the page's first script, from a document_start script.
 *
 * A parsed script is added to the document before it runs, and the browser
 * delivers mutation records in between. The wait is for what comes first in the
 * document itself. A document parsed as HTML always has `<head>` before its
 * first script, so waiting for that keeps another extension's document_start
 * element from ending the wait early. Other documents (XHTML, SVG) may have
 * neither `<head>` nor `<body>`, so any element ends it there.
 */
export function beforeFirstPageScript(callback: () => void): void {
  const observer = new MutationObserver(() => {
    const started =
      document.contentType === "text/html"
        ? document.head || document.body
        : document.documentElement?.firstElementChild;
    if (!started) return;
    observer.disconnect();
    callback();
  });
  observer.observe(document, { childList: true, subtree: true });
}
