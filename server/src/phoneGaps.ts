import { Interval } from "./intervals";
import { parseIsoInstantMs } from "./time";
import { PhoneGapHistory } from "./types";

export interface PhoneGapEvidence {
  poweredOff: Interval[];
  offline: Interval[];
  running: Interval[];
  stops: { at: number; reason: "user" | "android" }[];
}

function periods(values: PhoneGapHistory["running"], clockOffsetSeconds: number): Interval[] | null {
  if (!Array.isArray(values)) return null;
  const intervals: Interval[] = [];
  for (const value of values) {
    const start = parseIsoInstantMs(value?.startedAt);
    const end = parseIsoInstantMs(value?.endedAt);
    if (start === null || end === null || end <= start) return null;
    intervals.push([start / 1000 + clockOffsetSeconds, end / 1000 + clockOffsetSeconds]);
  }
  return intervals;
}

export function parsePhoneGapHistory(history: PhoneGapHistory, clockOffsetSeconds: number): PhoneGapEvidence | null {
  if (!history || !Array.isArray(history.stops)) return null;
  const poweredOff = periods(history.poweredOff, clockOffsetSeconds);
  const offline = periods(history.offline, clockOffsetSeconds);
  const running = periods(history.running, clockOffsetSeconds);
  if (!poweredOff || !offline || !running) return null;
  const stops: PhoneGapEvidence["stops"] = [];
  for (const stop of history.stops) {
    const at = parseIsoInstantMs(stop?.timestamp);
    if (at === null || (stop.reason !== "user" && stop.reason !== "android")) return null;
    // Heartbeat Gap bounds are stored in whole seconds.
    stops.push({ at: Math.floor(at / 1000) + clockOffsetSeconds, reason: stop.reason });
  }
  return { poweredOff, offline, running, stops };
}
