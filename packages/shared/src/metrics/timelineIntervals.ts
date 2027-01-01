import type { ActivitySpan, TimelineWindow } from './activityTimeline';

export const order = (a: TimelineWindow, b: TimelineWindow): number => a.startMs - b.startMs || a.endMs - b.endMs;
export function duration(intervals: TimelineWindow[]): number {
  return intervals.reduce((sum, i) => sum + i.endMs - i.startMs, 0);
}

export function union(intervals: TimelineWindow[]): TimelineWindow[] {
  const result: TimelineWindow[] = [];
  for (const x of [...intervals].sort(order)) {
    const last = result[result.length - 1];
    if (last && x.startMs <= last.endMs) last.endMs = Math.max(last.endMs, x.endMs);
    else result.push({ ...x });
  }
  return result;
}
export function intersect(a: TimelineWindow[], b: TimelineWindow[]): TimelineWindow[] {
  const result: TimelineWindow[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const left = a[i]!, right = b[j]!;
    const startMs = Math.max(left.startMs, right.startMs), endMs = Math.min(left.endMs, right.endMs);
    if (endMs > startMs) result.push({ startMs, endMs });
    if (left.endMs <= right.endMs) i++;
    else j++;
  }
  return result;
}
export function bound(spans: ActivitySpan[], w: TimelineWindow, uncertainty: number, upper: boolean): TimelineWindow[] {
  const shift = upper ? -uncertainty : uncertainty;
  return union(spans.flatMap(s => {
    const startMs = Math.max(w.startMs, s.startMs + shift), endMs = Math.min(w.endMs, s.endMs - shift);
    return endMs > startMs ? [{ startMs, endMs }] : [];
  }));
}
