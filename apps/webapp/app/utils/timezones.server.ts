/**
 * Current IANA names that ICU still treats as aliases of an older canonical id, so they are
 * missing from `Intl.supportedValuesOf("timeZone")` (which lists "Asia/Calcutta" but not
 * "Asia/Kolkata", for example). Both spellings resolve to the same zone.
 */
const CURRENT_IANA_NAMES = [
  "Africa/Asmara",
  "America/Argentina/Buenos_Aires",
  "America/Argentina/Catamarca",
  "America/Argentina/Cordoba",
  "America/Argentina/Jujuy",
  "America/Argentina/Mendoza",
  "America/Atikokan",
  "America/Indiana/Indianapolis",
  "America/Kentucky/Louisville",
  "America/Nuuk",
  "Asia/Ho_Chi_Minh",
  "Asia/Kathmandu",
  "Asia/Kolkata",
  "Asia/Yangon",
  "Atlantic/Faroe",
  "Europe/Kyiv",
  "Pacific/Chuuk",
  "Pacific/Kanton",
  "Pacific/Pohnpei",
];

// Built once per process: the Intl list does not change at runtime, and schedule checks
// (one per scheduled task on deploy) would otherwise rebuild and sort it every time.
let zoneList: readonly string[] | undefined;
let zoneSet: ReadonlySet<string> | undefined;

function zones(): readonly string[] {
  if (!zoneList) {
    zoneList = Array.from(
      new Set([
        ...Intl.supportedValuesOf("timeZone"),
        ...CURRENT_IANA_NAMES.filter(isValidTimeZone),
      ])
    ).sort();
  }
  return zoneList;
}

export function getTimezones(includeUtc = true) {
  const possibleTimezones = [...zones()];
  if (includeUtc) {
    possibleTimezones.unshift("UTC");
  }
  return possibleTimezones;
}

/**
 * Whether the runtime can resolve this IANA timezone. Prefer this over checking membership
 * in `Intl.supportedValuesOf("timeZone")`, which lists only canonical ids and omits zones
 * browsers legitimately report (e.g. "UTC", "Etc/UTC", "Asia/Kolkata") — rejecting those
 * would leave a client's stored timezone stale.
 */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a schedule may use this timezone: exactly one of the names in `getTimezones()`,
 * spelled with the same case. Stricter than `isValidTimeZone`, which also accepts UTC offsets,
 * abbreviations like "IST" and any casing ("asia/KOLKATA"), because `Intl` resolves names
 * case-insensitively and those spellings would be stored on the schedule as typed.
 */
export function isValidScheduleTimezone(timeZone: string): boolean {
  if (!zoneSet) {
    zoneSet = new Set(getTimezones());
  }
  return zoneSet.has(timeZone);
}
