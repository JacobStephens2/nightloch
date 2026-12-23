import { Interval } from "./intervals";
import { parseIsoInstant } from "./time";
import { PhoneGapHistory } from "./types";

export interface PhoneGapEvidence {
  poweredOff: Interval[];
  offline: Interval[];
  running: Interval[];
  stops: { at: number; reason: "user" | "android" }[];
}

function periods(values: PhoneGapHistory["running"]): Interval[] | null {
  if (!Array.isArray(values)) return null;
  const intervals: Interval[] = [];
  for (const value of values) {
    const start = parseIsoInstant(value?.startedAt)?.epochMs;
    const end = parseIsoInstant(value?.endedAt)?.epochMs;
    if (start === undefined || end === undefined || end <= start) return null;
    intervals.push([start / 1000, end / 1000]);
  }
  return intervals;
}

export function parsePhoneGapHistory(history: PhoneGapHistory): PhoneGapEvidence | null {
  if (!history || !Array.isArray(history.stops)) return null;
  const poweredOff = periods(history.poweredOff);
  const offline = periods(history.offline);
  const running = periods(history.running);
  if (!poweredOff || !offline || !running) return null;
  const stops: PhoneGapEvidence["stops"] = [];
  for (const stop of history.stops) {
    const at = parseIsoInstant(stop?.timestamp)?.epochMs;
    if (at === undefined || (stop.reason !== "user" && stop.reason !== "android")) return null;
    // Heartbeat Gap bounds are stored in whole seconds.
    stops.push({ at: Math.floor(at / 1000), reason: stop.reason });
  }
  return { poweredOff, offline, running, stops };
}
