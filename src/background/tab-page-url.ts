/**
 * The tab's top-level URL. `tab.url` is only filled in for URLs our host
 * permissions match, and a `blob:` page's never is, so for those the top frame's
 * content script is asked. Without this a push judges a site's `blob:` page as
 * having no URL and switches protection off there.
 */
export async function tabPageUrl(tab: { id?: number; url?: string }): Promise<string | undefined> {
  if (tab.url || tab.id == null) return tab.url;
  try {
    const reply: unknown = await browser.tabs.sendMessage(tab.id, { type: "PING" }, { frameId: 0 });
    const url = (reply as { url?: unknown } | undefined)?.url;
    return typeof url === "string" ? url : undefined;
  } catch {
    return undefined; // no content script: a page extensions can't run on
  }
}
