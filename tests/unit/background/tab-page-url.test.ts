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
});
