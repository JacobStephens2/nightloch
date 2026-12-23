export function formatEastern(epochSec: number, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...options }).format(new Date(epochSec * 1000));
}

// Accept ISO instants with up to nine fractional digits. Date.parse keeps milliseconds.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.(\d{1,9}))?(?:Z|[+-]\d{2}:\d{2})$/;

export function parseIsoInstant(value: unknown): { epochMs: number; submillisecondNs: number } | null {
  const match = typeof value === "string" ? ISO_INSTANT.exec(value) : null;
  if (!match) return null;
  const epochMs = Date.parse(match[0]);
  if (!Number.isFinite(epochMs)) return null;
  // Date.parse can roll an impossible day into the following month.
  const day = match[0].slice(0, 10);
  const midnight = new Date(day + "T00:00:00Z").toISOString();
  if (!midnight.startsWith(day)) return null;
  const submillisecondNs = Number((match[1] ?? "").padEnd(9, "0").slice(3));
  return { epochMs, submillisecondNs };
}

export function formatAppChangeTime(epochMs: number, timeExact: boolean): string {
  const options: Intl.DateTimeFormatOptions = {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "short",
  };
  if (timeExact && epochMs % 60_000 !== 0) options.second = "2-digit";
  if (timeExact && epochMs % 1000 !== 0) options.fractionalSecondDigits = 3;
  return formatEastern(epochMs / 1000, options);
}
