/** Local preview only. A receipt dates delivery, never the underlying action.
 * A poll can miss intermediate changes. Neither establishes user activity. */
export type LiveTransition =
  { sequence: number; fromMonoMs: number; toMonoMs: number } & (
    | { basis: 'poll-bracket'; kind: 'app-switch' | 'became-idle' | 'became-active' }
    | { basis: 'callback-receipt'; kind: 'tab-switch' | 'screen-on' | 'screen-off' | 'user-present' }
    | { basis: 'history-receipt'; kind: 'app-switch' }
  );

export interface LiveTransitionPage {
  version: 1;
  source: 'android' | 'macos' | 'windows';
  streamId: string;
  events: LiveTransition[];
}
export const MAX_LIVE_TRANSITIONS = 256;
export const LIVE_RETENTION_MS = 300_000;

function invalid(): never { throw new TypeError('Invalid transition preview'); }

function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length ||
      !keys.every(key => Object.prototype.hasOwnProperty.call(value, key))) return invalid();
  return value as Record<string, unknown>;
}

function tick(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
}

/** Replace the prior preview. A trimmed prefix can start at any positive sequence. */
export function parseLiveTransitions(value: unknown): LiveTransitionPage {
  const { version, source, streamId, events } = fields(value, ['version', 'source', 'streamId', 'events']);
  if (version !== 1 || (source !== 'macos' && source !== 'windows' && source !== 'android') ||
      typeof streamId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(streamId) ||
      !Array.isArray(events) || events.length > MAX_LIVE_TRANSITIONS) return invalid();

  const result: LiveTransition[] = [];
  for (const raw of events) {
    const e = fields(raw, ['sequence', 'kind', 'basis', 'fromMonoMs', 'toMonoMs']);
    const sequence = tick(e.sequence), fromMonoMs = tick(e.fromMonoMs), toMonoMs = tick(e.toMonoMs);
    const previous = result[result.length - 1];
    if (!sequence || fromMonoMs > toMonoMs || (previous &&
        (sequence !== previous.sequence + 1 || previous.toMonoMs > toMonoMs ||
          toMonoMs - result[0]!.toMonoMs > LIVE_RETENTION_MS))) return invalid();
    const { kind, basis } = e;
    const width = toMonoMs - fromMonoMs;
    const times = { sequence, fromMonoMs, toMonoMs };
    if (source === 'android') {
      if (width > 1) return invalid();
      if (basis === 'history-receipt' && kind === 'app-switch') result.push({ ...times, kind, basis });
      else if (basis === 'callback-receipt' && (kind === 'screen-on' || kind === 'screen-off' || kind === 'user-present')) {
        result.push({ ...times, kind, basis });
      } else return invalid();
    } else if (basis === 'poll-bracket' && width <= 15_001 &&
        (kind === 'app-switch' || kind === 'became-idle' || kind === 'became-active')) {
      result.push({ ...times, kind, basis });
    } else if (basis === 'callback-receipt' && kind === 'tab-switch' && width <= 2_001) {
      result.push({ ...times, kind, basis });
    } else return invalid();
  }
  return { version, source, streamId, events: result };
}
