export function formatEastern(epochSec: number, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...options }).format(new Date(epochSec * 1000));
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
