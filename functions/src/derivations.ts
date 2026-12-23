/**
 * derivations.ts
 *
 * Pure functions that transform raw SessionDocuments + UserConfig into
 * DerivedDayMetrics — the intended canonical server read model. Client adoption is a subsequent module.
 *
 * Called from mergeAgentData (real-time) and weeklyRollup (batch).
 * No Firestore imports here — this is pure computation.
 *
 * Version 4b.1: starts with validated source snapshots, never cached aggregates.
 */

import type {
  SessionDocument,
  UserConfig,
  DerivedDayMetrics,
  SwitchBreach,
  DebtArcAnnotation,
} from '@cognitrack/shared';

import { resolveSessionBreakEvents } from '@cognitrack/shared';
import { previousDate, recordedBreakMinutes, summarizeDay } from './daySources';

// ─── Helpers ───────────────────────────────────────────────────────────────────

function avgArr(arr: number[]): number {
  if (arr.length === 0) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function computeDerivedDayMetrics(
  rawToday: SessionDocument,
  previousSessions: SessionDocument[],
  config: UserConfig,
  sourceReceivedAt: string | null = null,
): DerivedDayMetrics {
  const summary = summarizeDay(rawToday);
  const { session: today, p, desktops, sources, hourlyZone, hourlyLoad: combinedHourlyLoad,
    hourlySwitches: combinedVelocityHourly, phoneHourly, desktopHourly } = summary;
  // Never substitute a later day or a seventh available row for a calendar day.
  const allHistory = Array.from({ length: 29 }, (_, i) => {
    const raw = previousSessions.find(s => s.date === previousDate(today.date, i + 1));
    return raw ? summarizeDay(raw) : null;
  });
  const history = allHistory.slice(0, 7);
  const observed = history.filter((s): s is NonNullable<typeof s> => !!s && s.sources.length > 0);
  // A changed installation set or timezone is not like-for-like history.
  const signature = (s: typeof summary) => JSON.stringify(s.sources.map(d =>
    [d.platform, d.deviceId, d.timezone]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
  const sameSources = (s: typeof summary | null | undefined): s is typeof summary =>
    !!s && sources.length > 0 && signature(s) === signature(summary);
  const comparable = observed.filter(sameSources);
  const samePhone = (s: typeof summary | null | undefined) => !!p && !!s?.p &&
    p.deviceId === s.p.deviceId && p.platform === s.p.platform && p.timezone === s.p.timezone;
  const historyDaily = [
    ...allHistory.map((h, i) => ({ date: previousDate(today.date, i + 1),
      load_pct: h?.sources.length ? h.combinedLoad : null })).reverse(),
    { date: today.date, load_pct: sources.length ? summary.combinedLoad : null },
  ];
  const combinedSwitchesTotal = summary.phoneSwitches + summary.desktopSwitches;
  const combinedSwitchVelocityPeak = summary.peakVelocity;
  const combinedVelocityPeakPerHour = combinedSwitchVelocityPeak * 60;
  const critThreshold = Number.isFinite(config.switch_critical_threshold) && config.switch_critical_threshold > 0
    ? config.switch_critical_threshold : 80;
  const baseline = Number.isFinite(config.switch_baseline) && config.switch_baseline >= 0
    ? config.switch_baseline : 40;
  const debtScore = summary.combinedLoad;
  const debtPoints = summary.debtPoints;

  // ── Carryover from overnight (written by dailyReset Cloud Function) ──────
  // If the user didn't fully recover yesterday, carry that deficit into
  // today's opening debt so projections accumulate correctly.
  const carryoverDebt = Number.isFinite(today.carryover_debt_pts) ? Math.max(0, today.carryover_debt_pts!) : 0;
  const carryoverResidue = Number.isFinite(today.carryover_residue) ? clamp(today.carryover_residue!, 0, 100) : 0;

  // Add carryover to the debt point total (not the %-score — that would
  // double-count, since the session's cognitiveLoadPct already reflects
  // today's events only)
  const debtPointsWithCarryover = debtPoints + carryoverDebt;

  const debtCritical = Number.isFinite(config.cognitive_debt_critical_threshold)
    ? clamp(config.cognitive_debt_critical_threshold, 1, 100) : 70;
  const debtSeverity =
    debtScore >= debtCritical ? 'CRITICAL'
    : debtScore >= 65 ? 'HIGH'
    : debtScore >= 45 ? 'MEDIUM'
    : 'LOW';

  // Peak derives from the same supported hourly series; no peak on an all-zero day.
  const peakHour = combinedHourlyLoad.some(v => v > 0)
    ? combinedHourlyLoad.indexOf(Math.max(...combinedHourlyLoad)) : null;
  const history6h = peakHour === null ? [] : combinedHourlyLoad.slice(Math.max(0, peakHour - 5), peakHour + 1);
  if (peakHour !== null) while (history6h.length < 6) history6h.unshift(0);

  const sameLastWeek = history[6];
  const sameLastWeekDebt = sameSources(sameLastWeek) ? sameLastWeek.combinedLoad : null;
  const wowDebt = sources.length && sameLastWeekDebt ? Math.round((debtScore - sameLastWeekDebt) / sameLastWeekDebt * 100) : 0;

  // ── Context Switch Breaches ────────────────────────────────────────────────
  const breaches: SwitchBreach[] = combinedVelocityHourly.map((vel, hour) => ({
    hour,
    velocity: vel,
    is_breach: vel > critThreshold,
  }));
  const breachCount = breaches.filter(b => b.is_breach).length;

  // CRITICAL-2 FIX: compare in switches/hr — combinedVelocityPeakPerHour is
  // already converted above. critThreshold and baseline are switches/hr per UserConfig.
  const volatility =
    combinedVelocityPeakPerHour > critThreshold ? 'HIGH_VOLATILITY'
    : combinedVelocityPeakPerHour > baseline * 1.5 ? 'ELEVATED'
    : 'NORMAL';

  // ── Screen Time ────────────────────────────────────────────────────────────
  const screenTimeHours = p?.totalScreenTime ?? 0;
  const yesterdayST = samePhone(history[0]) ? history[0]?.p?.totalScreenTime : undefined;
  const stPctChange = p && yesterdayST ? Math.round((screenTimeHours - yesterdayST) / yesterdayST * 100) : 0;

  // ── Device Pickups ─────────────────────────────────────────────────────────
  const pickups = p?.totalPickups ?? 0;
  const last7Pickups = observed.flatMap(s => samePhone(s) && s.p ? [s.p.totalPickups] : []);
  const avgPickups = avgArr(last7Pickups);
  const pickupsVsAvg = !p || !last7Pickups.length ? 'Unavailable'
    : pickups < avgPickups * 0.8 ? 'Below avg'
    : pickups > avgPickups * 1.2 ? 'Above avg' : 'Average';

  // ── Attention Residue ──────────────────────────────────────────────────────
  const combinedResidue = summary.residue;
  const residuePct = Math.round(combinedResidue * 100);

  // Adjust residue: carryoverResidue is the overnight remnant in %.
  // Blend it into combinedResidue so the residueLevel enum reflects it.
  const blendedResiduePct = Math.min(100, residuePct + carryoverResidue);

  const residueLevel =
    blendedResiduePct >= 70 ? 'SEVERE'
    : blendedResiduePct >= 45 ? 'HIGH'
    : blendedResiduePct >= 20 ? 'MODERATE'
    : 'LOW';

  const residueTrend7d = comparable.map(s => Math.round(s.residue * 100));

  const residueBaseline = avgArr(residueTrend7d) / 100;
  const residueDelta = Math.round((combinedResidue - residueBaseline) * 100);

  // ── Working Memory ─────────────────────────────────────────────────────────
  const wmStrain = 100 - summary.wmCapacity;

  const wmDecay =
    wmStrain >= 70 ? 'SEVERE'
    : wmStrain >= 45 ? 'MODERATE'
    : 'NORMAL';

  // Unitless modeled index, not a measured frequency or neural signal.
  const neuralNoise = Math.round(
    clamp(combinedVelocityPeakPerHour / (critThreshold * 1.5), 0, 1) * 20 * 10
  ) / 10;

  // ── Focus Blocks ───────────────────────────────────────────────────────────
  // Device-minutes, not union minutes: phone productive estimate + already
  // focused desktop hours. Never multiply an already-focused duration again.
  const totalFocusMin = summary.focusMinutes;
  const avgLast7DaysFocus = avgArr(comparable.map(s => s.focusMinutes));
  const focusWoW = !sources.length || avgLast7DaysFocus === 0 ? 0
    : Math.round(((totalFocusMin - avgLast7DaysFocus) / avgLast7DaysFocus) * 100);
  const last7PeakHours = comparable.flatMap(s => s.hourlyZone === hourlyZone && s.hourlyLoad.some(v => v > 0)
    ? [s.hourlyLoad.indexOf(Math.max(...s.hourlyLoad))] : []);
  const avgPeakHour = Math.round(avgArr(last7PeakHours));
  const peakVsAvg = peakHour === null || !last7PeakHours.length ? 'Unavailable'
    : peakHour > avgPeakHour + 1 ? 'Later than avg'
    : peakHour < avgPeakHour - 1 ? 'Earlier than avg' : 'On average';

  // ── Recovery ───────────────────────────────────────────────────────────────
  const allBreaks = resolveSessionBreakEvents(today);
  const verifiedBreakMinutes = recordedBreakMinutes(allBreaks);
  const recoveryMinutes = verifiedBreakMinutes;
  const recoveryHours = recoveryMinutes / 60;

  // Recovery coefficient by period: 1 - avg_load = recovery quality
  const coeff = {
    morning:   hourlyZone ? Math.round((1 - avgArr(combinedHourlyLoad.slice(6, 12)) / 100) * 100) : 0,
    noon:      hourlyZone ? Math.round((1 - avgArr(combinedHourlyLoad.slice(12, 14)) / 100) * 100) : 0,
    afternoon: hourlyZone ? Math.round((1 - avgArr(combinedHourlyLoad.slice(14, 18)) / 100) * 100) : 0,
    evening:   hourlyZone ? Math.round((1 - avgArr(combinedHourlyLoad.slice(18, 22)) / 100) * 100) : 0,
  };

  // Recovery WoW label — compares against last 7 sessions' verified break minutes
  const last7RecoveryMin = history.flatMap(s => {
    if (!s) return [];
    const events = resolveSessionBreakEvents(s.session);
    return s.sources.length || events.length ? [recordedBreakMinutes(events)] : [];
  });
  const avgLastWeekRecovery = avgArr(last7RecoveryMin);
  const recoveryMoM = !last7RecoveryMin.length || (!sources.length && !allBreaks.length) ? 'Unavailable'
    : avgLastWeekRecovery === 0 && recoveryMinutes === 0 ? 'Stable vs last wk.'
    : recoveryMinutes > avgLastWeekRecovery * 1.1 ? 'Improved vs last wk.'
    : recoveryMinutes < avgLastWeekRecovery * 0.9 ? 'Declined vs last wk.'
    : 'Stable vs last wk.';

  // ── Debt Arc (24h cumulative line chart) ───────────────────────────────────
  // Build cumulative debt % using combinedHourlyLoad as a running accumulator
  const debtArcPoints: number[] = [];
  let cumulative = 0;
  for (let h = 0; h < combinedHourlyLoad.length; h++) {
    cumulative = clamp(cumulative + (combinedHourlyLoad[h]! / 24), 0, 100);
    debtArcPoints.push(Math.round(cumulative));
  }

  // Annotations: breaches, break events, fragmentation peaks
  const annotations: DebtArcAnnotation[] = [
    ...breaches
      .filter(b => b.is_breach)
      .map(b => ({
        hour: b.hour,
        type: 'CONTEXT_SWITCH_PEAK' as const,
        label: `${b.velocity} switches/hr`,
        value: b.velocity,
      })),
    ...(hourlyZone ? allBreaks : []).map(b => {
      const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: hourlyZone!, hour: '2-digit', hourCycle: 'h23' }).format(new Date(b.start_time)));
      const isEffective = b.efficiency_pct >= 60;
      return {
        hour: h,
        type: isEffective
          ? ('BREAK_SUCCESSFUL' as const)
          : ('BREAK_FAILED' as const),
        label: b.activity_type,
        value: b.efficiency_pct,
      };
    }),
  ].sort((a, b) => a.hour - b.hour);

  // Mark dual-device overlap hours
  for (let h = 0; h < 24; h++) {
    if (hourlyZone && p && desktops.length && (phoneHourly[h]! > 20) && (desktopHourly[h]! > 30)) {
      annotations.push({
        hour: h,
        type: 'DUAL_DEVICE_OVERLAP',
        label: 'High load on both devices',
      });
    }
  }

  const yesterday = history[0];
  const previousCarryover = yesterday?.session.carryover_debt_pts;
  const netPtsDelta = sameSources(yesterday)
    ? debtPointsWithCarryover - yesterday.debtPoints - (Number.isFinite(previousCarryover) ? Math.max(0, previousCarryover!) : 0) : 0;

  // Firestore rejects nested arrays. Date-labelled rows are maps, with null
  // for missing/unalignable hours rather than inventing seven zero-use days.
  const heatmapWeekly = history.map((h, i) => ({
    date: previousDate(today.date, i + 1),
    hourly_load: h?.hourlyZone ? h.hourlyLoad : null,
  })).reverse();

  // ── Recovery Radar (5 axes, 0–1) ─────────────────────────────────────────
  const sleepTarget = Number.isFinite(config.sleep_target_hours) && config.sleep_target_hours > 0 ? config.sleep_target_hours : 7.5;
  const radarSleep = 0; // No sleep measurement. See source_coverage.sleep_measured.
  const radarFocus = clamp(totalFocusMin / 240, 0, 1);      // 4h = perfect
  const radarWmStrain = 1 - (wmStrain / 100);               // inverted
  const radarRecovery = clamp(verifiedBreakMinutes / 240, 0, 1);
  const radarCircadian = peakHour === null ? 0 : clamp(1 - Math.abs(peakHour - 14) / 12, 0, 1);

  // ── Readiness (Tomorrow) ───────────────────────────────────────────────────
  const unclearedDebt = Math.max(0, debtPointsWithCarryover - Math.round(recoveryHours * 4));
  const projectedBaseline = clamp(
    Math.round(unclearedDebt / 2 + blendedResiduePct * 0.3),
    0, 100
  );
  const circadianAlignment =
    radarCircadian > 0.7 ? 'GOOD'
    : radarCircadian > 0.4 ? 'MODERATE'
    : 'POOR';

  const recText = 'Model estimate based on available device activity and recorded breaks; sleep is not measured.';

  // ── Daily Load Index (24h, for Day toggle view) ──────────────────────────
  // combinedHourlyLoad is already the per-hour 0–100 load for today.
  const cognitive_load_index_daily: number[] = combinedHourlyLoad;

  // ── Monthly Load Index (legacy 30-slot shape) ────────────────────────────
  // Legacy numeric array; use history_daily to distinguish absent dates from zero.
  const cognitive_load_index_monthly = historyDaily.map(h => h.load_pct ?? 0);

  // ── Data Completeness ──────────────────────────────────────────────────────
  // Always divide by 7 (not last7.length) - new users on Day 2 should
  // show 14% completeness, not a misleading 100%.
  const sessionsWithRealData = observed.length;
  const data_completeness_pct = Math.round((sessionsWithRealData / 7) * 100);

  // ── Sanctuary Active Tier ─────────────────────────────────────────────────
  // Tier 0 = always visible, Tier 1 = debt > 50%, Tier 2 = debt > 75%
  const sanctuary_active_tier: 0 | 1 | 2 =
    debtScore >= 75 ? 2
    : debtScore >= 50 ? 1
    : 0;

  // ── Weekly Load Index ──────────────────────────────────────────────────────
  const weeklyLoads = [...history.slice(0, 6).map(h => h?.combinedLoad ?? 0).reverse(), debtScore];
  const wowWeekly = wowDebt;

  // ── Data Sync Status ───────────────────────────────────────────────────────
  const lastSyncedAt = sourceReceivedAt && Number.isFinite(Date.parse(sourceReceivedAt)) ? sourceReceivedAt : '';
  const minutesSinceSync = lastSyncedAt ? (Date.now() - Date.parse(lastSyncedAt)) / 60_000 : Infinity;
  const syncStatus = minutesSinceSync >= 0 && minutesSinceSync < 5 ? 'LIVE'
    : minutesSinceSync >= 0 && minutesSinceSync < 30 ? 'DELAYED' : 'OFFLINE';

  return {
    date: today.date,
    formula_version: '4b.1',
    history_daily: historyDaily,
    source_received_at: lastSyncedAt || null,
    source_coverage: {
      phone_device_id: p?.deviceId ?? null,
      desktop_device_ids: desktops.map(d => d.deviceId),
      skipped_desktop_ids: summary.invalidDesktopIds,
      hourly_timezone: hourlyZone,
      hourly_switches_complete: combinedVelocityHourly.length === 24,
      phone_active_hours: summary.phoneActiveHours,
      phone_switches: p ? summary.phoneSwitches : null,
      desktop_switches: desktops.length ? summary.desktopSwitches : null,
      desktop_active_device_hours: summary.desktopActiveHours,
      observed_device_hours: summary.observedDeviceHours,
      focus_device_minutes: totalFocusMin,
      history_observed_dates: observed.map(s => s.session.date),
      observed_source_count: sources.length,
      recorded_break_events_present: allBreaks.length > 0,
      sleep_measured: false,
      simultaneous_use_measured: false,
      high_load_overlap_available: !!hourlyZone && !!p && desktops.length > 0,
      same_weekday_comparable: sources.length > 0 && sameLastWeekDebt !== null && sameLastWeekDebt > 0,
      phone_yesterday_comparable: !!p && !!yesterdayST,
      focus_history_comparable: sources.length > 0 && avgLast7DaysFocus > 0,
      debt_yesterday_comparable: sameSources(yesterday),
      residue_history_comparable: comparable.length > 0,
    },

    cognitive_debt_score_pct: debtScore,
    cognitive_debt_points_absolute: debtPointsWithCarryover,
    cognitive_debt_severity: debtSeverity,
    cognitive_debt_history_6h: history6h,
    cognitive_debt_wow_change_pct: wowDebt,
    cognitive_debt_critical_threshold: debtCritical,

    context_switches_count_today: combinedSwitchesTotal,
    context_switches_velocity_hourly: combinedVelocityHourly,
    context_switches_breaches: breaches,
    context_switches_breach_count: breachCount,
    context_switches_volatility_level: volatility,
    context_switches_baseline: baseline,
    context_switches_critical_threshold: critThreshold,

    screen_time_hours_today: screenTimeHours,
    screen_time_pct_change_vs_yesterday: stPctChange,
    screen_time_category_breakdown: p?.categoryBreakdown ?? {
      productive: 0, tools: 0, entertainment: 0, social: 0, passiveWaste: 0,
    },

    device_pickups_count_today: pickups,
    device_pickups_vs_avg_label: pickupsVsAvg,

    attention_residue_level: residueLevel,
    attention_residue_score_pct: blendedResiduePct,
    attention_residue_trend_7d: residueTrend7d,
    attention_residue_baseline_delta: residueDelta,

    working_memory_strain_pct: wmStrain,
    working_memory_decay_level: wmDecay,
    working_memory_neural_noise_index: neuralNoise,

    focus_blocks_duration_minutes_today: totalFocusMin,
    focus_blocks_pct_change_vs_last_week: focusWoW,

    stress_peak_hour: peakHour,
    stress_peak_vs_avg_label: peakVsAvg,

    recovery_duration_minutes_today: recoveryMinutes,
    recovery_verified_break_minutes: verifiedBreakMinutes,
    recovery_coefficient_by_period: coeff,
    recovery_vs_last_month_label: recoveryMoM,

    break_events: allBreaks,

    debt_arc_hourly_points: debtArcPoints,
    debt_arc_annotations: annotations,
    debt_arc_net_pts_delta: netPtsDelta,

    heatmap_weekly: heatmapWeekly,

    recovery_radar: {
      sleep:     Math.round(radarSleep * 100) / 100,
      focus:     Math.round(radarFocus * 100) / 100,
      wm_strain: Math.round(radarWmStrain * 100) / 100,
      recovery:  Math.round(radarRecovery * 100) / 100,
      circadian: Math.round(radarCircadian * 100) / 100,
    },

    readiness_projected_baseline_pct: projectedBaseline,
    readiness_projected_sleep_hours: sleepTarget,
    readiness_uncleared_debt_pts: unclearedDebt,
    readiness_circadian_alignment: circadianAlignment,
    readiness_recommendation_text: recText,

    cognitive_load_index_weekly: weeklyLoads,
    cognitive_load_index_daily,
    cognitive_load_index_monthly,
    cognitive_load_index_wow_change_pct: wowWeekly,

    data_sync_last_synced_at: lastSyncedAt,
    data_sync_status: syncStatus,
    data_completeness_pct,
    sanctuary_active_tier,

    combined_load: debtScore,
    dual_fragmentation: summary.highLoadOverlapHours,
    // Legacy alias; this is high-load wall-clock hours, NOT interruptions.
    phone_interrupts_during_work: summary.highLoadOverlapHours,
    combined_switches_total: combinedSwitchesTotal,
    combined_switch_velocity_peak: combinedSwitchVelocityPeak,
    combined_hourly_load: combinedHourlyLoad,

    computed_at: new Date().toISOString(),
  };
}
