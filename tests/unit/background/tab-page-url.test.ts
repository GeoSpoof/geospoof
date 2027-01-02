import { beforeEach, describe, expect, it, vi } from "vitest";
import { tabPageUrl } from "@/background/tab-page-url";

describe("tabPageUrl", () => {
  const sendMessage = vi.fn();

  beforeEach(() => {
    sendMessage.mockReset();
    vi.stubGlobal("browser", { tabs: { sendMessage } });
  });

  it("uses tab.url when the browser gives one", async () => {
    await expect(tabPageUrl({ id: 1, url: "https://a.example/" })).resolves.toBe(
      "https://a.example/"
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("asks the top frame when the tab's URL is hidden", async () => {
    sendMessage.mockResolvedValue({ pong: true, url: "blob:https://a.example/1" });
    await expect(tabPageUrl({ id: 2 })).resolves.toBe("blob:https://a.example/1");
    expect(sendMessage).toHaveBeenCalledWith(2, { type: "PING" }, { frameId: 0 });
  });

  it("is undefined when nothing answers", async () => {
    sendMessage.mockRejectedValue(new Error("Receiving end does not exist"));
    await expect(tabPageUrl({ id: 3 })).resolves.toBeUndefined();
  });
  it("judges an about: tab (a pop-up) by the origin its top frame reports", async () => {
    sendMessage.mockResolvedValue({ pong: true, url: "about:blank", origin: "https://a.example" });
    await expect(tabPageUrl({ id: 4, url: "about:blank" })).resolves.toBe("https://a.example/");
    expect(sendMessage).toHaveBeenCalledWith(4, { type: "PING" }, { frameId: 0 });
  });
  it("leaves an about: tab alone when its origin is opaque, or nothing answers", async () => {
    sendMessage.mockResolvedValue({ pong: true, url: "about:blank", origin: "null" });
    await expect(tabPageUrl({ id: 5, url: "about:blank" })).resolves.toBe("about:blank");
    sendMessage.mockRejectedValue(new Error("Receiving end does not exist"));
    await expect(tabPageUrl({ id: 6, url: "about:blank" })).resolves.toBe("about:blank");
  });
});
