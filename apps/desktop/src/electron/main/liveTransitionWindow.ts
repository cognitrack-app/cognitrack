import { randomUUID } from 'node:crypto';
import { LIVE_RETENTION_MS, MAX_LIVE_TRANSITIONS, parseLiveTransitions,
  type LiveTransition, type LiveTransitionPage } from '@cognitrack/shared';

type Change = 'app-switch' | 'became-active' | 'became-idle' | 'tab-switch';

/** Private to one tracker. Never retain app identities or browser identifiers. */
export class LiveTransitionWindow {
  private streamId: string | null = null;
  private sequence = 0;
  private events: LiveTransition[] = [];
  private last: { wall: number; mono: number } | null = null;

  constructor(private readonly platform: NodeJS.Platform) {}

  clear(): void {
    this.streamId = null;
    this.sequence = 0;
    this.events = [];
    this.last = null;
  }

  advance(wall: number, mono: number): boolean {
    const prev = this.last;
    if (!Number.isSafeInteger(wall) || !Number.isSafeInteger(Math.ceil(mono)) || mono < 0 ||
        (prev && (mono < prev.mono || wall < prev.wall ||
          Math.abs((wall - prev.wall) - (mono - prev.mono)) > 1_000))) {
      this.clear();
      return false;
    }
    this.last = { wall, mono };
    while (this.events.length && this.events[0]!.toMonoMs < Math.ceil(mono) - LIVE_RETENTION_MS) {
      this.events.shift();
    }
    return true;
  }

  record(kind: Change, start: number, end: number, wall: number): void {
    if (!this.advance(wall, end)) return;
    if (!Number.isFinite(start) || start < 0 || start > end ||
        end - start > (kind === 'tab-switch' ? 2_000 : 15_000)) {
      this.clear();
      return;
    }
    const times = { sequence: ++this.sequence, fromMonoMs: Math.floor(start), toMonoMs: Math.ceil(end) };
    this.events.push(kind === 'tab-switch' ? { ...times, kind, basis: 'callback-receipt' }
      : { ...times, kind, basis: 'poll-bracket' });
    if (this.events.length > MAX_LIVE_TRANSITIONS) this.events.shift();
  }

  read(wall: number, mono: number): LiveTransitionPage | null {
    if ((this.platform !== 'win32' && this.platform !== 'darwin') || !this.advance(wall, mono) ||
        !this.events.length) return null;
    this.streamId ??= randomUUID();
    return parseLiveTransitions({ version: 1, source: this.platform === 'win32' ? 'windows' : 'macos',
      streamId: this.streamId, events: this.events });
  }
}
