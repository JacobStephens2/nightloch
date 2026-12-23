export function formatEastern(epochSec: number, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...options }).format(new Date(epochSec * 1000));
}

// Accept ISO instants with up to nine fractional digits. Date.parse keeps milliseconds.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function parseIsoInstantMs(value: unknown): number | null {
  if (typeof value !== "string" || !ISO_INSTANT.test(value)) return null;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return null;
  // Date.parse can roll an impossible day into the following month.
  const day = value.slice(0, 10);
  const midnight = new Date(day + "T00:00:00Z").toISOString();
  return midnight.startsWith(day) ? instant : null;
}
