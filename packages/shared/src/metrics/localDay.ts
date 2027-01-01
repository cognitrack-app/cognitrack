import type { TimelineWindow } from './activityTimeline';

const DAY = 86_400_000;

/** Find the first instant of the requested civil date and the next date.
 * Searching date labels handles midnight jumps and fractional offsets without
 * assuming that a civil day has 24 hours or using the host's default zone. */
export function localDayWindow(date: string, timeZone: string): TimelineWindow {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      typeof timeZone !== 'string' || timeZone.length > 128 ||
      !/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(timeZone)) {
    throw new Error('Invalid local day');
  }
  const nominal = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(nominal) || nominal < 0 || new Date(nominal).toISOString().slice(0, 10) !== date) {
    throw new Error('Invalid calendar date');
  }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', calendar: 'gregory', numberingSystem: 'latn',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  // ICU accepts arbitrary case. Keep canonical spellings consistent with
  // the case-sensitive mobile database while allowing IANA link aliases.
  const resolved = formatter.resolvedOptions().timeZone;
  if (resolved.toLowerCase() === timeZone.toLowerCase() && resolved !== timeZone) {
    throw new Error('Invalid time zone casing');
  }
  // Encode the local wall clock on a linear scale for comparison to midnight.
  // Offset probes and midnight thresholds are always on whole seconds.
  const wall = (ms: number) => {
    const parts = formatter.formatToParts(ms);
    const field = (name: string) => Number(parts.find(p => p.type === name)!.value);
    return Date.UTC(field('year'), field('month') - 1, field('day'), field('hour'), field('minute'), field('second'));
  };
  const left = nominal - DAY, right = nominal + 2 * DAY;
  const before = wall(left) - left, after = wall(right) - right;
  function boundary(midnight: number) {
    // A rollback *past* midnight can split a date into two disjoint pieces.
    // Repeating the midnight hour without crossing dates is still contiguous.
    const crosses = (t: number) => wall(t - 1) < midnight && wall(t) >= midnight;
    if (crosses(midnight - before)) {
      if (before > after && crosses(midnight - after)) throw new Error('Disjoint civil day');
      return midnight - before;
    }
    if (crosses(midnight - after)) return midnight - after;
    // A forward jump may skip midnight. Locate the first representable instant.
    let lo = left, hi = right;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (wall(mid) < midnight) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  const startMs = boundary(nominal), endMs = boundary(nominal + DAY);
  if (startMs < 0 || endMs > 253402300799999 || endMs <= startMs || endMs - startMs > 26 * 3600000) {
    throw new Error('Skipped or unsupported civil day');
  }
  return { startMs, endMs };
}
