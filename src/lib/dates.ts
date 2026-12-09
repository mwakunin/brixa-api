/**
 * Business dates, computed in one place (CLAUDE.md rule 26).
 *
 * Service dates, bed-day dates, number-series periods and report days are
 * Kenyan calendar days. Kenya is UTC+3, so for the first three hours of each
 * Kenyan day UTC still reports yesterday: an invoice finalised at 01:00 on
 * 1 January would take the previous year's number if the year were read in
 * UTC.
 *
 * The zone is passed explicitly rather than read from TZ, because the
 * container sets `TZ=UTC` on purpose (the database is UTC). Only this
 * calendar question is local. Ported from school-saas-api's lib/dates.ts.
 */
export const BUSINESS_TIME_ZONE = "Africa/Nairobi";

const dayParts = new Intl.DateTimeFormat("en-US", {
  timeZone: BUSINESS_TIME_ZONE,
  // Pinned so the parts are Gregorian and written in Latin digits whatever the
  // host's defaults are.
  calendar: "gregory",
  numberingSystem: "latn",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * The Kenyan calendar day of `at`, as `YYYY-MM-DD`, the shape `date` columns
 * store and compare as strings.
 *
 * Assembled from typed parts rather than read off a formatted string: a
 * locale that silently falls back would print `11/3/2026`, which compares
 * wrongly against a date column instead of failing.
 */
export function businessDate(at: Date = new Date()): string {
  const parts = dayParts.formatToParts(at);
  const value = (type: string) => parts.find(p => p.type === type)?.value ?? "";

  return `${value("year")}-${value("month")}-${value("day")}`;
}

/** The Kenyan day `days` after (or before, if negative) `date`. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  // Not Date.UTC, which reads a year before 100 as 1900 and after.
  const shifted = new Date(0);
  shifted.setUTCFullYear(y, m - 1, d + days);
  return shifted.toISOString().slice(0, 10);
}

/**
 * The instant a Kenyan day begins: its midnight in Nairobi. Kenya has kept
 * UTC+3 without daylight saving since 1942, so the offset is fixed; the
 * tests check this against the zone database through `businessDate`.
 */
export function startOfBusinessDay(date: string): Date {
  return new Date(`${date}T00:00:00+03:00`);
}

/** Whole years from `dateOfBirth` (`YYYY-MM-DD`) to `today`, both Kenyan days. */
export function ageInYears(dateOfBirth: string, today: string = businessDate()): number {
  const [by, bm, bd] = dateOfBirth.split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  const hadBirthday = tm > bm || (tm === bm && td >= bd);
  return ty - by - (hadBirthday ? 0 : 1);
}

/**
 * A day as a file to load writes it, `2027-03-31`: one the calendar has, from
 * 1900 on. Earlier ones are a slip, and year 0000, which a date in the
 * calendar can still read as, is one the database refuses.
 */
export function isWrittenDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || text < "1900-01-01")
    return false;
  const day = new Date(`${text}T00:00:00Z`);
  // 2023-02-30 is read as 2 March, and 2023-13-01 not at all.
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text);
}

/**
 * The date of birth a stated age implies: today's Kenyan date, `years`
 * earlier. 29 February falls back to the 28th in a year without it.
 */
export function dateOfBirthForAge(years: number, today: string = businessDate()): string {
  const [ty, tm, td] = today.split("-").map(Number);
  const year = ty - years;
  const lastDay = new Date(Date.UTC(year, tm, 0)).getUTCDate();
  const day = Math.min(td, lastDay);
  return `${String(year).padStart(4, "0")}-${String(tm).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const printedParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: BUSINESS_TIME_ZONE,
  calendar: "gregory",
  numberingSystem: "latn",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const printedDayParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: BUSINESS_TIME_ZONE,
  calendar: "gregory",
  numberingSystem: "latn",
  year: "numeric",
  month: "short",
  day: "numeric",
});

/** A business date as printed on a document: `2026-11-04` → `4 Nov 2026`. */
export function printedDate(date: string): string {
  const parts = printedDayParts.formatToParts(startOfBusinessDay(date));
  const value = (type: string) => parts.find(p => p.type === type)?.value ?? "";

  return `${value("day")} ${value("month")} ${value("year")}`;
}

/** An age as printed on a document: "34 years", "8 months", "12 days". */
export function printedAge(dateOfBirth: string, today: string): string {
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  const years = ageInYears(dateOfBirth, today);
  if (years >= 1)
    return plural(years, "year");
  const [by, bm, bd] = dateOfBirth.split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  const months = (ty - by) * 12 + (tm - bm) - (td < bd ? 1 : 0);
  if (months >= 1)
    return plural(months, "month");
  return plural(Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(by, bm - 1, bd)) / 86_400_000), "day");
}

/**
 * `at` as printed on a document, in Kenyan time: `4 Nov 2026, 14:05`.
 * Assembled from parts for the same reason as `businessDate`: the layout must
 * not depend on how the host's ICU punctuates a locale.
 */
export function printedDateTime(at: Date): string {
  const parts = printedParts.formatToParts(at);
  const value = (type: string) => parts.find(p => p.type === type)?.value ?? "";

  return `${value("day")} ${value("month")} ${value("year")}, ${value("hour")}:${value("minute")}`;
}

const clockParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: BUSINESS_TIME_ZONE,
  numberingSystem: "latn",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** The Kenyan wall-clock time of `at`, as `HH:MM`, the shape a booked time compares as. */
export function businessTimeOfDay(at: Date = new Date()): string {
  const parts = clockParts.formatToParts(at);
  const value = (type: string) => parts.find(p => p.type === type)?.value ?? "";

  return `${value("hour")}:${value("minute")}`;
}

const weekdayParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: BUSINESS_TIME_ZONE,
  calendar: "gregory",
  weekday: "short",
});

/** A business date with its weekday, as a reminder says it: `2026-11-17` → `Tue 17 Nov 2026`. */
export function printedDayAndDate(date: string): string {
  const parts = weekdayParts.formatToParts(startOfBusinessDay(date));
  const weekday = parts.find(p => p.type === "weekday")?.value ?? "";

  return `${weekday} ${printedDate(date)}`;
}
