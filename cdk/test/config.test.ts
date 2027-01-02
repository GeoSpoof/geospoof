import { describe, it, expect } from "vitest";
import { alarmEmailFor, requireAlarmEmail } from "../lib/config/app";

// Values are passed explicitly; never read from cdk/.env here.
describe("alarmEmailFor", () => {
  it("prefers the environment's own variable over the shared one", () => {
    const vars = {
      GEOSPOOF_ALARM_EMAIL_DEV: "dev@example.com",
      GEOSPOOF_ALARM_EMAIL: "all@example.com",
    };
    expect(alarmEmailFor("dev", vars)).toBe("dev@example.com");
    expect(alarmEmailFor("prod", vars)).toBe("all@example.com");
  });

  it("reads a blank value as unset, so it neither hides the shared one nor counts as set", () => {
    expect(
      alarmEmailFor("prod", {
        GEOSPOOF_ALARM_EMAIL_PROD: " ",
        GEOSPOOF_ALARM_EMAIL: "all@example.com",
      })
    ).toBe("all@example.com");
    expect(alarmEmailFor("prod", { GEOSPOOF_ALARM_EMAIL_PROD: "", GEOSPOOF_ALARM_EMAIL: "" })).toBe(
      undefined
    );
    expect(alarmEmailFor("dev", {})).toBe(undefined);
  });
});

describe("requireAlarmEmail", () => {
  it("returns the email when it is set", () => {
    expect(requireAlarmEmail({ name: "prod", alarmEmail: "alerts@example.com" })).toBe(
      "alerts@example.com"
    );
  });

  it.each([undefined, "", "  "])(
    "refuses to synthesize without one (%j), naming what to set",
    (alarmEmail) => {
      for (const name of ["dev", "prod"] as const) {
        const upper = name.toUpperCase();
        expect(() => requireAlarmEmail({ name, alarmEmail })).toThrow(
          new RegExp(
            `GEOSPOOF_ALARM_EMAIL_${upper} .*GEOSPOOF_ALARM_EMAIL\\).*cdk/\\.env.*` +
              `GeoSpoofGeoTzCdn-${name} and GeoSpoofApnsRelay-${name}`
          )
        );
      }
    }
  );
});
