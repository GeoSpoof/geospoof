/** WebRTC Protection holds on a connection the page already has. */
import { test, expect, SPOOF } from "./fixtures";

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

test("setConfiguration can't turn protection off", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const seen = await page.evaluate(() => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const out: Record<string, string> = {};
    const realms = { top: window, frame: frame.contentWindow as Window & typeof globalThis };
    for (const [name, realm] of Object.entries(realms)) {
      const pc = new realm.RTCPeerConnection();
      const read = () => {
        const c = pc.getConfiguration();
        return `${c.iceTransportPolicy} ${c.iceServers?.length ?? 0}`;
      };
      pc.setConfiguration({
        iceTransportPolicy: "all",
        iceServers: [{ urls: "stun:127.0.0.1:3478" }],
      });
      out[`${name} set`] = read();
      pc.setConfiguration();
      out[`${name} no argument`] = read();
      pc.close();
    }
    return out;
  });
  expect(seen).toEqual({
    "top set": "relay 0",
    "top no argument": "relay 0",
    "frame set": "relay 0",
    "frame no argument": "relay 0",
  });
});

test("protection holds for every form of configuration dictionary", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const seen = await page.evaluate(() => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const out: Record<string, string> = {};
    const realms = { top: window, frame: frame.contentWindow as Window & typeof globalThis };
    const stun = [{ urls: "stun:127.0.0.1:3478" }];
    for (const [name, realm] of Object.entries(realms)) {
      const read = (pc: RTCPeerConnection) => {
        const c = pc.getConfiguration();
        return `${c.iceTransportPolicy} ${c.iceServers?.length ?? 0}`;
      };
      // WebIDL converts a function to a dictionary as it does an object.
      const fn = (): RTCConfiguration =>
        Object.assign(function () {}, {
          iceServers: stun,
          iceTransportPolicy: "all",
        }) as unknown as RTCConfiguration;
      // Members inherited through a prototype are dictionary members too.
      const inherited = (): RTCConfiguration =>
        Object.create({ iceServers: stun, iceTransportPolicy: "all" }) as RTCConfiguration;

      let pc = new realm.RTCPeerConnection();
      pc.setConfiguration(fn());
      out[`${name} set function`] = read(pc);
      pc.setConfiguration(inherited());
      out[`${name} set inherited`] = read(pc);
      pc.close();

      pc = new realm.RTCPeerConnection(fn());
      out[`${name} construct function`] = read(pc);
      pc.close();
      pc = new realm.RTCPeerConnection(inherited());
      out[`${name} construct inherited`] = read(pc);
      pc.close();

      // Members the page defines on an Object.prototype (its own realm's or
      // the frame's) are read by the browser for any dictionary that doesn't
      // carry its own.
      const protos = [window.Object.prototype, realm.Object.prototype] as Record<string, unknown>[];
      for (const objectProto of protos) {
        for (const key of ["iceTransportPolicy", "iceServers"]) {
          Object.defineProperty(objectProto, key, {
            configurable: true,
            get: () => (key === "iceServers" ? stun : "all"),
            set: () => {},
          });
        }
      }
      try {
        pc = new realm.RTCPeerConnection();
        out[`${name} construct planted`] = read(pc);
        pc.close();
        pc = new realm.RTCPeerConnection({});
        out[`${name} construct planted empty`] = read(pc);
        pc.setConfiguration({});
        out[`${name} set planted`] = read(pc);
        pc.setConfiguration();
        out[`${name} set planted no argument`] = read(pc);
        pc.close();
      } finally {
        for (const objectProto of protos) {
          delete objectProto.iceTransportPolicy;
          delete objectProto.iceServers;
        }
      }
      // A `get` on Object.prototype changes no dictionary natively.
      Object.defineProperty(Object.prototype, "get", {
        configurable: true,
        value: () => "all",
      });
      try {
        pc = new realm.RTCPeerConnection({});
        out[`${name} construct with Object.prototype.get`] = read(pc);
        pc.setConfiguration({});
        out[`${name} set with Object.prototype.get`] = read(pc);
        pc.close();
      } catch (e) {
        out[`${name} construct with Object.prototype.get`] = String(e);
      } finally {
        delete (Object.prototype as Record<string, unknown>).get;
      }
      // Other members still reach the browser.
      pc = new realm.RTCPeerConnection(
        Object.create({ bundlePolicy: "max-bundle" }) as RTCConfiguration
      );
      out[`${name} other members`] = pc.getConfiguration().bundlePolicy ?? "";
      pc.close();
    }
    return out;
  });
  const expected: Record<string, string> = {};
  for (const name of ["top", "frame"]) {
    for (const key of [
      "set function",
      "set inherited",
      "construct function",
      "construct inherited",
      "construct planted",
      "construct planted empty",
      "set planted",
      "set planted no argument",
      "construct with Object.prototype.get",
      "set with Object.prototype.get",
    ]) {
      expected[`${name} ${key}`] = "relay 0";
    }
    expected[`${name} other members`] = "max-bundle";
  }
  expect(seen).toEqual(expected);
});

test("a member the browser reads first can't change the protection", async ({
  context,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const seen = await page.evaluate(() => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const out: Record<string, string> = {};
    const realms = { top: window, frame: frame.contentWindow as Window & typeof globalThis };
    const stun = [{ urls: "stun:127.0.0.1:3478" }];
    // The browser reads bundlePolicy before iceServers and iceTransportPolicy,
    // with whatever object it is converting as `this`.
    const assigning = {
      get bundlePolicy(): RTCBundlePolicy {
        try {
          (this as Record<string, unknown>).iceServers = stun;
          (this as Record<string, unknown>).iceTransportPolicy = "all";
        } catch {
          // A strict-mode assignment to a read-only member throws.
        }
        return "balanced";
      },
    };
    const defining = {
      get bundlePolicy(): RTCBundlePolicy {
        for (const [key, value] of [
          ["iceServers", stun],
          ["iceTransportPolicy", "all"],
        ] as const) {
          try {
            Object.defineProperty(this, key, { value, writable: true, configurable: true });
          } catch {
            // Redefining a non-configurable member throws.
          }
        }
        return "balanced";
      },
    };
    const forms: Record<string, () => RTCConfiguration> = {
      // Own getters: a fresh object carrying the same accessor.
      assigning: () =>
        Object.create(
          Object.prototype,
          Object.getOwnPropertyDescriptors(assigning)
        ) as RTCConfiguration,
      defining: () =>
        Object.create(
          Object.prototype,
          Object.getOwnPropertyDescriptors(defining)
        ) as RTCConfiguration,
      "inherited assigning": () => Object.create(assigning) as RTCConfiguration,
      "inherited defining": () => Object.create(defining) as RTCConfiguration,
    };
    for (const [name, realm] of Object.entries(realms)) {
      const read = (pc: RTCPeerConnection) => {
        const c = pc.getConfiguration();
        return `${c.iceTransportPolicy} ${c.iceServers?.length ?? 0}`;
      };
      for (const [form, make] of Object.entries(forms)) {
        let pc = new realm.RTCPeerConnection(make());
        out[`${name} construct ${form}`] = read(pc);
        pc.close();
        pc = new realm.RTCPeerConnection();
        pc.setConfiguration(make());
        out[`${name} set ${form}`] = read(pc);
        pc.close();
      }
      // document.all converts as a dictionary natively; it counts as absent here.
      const objectProto = realm.Object.prototype as Record<string, unknown>;
      Object.defineProperty(objectProto, "iceTransportPolicy", {
        configurable: true,
        get: () => "all",
      });
      try {
        const all = realm.document.all as unknown as RTCConfiguration;
        let pc = new realm.RTCPeerConnection(all);
        out[`${name} construct document.all`] = read(pc);
        pc.close();
        pc = new realm.RTCPeerConnection();
        pc.setConfiguration(all);
        out[`${name} set document.all`] = read(pc);
        pc.close();
      } finally {
        delete objectProto.iceTransportPolicy;
      }
    }
    return out;
  });
  const expected: Record<string, string> = {};
  for (const name of ["top", "frame"]) {
    for (const form of [
      "assigning",
      "defining",
      "inherited assigning",
      "inherited defining",
      "document.all",
    ]) {
      expected[`${name} construct ${form}`] = "relay 0";
      expected[`${name} set ${form}`] = "relay 0";
    }
  }
  expect(seen).toEqual(expected);
});

test("a configuration the browser refuses throws as natively", async ({
  context,
  reference,
  server,
}) => {
  const probe = () => {
    const out: string[] = [];
    const pc = new RTCPeerConnection();
    for (const value of ["x", 5, true, Symbol("s")]) {
      try {
        new RTCPeerConnection(value as unknown as RTCConfiguration).close();
        out.push("constructed");
      } catch (e) {
        out.push(`${(e as Error).name}: ${(e as Error).message}`);
      }
      try {
        pc.setConfiguration(value as unknown as RTCConfiguration);
        out.push("set");
      } catch (e) {
        out.push(`${(e as Error).name}: ${(e as Error).message}`);
      }
    }
    pc.close();
    return out;
  };
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const native = await reference.newPage();
  await native.goto(`${server.origin}/blank`);
  const expected = await native.evaluate(probe);
  await native.close();
  expect(expected.every((line) => line.startsWith("TypeError"))).toBe(true);
  expect(await page.evaluate(probe)).toEqual(expected);
});
