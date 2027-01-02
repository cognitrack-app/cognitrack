/**
 * Measurement runtime lifecycle state machine (Phase 5C.1).
 *
 * Pure, deterministic, and total over the documented transition table. The
 * coordinator in measurementRuntime.ts owns every side effect; this module
 * only decides which state an event may move the runtime to and whether the
 * event is legal at all. No metric calculation, no I/O, no platform imports.
 *
 * The contract mirrors `__tests__/fixtures/measurement-runtime-v1.json`
 * byte-for-byte across cognitrack and cognitrack-mobile.
 */

export type RuntimeState =
  | 'disabled'
  | 'initializing'
  | 'waiting-for-permission'
  | 'calibrating'
  | 'running'
  | 'degraded'
  | 'suspended'
  | 'stopping';

export type RuntimeEventType =
  | 'start'
  | 'init-succeeded'
  | 'init-failed'
  | 'permission-granted'
  | 'permission-lost'
  | 'clock-ready'
  | 'clock-unavailable'
  | 'clock-invalidated'
  | 'degrade'
  | 'recovered'
  | 'suspend'
  | 'resume'
  | 'stop'
  | 'stopped';

export interface RuntimeEvent {
  type: RuntimeEventType;
  /** Required vocabulary token for degrade/suspend/stop; ignored otherwise. */
  reason?: string;
}

export type DegradeReason =
  | 'clock-unavailable'
  | 'network-unavailable'
  | 'storage-busy'
  | 'storage-full'
  | 'peer-unavailable'
  | 'encryption-invalid';

export type SuspendReason = 'device-sleep';

export type StopReason =
  | 'shutdown'
  | 'logout'
  | 'account-switch'
  | 'feature-disabled'
  | 'error';

export type StateReason =
  | 'init-no-account'
  | 'init-storage-failed'
  | 'init-error'
  | 'waiting-permission'
  | 'permission-granted'
  | 'permission-lost'
  | 'calibrating'
  | 'running'
  | 'degraded-clock-unavailable'
  | 'degraded-network-unavailable'
  | 'degraded-storage-busy'
  | 'degraded-storage-full'
  | 'degraded-peer-unavailable'
  | 'degraded-encryption-invalid'
  | 'suspended-device-sleep'
  | 'suspended-clock-invalidated'
  | 'resumed-recalibrating'
  | 'stop-shutdown'
  | 'stop-logout'
  | 'stop-account-switch'
  | 'stop-feature-disabled'
  | 'stop-error'
  | 'disabled';

export const RUNTIME_STATES: readonly RuntimeState[] = [
  'disabled',
  'initializing',
  'waiting-for-permission',
  'calibrating',
  'running',
  'degraded',
  'suspended',
  'stopping',
] as const;

export const RUNTIME_EVENT_TYPES: readonly RuntimeEventType[] = [
  'start',
  'init-succeeded',
  'init-failed',
  'permission-granted',
  'permission-lost',
  'clock-ready',
  'clock-unavailable',
  'clock-invalidated',
  'degrade',
  'recovered',
  'suspend',
  'resume',
  'stop',
  'stopped',
] as const;

export const DEGRADE_REASONS: readonly DegradeReason[] = [
  'clock-unavailable',
  'network-unavailable',
  'storage-busy',
  'storage-full',
  'peer-unavailable',
  'encryption-invalid',
] as const;

export const SUSPEND_REASONS: readonly SuspendReason[] = ['device-sleep'] as const;

export const STOP_REASONS: readonly StopReason[] = [
  'shutdown',
  'logout',
  'account-switch',
  'feature-disabled',
  'error',
] as const;

export const STATE_REASONS: readonly StateReason[] = [
  'init-no-account',
  'init-storage-failed',
  'init-error',
  'waiting-permission',
  'permission-granted',
  'permission-lost',
  'calibrating',
  'running',
  'degraded-clock-unavailable',
  'degraded-network-unavailable',
  'degraded-storage-busy',
  'degraded-storage-full',
  'degraded-peer-unavailable',
  'degraded-encryption-invalid',
  'suspended-device-sleep',
  'suspended-clock-invalidated',
  'resumed-recalibrating',
  'stop-shutdown',
  'stop-logout',
  'stop-account-switch',
  'stop-feature-disabled',
  'stop-error',
  'disabled',
] as const;

/** States that may be recorded as the stable state a degradation returns to. */
export const STABLE_STATES: readonly RuntimeState[] = [
  'waiting-for-permission',
  'calibrating',
  'running',
] as const;

export interface RuntimeTransition {
  from: RuntimeState;
  event: RuntimeEventType;
  /** `'previous-stable'` resolves to the state recorded before degradation. */
  to: RuntimeState | 'previous-stable';
}

/**
 * The complete, explicit transition table. Every legal (state, event) pair is
 * listed; every pair not listed is rejected. `stop` is legal from every state
 * so account retirement and shutdown are supported everywhere.
 */
export const RUNTIME_TRANSITIONS: readonly RuntimeTransition[] = [
  { from: 'disabled', event: 'start', to: 'initializing' },
  { from: 'disabled', event: 'stop', to: 'disabled' },
  { from: 'initializing', event: 'init-succeeded', to: 'waiting-for-permission' },
  { from: 'initializing', event: 'init-failed', to: 'disabled' },
  { from: 'initializing', event: 'stop', to: 'stopping' },
  { from: 'waiting-for-permission', event: 'permission-granted', to: 'calibrating' },
  { from: 'waiting-for-permission', event: 'permission-lost', to: 'waiting-for-permission' },
  { from: 'waiting-for-permission', event: 'stop', to: 'stopping' },
  { from: 'calibrating', event: 'clock-ready', to: 'running' },
  { from: 'calibrating', event: 'clock-unavailable', to: 'degraded' },
  { from: 'calibrating', event: 'clock-invalidated', to: 'suspended' },
  { from: 'calibrating', event: 'suspend', to: 'suspended' },
  { from: 'calibrating', event: 'permission-lost', to: 'waiting-for-permission' },
  { from: 'calibrating', event: 'stop', to: 'stopping' },
  { from: 'running', event: 'suspend', to: 'suspended' },
  { from: 'running', event: 'clock-invalidated', to: 'suspended' },
  { from: 'running', event: 'degrade', to: 'degraded' },
  { from: 'running', event: 'permission-lost', to: 'waiting-for-permission' },
  { from: 'running', event: 'stop', to: 'stopping' },
  { from: 'degraded', event: 'recovered', to: 'previous-stable' },
  { from: 'degraded', event: 'degrade', to: 'degraded' },
  { from: 'degraded', event: 'clock-ready', to: 'previous-stable' },
  { from: 'degraded', event: 'clock-invalidated', to: 'suspended' },
  { from: 'degraded', event: 'permission-lost', to: 'waiting-for-permission' },
  { from: 'degraded', event: 'suspend', to: 'suspended' },
  { from: 'degraded', event: 'stop', to: 'stopping' },
  { from: 'suspended', event: 'resume', to: 'calibrating' },
  { from: 'suspended', event: 'clock-invalidated', to: 'suspended' },
  { from: 'suspended', event: 'permission-lost', to: 'waiting-for-permission' },
  { from: 'suspended', event: 'stop', to: 'stopping' },
  { from: 'stopping', event: 'stopped', to: 'disabled' },
  { from: 'stopping', event: 'start', to: 'stopping' },
  { from: 'stopping', event: 'stop', to: 'stopping' },
] as const;

const REASON_REQUIRED: ReadonlySet<RuntimeEventType> = new Set<RuntimeEventType>([
  'degrade',
  'suspend',
  'stop',
]);

const REASON_VOCABULARY: Partial<Record<RuntimeEventType, readonly string[]>> = {
  degrade: DEGRADE_REASONS,
  suspend: SUSPEND_REASONS,
  stop: STOP_REASONS,
};

export interface RuntimeTransitionOutcome {
  allowed: boolean;
  /** Null when the event is not legal for the current state. */
  next: RuntimeState | null;
  /** True when `next` was resolved from the recorded stable-before-degraded state. */
  resolvedStable: boolean;
}

const TABLE = new Map<string, RuntimeState | 'previous-stable'>();
for (const t of RUNTIME_TRANSITIONS) {
  TABLE.set(`${t.from}\u0000${t.event}`, t.to);
}

function vocabularyAccepts(event: RuntimeEvent): boolean {
  if (!REASON_REQUIRED.has(event.type)) return true;
  const vocabulary = REASON_VOCABULARY[event.type];
  return typeof event.reason === 'string' && !!vocabulary && vocabulary.includes(event.reason);
}

/**
 * Pure transition resolver. `stableBeforeDegraded` is only consulted for
 * `previous-stable` targets; when it is missing or non-stable the resolver
 * fails closed to `calibrating` (the safest re-verification state).
 */
export function transitionRuntimeState(
  current: RuntimeState,
  event: RuntimeEvent,
  stableBeforeDegraded: RuntimeState | null,
): RuntimeTransitionOutcome {
  if (!RUNTIME_STATES.includes(current)) {
    return { allowed: false, next: null, resolvedStable: false };
  }
  if (!RUNTIME_EVENT_TYPES.includes(event.type) || !vocabularyAccepts(event)) {
    return { allowed: false, next: null, resolvedStable: false };
  }
  const target = TABLE.get(`${current}\u0000${event.type}`);
  if (target === undefined) {
    return { allowed: false, next: null, resolvedStable: false };
  }
  if (target !== 'previous-stable') {
    return { allowed: true, next: target, resolvedStable: false };
  }
  const resolved =
    stableBeforeDegraded !== null && STABLE_STATES.includes(stableBeforeDegraded)
      ? stableBeforeDegraded
      : 'calibrating';
  return { allowed: true, next: resolved, resolvedStable: true };
}

/** StateReason produced when entering a state through an event, or null. */
export function stateReasonFor(
  next: RuntimeState,
  event: RuntimeEvent,
): StateReason | null {
  switch (event.type) {
    case 'start':
      return next === 'initializing' ? null : null;
    case 'init-failed':
      return null; // set by the coordinator with a concrete init reason token
    case 'permission-granted':
      return 'permission-granted';
    case 'permission-lost':
      return 'permission-lost';
    case 'clock-ready':
      return 'running';
    case 'clock-unavailable':
      return 'degraded-clock-unavailable';
    case 'clock-invalidated':
      return next === 'suspended' ? 'suspended-clock-invalidated' : 'calibrating';
    case 'degrade':
      return `degraded-${event.reason}` as StateReason;
    case 'recovered':
      return next === 'running' ? 'running' : next === 'calibrating' ? 'calibrating' : null;
    case 'suspend':
      return 'suspended-device-sleep';
    case 'resume':
      return 'resumed-recalibrating';
    case 'stop':
      return `stop-${event.reason}` as StateReason;
    case 'stopped':
      return 'disabled';
    case 'init-succeeded':
      return 'waiting-permission';
    default:
      return null;
  }
}