/** [start, end) in epoch seconds. */
export type Interval = [number, number];

/** The parts inside `within`, keeping each observed stretch distinct. */
export function intersections(intervals: Interval[], within: Interval): Interval[] {
  return intervals
    .map(([s, e]): Interval => [Math.max(s, within[0]), Math.min(e, within[1])])
    .filter(([s, e]) => e > s);
}

/** The parts of `intervals` inside `within`, merged so nothing overlaps. */
export function clip(intervals: Interval[], within: Interval): Interval[] {
  const sorted = intersections(intervals, within).sort((a, b) => a[0] - b[0]);
  const merged: Interval[] = [];
  for (const [s, e] of sorted) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

/** What's left of `from` after removing `remove`. */
export function subtract(from: Interval[], remove: Interval[]): Interval[] {
  return remove.reduce<Interval[]>(
    (left, [rs, re]) =>
      left.flatMap(([s, e]) =>
        ([[s, Math.min(e, rs)], [Math.max(s, re), e]] as Interval[]).filter(([a, b]) => b > a)
      ),
    from
  );
}

export function totalSeconds(intervals: Interval[]): number {
  return intervals.reduce((sum, [s, e]) => sum + e - s, 0);
}
