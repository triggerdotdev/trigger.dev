import { describe, expect, it } from "vitest";
import { nextScheduledTimestamps } from "~/v3/utils/calculateNextSchedule.server";
import { getTimezones, isValidScheduleTimezone, isValidTimeZone } from "~/utils/timezones.server";

// Current IANA names that ICU lists under an older id, paired with that id.
const RENAMED_ZONES = [
  ["Asia/Kolkata", "Asia/Calcutta"],
  ["Europe/Kyiv", "Europe/Kiev"],
  ["Asia/Ho_Chi_Minh", "Asia/Saigon"],
  ["Asia/Kathmandu", "Asia/Katmandu"],
  ["Asia/Yangon", "Asia/Rangoon"],
  ["America/Nuuk", "America/Godthab"],
  ["America/Argentina/Buenos_Aires", "America/Buenos_Aires"],
  ["America/Indiana/Indianapolis", "America/Indianapolis"],
] as const;

describe("getTimezones", () => {
  it.each(RENAMED_ZONES)("lists both %s and %s", (current, legacy) => {
    const timezones = getTimezones();
    expect(timezones).toContain(current);
    expect(timezones).toContain(legacy);
  });

  it("puts UTC first only when asked, with no duplicates", () => {
    const withUtc = getTimezones();
    expect(withUtc[0]).toBe("UTC");
    expect(new Set(withUtc).size).toBe(withUtc.length);
    expect(getTimezones(false)).not.toContain("UTC");
  });

  it("returns a fresh array each call", () => {
    const first = getTimezones();
    first.push("Not/A_Timezone");
    expect(getTimezones()).not.toContain("Not/A_Timezone");
    expect(isValidScheduleTimezone("Not/A_Timezone")).toBe(false);
  });
});

describe("isValidScheduleTimezone", () => {
  it.each(RENAMED_ZONES.flat())("accepts %s", (tz) => {
    expect(isValidScheduleTimezone(tz)).toBe(true);
  });

  it.each(["UTC", "Europe/London", "America/New_York"])("accepts %s", (tz) => {
    expect(isValidScheduleTimezone(tz)).toBe(true);
  });

  // The runtime resolves most of these, but they are offsets, abbreviations or
  // miscased names that would be stored on the schedule exactly as typed.
  it.each([
    "+05:30",
    "IST",
    "EST",
    "asia/kolkata",
    "Asia/KoLkata",
    "Asia/KOLKATA",
    "Europe/kyiv",
    "utc",
    "",
    "Not/A_Timezone",
    "Mars/Olympus",
  ])("rejects %s", (tz) => {
    expect(isValidScheduleTimezone(tz)).toBe(false);
  });

  it.each(RENAMED_ZONES)("schedules %s at the same times as %s", (current, legacy) => {
    // Fixed reference date so both calls step from the same instant.
    const from = new Date("2026-03-28T12:00:00.000Z");
    expect(nextScheduledTimestamps("30 9 * * *", current, from, 5)).toEqual(
      nextScheduledTimestamps("30 9 * * *", legacy, from, 5)
    );
  });
});

describe("isValidTimeZone", () => {
  // These are all zones a browser can report via
  // Intl.DateTimeFormat().resolvedOptions().timeZone, but which are NOT in
  // Intl.supportedValuesOf("timeZone"). Rejecting them left the user's stored
  // timezone stale (their preference update would 400).
  it.each(["UTC", "Etc/UTC", "GMT", "Asia/Kolkata"])(
    "accepts %s even though it is not in supportedValuesOf",
    (tz) => {
      expect(Intl.supportedValuesOf("timeZone").includes(tz)).toBe(false);
      expect(isValidTimeZone(tz)).toBe(true);
    }
  );

  it.each(["Europe/London", "Europe/Moscow", "America/New_York", "Asia/Calcutta"])(
    "accepts canonical zone %s",
    (tz) => {
      expect(isValidTimeZone(tz)).toBe(true);
    }
  );

  it.each(["", "Not/AZone", "Mars/Phobos", "Europe/Nowhere", "12345"])(
    "rejects invalid zone %s",
    (tz) => {
      expect(isValidTimeZone(tz)).toBe(false);
    }
  );
});
