import { pageUrlForScope } from "@/shared/utils/scope";

/**
 * The tab's top-level URL. `tab.url` is only filled in for URLs our host
 * permissions match, and a `blob:` page's never is, so for those the top frame's
 * content script is asked. Without this a push judges a site's `blob:` page as
 * having no URL and switches protection off there.
 *
 * A tab on an `about:` page (a pop-up from `window.open()`) is asked too, for
 * its origin: such a window is judged by the page that made it
 * (`pageUrlForScope`).
 */
export async function tabPageUrl(tab: { id?: number; url?: string }): Promise<string | undefined> {
  if ((tab.url && !tab.url.startsWith("about:")) || tab.id == null) return tab.url;
  try {
    const reply: unknown = await browser.tabs.sendMessage(tab.id, { type: "PING" }, { frameId: 0 });
    const { url, origin } = (reply ?? {}) as { url?: unknown; origin?: unknown };
    if (typeof url !== "string") return tab.url || undefined;
    return url.startsWith("about:")
      ? pageUrlForScope(url, typeof origin === "string" ? origin : undefined)
      : url;
  } catch {
    return tab.url || undefined; // no content script: a page extensions can't run on
  }
}
