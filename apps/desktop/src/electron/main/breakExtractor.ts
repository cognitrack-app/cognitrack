import type { BreakEvent } from '@cognitrack/shared';
import { MIN_BREAK_MS } from '@cognitrack/shared';
import type { DesktopRawEvent } from './sqliteStore';

export interface ObservedBreak { start: number; end: number }

/** Only adjacent, positively measured idle spans are evidence of inactivity.
 * A legacy idle marker, paused tracker, sleep, lock or missing sample cannot
 * establish a break duration. Keep the existing five-minute minimum.
 */
export function getObservedBreaks(events: DesktopRawEvent[]): ObservedBreak[] {
  const spans: ObservedBreak[] = [];
  for (const event of events) {
    if (event.eventType !== 'idle-span' || event.durationMs <= 0) continue;
    const start = event.timestamp, end = start + event.durationMs;
    const last = spans.at(-1);
    if (last && last.end === start) last.end = end;
    else spans.push({ start, end });
  }
  return spans.filter(span => span.end - span.start >= MIN_BREAK_MS);
}

export function extractBreakEvents(events: DesktopRawEvent[], hourlyDebtPct: number[]): BreakEvent[] {
  return getObservedBreaks(events).map(({ start, end }) => {
    const debtBefore = hourlyDebtPct[new Date(start).getHours()] ?? 0;
    const debtAfter = hourlyDebtPct[new Date(end - 1).getHours()] ?? 0;
    const recovered = Math.max(0, debtBefore - debtAfter);
    return {
      start_time: new Date(start).toISOString(), end_time: new Date(end).toISOString(),
      // OS inactivity does not prove a deliberate break or sleep.
      activity_type: 'IDLE',
      duration_minutes: (end - start) / 60_000,
      debt_before: debtBefore, debt_after: debtAfter,
      pts_recovered: Math.round(recovered * 10) / 10,
      efficiency_pct: debtBefore > 0 ? Math.min(100, Math.round(recovered / debtBefore * 100)) : 0,
    };
  });
}
