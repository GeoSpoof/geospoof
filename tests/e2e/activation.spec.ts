/**
 * The hosted activation page (geospoof.com/activate, in geospoof-site) is how the
 * iOS and Mac onboarding learns that Safari is running the extension. The
 * extension answers only once the settings have reached the page, so this fails
 * if their delivery breaks. The page here is a stand-in that speaks the same
 * protocol; nothing is loaded from the network.
 */
import { test, expect } from "./fixtures";
import {
  ACTIVATION_PAGE_SOURCE,
  ACTIVATION_PING_EVENT,
  ACTIVATION_PING_TYPE,
  ACTIVATION_PROTOCOL_VERSION,
  ACTIVATION_READY_EVENT,
} from "../../src/shared/activation-protocol";

const ping = {
  source: ACTIVATION_PAGE_SOURCE,
  type: ACTIVATION_PING_TYPE,
  protocolVersion: ACTIVATION_PROTOCOL_VERSION,
  nonce: "e2e-nonce-0123456789",
};

for (const protection of [true, false]) {
  test(`the activation page ${protection ? "gets" : "gets no"} answer with protection ${protection ? "on" : "off"}`, async ({
    context,
    extension,
  }) => {
    if (protection) await extension.setUpSpoof();
    const page = await context.newPage();
    await page.route("https://geospoof.com/activate", (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" })
    );
    await page.goto("https://geospoof.com/activate");
    const answered = await page.evaluate(
      ([pingEvent, readyEvent, message]) =>
        new Promise<boolean>((resolve) => {
          window.addEventListener(readyEvent, () => resolve(true));
          let tries = 0;
          const send = () => {
            window.dispatchEvent(new CustomEvent(pingEvent, { detail: message }));
            if (++tries < 15) setTimeout(send, 200);
            else resolve(false);
          };
          send();
        }),
      [ACTIVATION_PING_EVENT, ACTIVATION_READY_EVENT, ping] as const
    );
    expect(answered).toBe(protection);
  });
}
