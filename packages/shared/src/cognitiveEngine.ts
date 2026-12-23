import type { AppEvent, Category, CognitiveReport, DeviceType } from './types';
import {
  CONTEXT_DISTANCE,
  CROSS_DEVICE_MULTIPLIER,
  DAILY_DEBT_THRESHOLD,
  FOCUS_BUILD_THRESHOLD_MS,
  FOCUS_DEPTH_GAIN,
  FOCUS_DEPTH_MAX,
  HOURLY_DEBT_THRESHOLD,
  MIN_BREAK_MS,
  FIVE_MIN_MS,
  PICKUP_PENALTY,
  WM_BREAK_GAIN,
  WM_FLOOR,
  WM_FOCUS_GAIN,
  WM_INITIAL,
  WM_SWITCH_COST,
} from './constants';
import { decayResidue, applySwitch } from './residueDecay';
import { computeVelocityMultiplier } from './velocityMultiplier';
import { getLocalHour } from './dateUtils';

// ─── Working Memory helper ───────────────────────────────────────────────────
export function updateWorkingMemory(
  currentWM: number,
  switchCost: number,
  isBreak: boolean,
  isSustainedFocus: boolean
): number {
  let wm = currentWM;
  if (isBreak) wm += WM_BREAK_GAIN;
  if (isSustainedFocus) wm += WM_FOCUS_GAIN;
  if (switchCost > 0) wm -= switchCost * WM_SWITCH_COST;
  // Retain fractional costs across events; round only the final report.
  return Math.min(WM_INITIAL, Math.max(WM_FLOOR, wm));
}

// ─── Focus Depth helper ─────────────────────────────────────────────────────
export function updateFocusDepth(
  currentDepth: number,
  msSinceLastSwitch: number,
  category: Category
): number {
  if (category !== 'productive' && category !== 'tools') return 0;
  if (msSinceLastSwitch < FOCUS_BUILD_THRESHOLD_MS) return currentDepth;
  return Math.min(FOCUS_DEPTH_MAX, currentDepth + FOCUS_DEPTH_GAIN);
}

// ─── Main Cognitive Engine ──────────────────────────────────────────────────

/**
 * Run the full cognitive state machine over a day's worth of AppEvents.
 *
 * Events MUST be for a single day and single device.
 * Returns a CognitiveReport suitable for Firestore sync.
 */
export function calculateCognitiveDebt(events: AppEvent[]): CognitiveReport {
  if (events.length === 0) {
    return {
      cognitiveDebt: 0,
      cognitiveLoadPct: 0,
      wmCapacityRemaining: WM_INITIAL,
      residueAtEOD: 0,
      hourlyDebt: Array(24).fill(0) as number[],
      peakLoadHour: 0,
    };
  }

  // A duration-bearing observation advances the model to its measured end.
  // Never extrapolate a legacy idle marker, or reward polling/active rows.
  const observations = events.flatMap(event => {
    if (event.eventType === 'switch' || event.eventType === 'pickup') {
      return [{ event, at: event.timestamp }];
    }
    if ((event.eventType === 'break' && event.durationMs >= MIN_BREAK_MS) ||
        (event.eventType === 'active' && event.durationMs > 0)) {
      return [{ event, at: event.timestamp + event.durationMs }];
    }
    return [];
  }).sort((a, b) => a.at - b.at ||
    Number(b.event.eventType === 'break') - Number(a.event.eventType === 'break') ||
    (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0));

  let lastResidueTs = observations[0]?.at ?? 0;
  let residue = 0;
  let wm = WM_INITIAL;
  let lastCategory: Category | null = null;
  let lastDeviceType: DeviceType | null = null;
  let totalDebt = 0;
  const hourlyRaw = Array<number>(24).fill(0);
  const recentSwitchTs: number[] = [];

  for (const { event, at } of observations) {
    // One decay per elapsed interval, regardless of which event follows.
    residue = decayResidue(residue, at - lastResidueTs);
    lastResidueTs = at;

    if (event.eventType === 'switch') {
      const hour = getLocalHour(event.timestamp);
      const switchCost = lastCategory === null
        ? 1.0 : CONTEXT_DISTANCE[lastCategory]?.[event.category] ?? 1.0;
      const windowStart = event.timestamp - FIVE_MIN_MS;
      while (recentSwitchTs.length && recentSwitchTs[0]! < windowStart) recentSwitchTs.shift();
      recentSwitchTs.push(event.timestamp);
      const velocity = computeVelocityMultiplier(recentSwitchTs.length / 5);
      const deviceMult = lastDeviceType !== null && lastDeviceType !== event.deviceType
        ? CROSS_DEVICE_MULTIPLIER : 1;
      const cost = switchCost * velocity * deviceMult;
      residue = applySwitch(residue, 0, cost); // already decayed above
      wm = updateWorkingMemory(wm, cost, false, false);
      const debt = cost * (1 + residue);
      totalDebt += debt;
      hourlyRaw[hour]! += debt;
      lastCategory = event.category;
      lastDeviceType = event.deviceType;
    } else if (event.eventType === 'break') {
      wm = updateWorkingMemory(wm, 0, true, false);
      lastCategory = null;
      lastDeviceType = null;
      recentSwitchTs.length = 0;
    } else if (event.eventType === 'pickup') {
      const hour = getLocalHour(event.timestamp);
      const cost = PICKUP_PENALTY * (lastDeviceType === 'desktop' ? CROSS_DEVICE_MULTIPLIER : 1);
      totalDebt += cost;
      hourlyRaw[hour]! += cost;
      residue = applySwitch(residue, 0, cost);
    }
    // Active span: observation of time only; no switch or focus reward.
  }

  // ─── Normalise to 0-100 per hour ────────────────────────────────────────
  const hourlyDebt: number[] = hourlyRaw.map((raw) =>
    Math.min(100, Math.round((raw / HOURLY_DEBT_THRESHOLD) * 100))
  );

  // Peak hour = hour with highest normalised load
  const peakLoadHour = hourlyDebt.reduce(
    (maxIdx, val, idx, arr) => (val > (arr[maxIdx] ?? 0) ? idx : maxIdx),
    0
  );

  const cognitiveLoadPct = Math.min(
    100,
    Math.round((totalDebt / DAILY_DEBT_THRESHOLD) * 100)
  );

  return {
    cognitiveDebt: Math.round(totalDebt * 10) / 10,
    cognitiveLoadPct,
    wmCapacityRemaining: Math.round(wm),
    residueAtEOD: Math.round(residue * 1000) / 1000,
    hourlyDebt,
    peakLoadHour,
  };
}
