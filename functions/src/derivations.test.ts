import { describe, it, expect } from 'vitest';
import { computeDerivedDayMetrics } from './derivations';
import { calibratedThresholds, summarizeDay } from './daySources';
import { withResolvedPhoneMetrics } from '@cognitrack/shared';
import type { SessionDocument, UserConfig, StoredPhoneSyncPayload, StoredDesktopSyncPayload } from '@cognitrack/shared';

describe('derivations', () => {
  const mockPhoneMetrics: StoredPhoneSyncPayload = {
    userId: 'test-user',
    deviceId: 'phone-123',
    date: '2026-04-24',
    timezone: 'America/Los_Angeles',
    hourlyLoad: Array(24).fill(10),
    hourlySwitches: Array.from({ length: 24 }, (_, i) => i === 9 ? 150 : 0),
    totalTimeMs: 4 * 60 * 60 * 1000,
    totalSwitches: 150,
    categoryBreakdown: {
      productive: 40,
      tools: 10,
      entertainment: 30,
      social: 20,
      passiveWaste: 0,
    },
    updatedAt: new Date().toISOString(),
    cognitiveDebt: 20,
    cognitiveLoadPct: 30,
    wmCapacityRemaining: 80,
    residueAtEOD: 0.1,
    lastUpdated: new Date().toISOString(),
    schemaVersion: 2,
    platform: 'ios',
    totalPickups: 40,
    totalScreenTime: 4,
    switchVelocityPeak: 60,
    peakLoadHour: 14,
    break_events: [],
  };

  const mockDesktopPayload: StoredDesktopSyncPayload = {
    userId: 'test-user',
    deviceId: 'desktop-456',
    date: '2026-04-24',
    timezone: 'America/Los_Angeles',
    hourlyLoad: Array(24).fill(15),
    hourlySwitches: Array.from({ length: 24 }, (_, i) => i === 9 ? 200 : 0),
    totalTimeMs: 5 * 60 * 60 * 1000,
    totalSwitches: 200,
    categoryBreakdown: {
      productive: 70,
      tools: 20,
      entertainment: 5,
      social: 5,
      passiveWaste: 0,
    },
    updatedAt: new Date().toISOString(),
    cognitiveDebt: 15,
    cognitiveLoadPct: 25,
    wmCapacityRemaining: 85,
    residueAtEOD: 0.05,
    lastUpdated: new Date().toISOString(),
    schemaVersion: 2,
    platform: 'darwin',
    totalFocusedTime: 5,
    switchVelocityPeak: 50,
    peakLoadHour: 11,
    break_events: [],
  };

  const mockConfig: UserConfig = {
    display_id: '0x1234_TU',
    onboarding_complete: true,
    permissions_granted: ['screen_time', 'notifications'],
    cognitive_debt_critical_threshold: 70,
    switch_baseline: 40,
    switch_critical_threshold: 80,
    sleep_target_hours: 7.5,
    wake_hour: 7,
    created_at: new Date().toISOString(),
    last_calibrated_at: new Date().toISOString(),
  };

  const mockLast7: SessionDocument[] = [
    {
      date: '2026-04-23',
      phoneMetrics: { ...mockPhoneMetrics, cognitiveLoadPct: 35 },
      desktopSessions: { 'desktop-456': { ...mockDesktopPayload, cognitiveLoadPct: 30 } },
      combinedLoad: 33,
    },
    {
      date: '2026-04-22',
      phoneMetrics: { ...mockPhoneMetrics, cognitiveLoadPct: 28 },
      desktopSessions: { 'desktop-456': { ...mockDesktopPayload, cognitiveLoadPct: 22 } },
      combinedLoad: 26,
    },
    {
      date: '2026-04-21',
      phoneMetrics: { ...mockPhoneMetrics, cognitiveLoadPct: 32 },
      desktopSessions: { 'desktop-456': { ...mockDesktopPayload, cognitiveLoadPct: 28 } },
      combinedLoad: 31,
    },
    {
      date: '2026-04-20',
      phoneMetrics: { ...mockPhoneMetrics, cognitiveLoadPct: 25 },
      desktopSessions: { 'desktop-456': { ...mockDesktopPayload, cognitiveLoadPct: 20 } },
      combinedLoad: 23,
    },
    {
      date: '2026-04-19',
      phoneMetrics: { ...mockPhoneMetrics, cognitiveLoadPct: 40 },
      desktopSessions: { 'desktop-456': { ...mockDesktopPayload, cognitiveLoadPct: 35 } },
      combinedLoad: 38,
    },
    {
      date: '2026-04-18',
      phoneMetrics: { ...mockPhoneMetrics, cognitiveLoadPct: 38 },
      desktopSessions: { 'desktop-456': { ...mockDesktopPayload, cognitiveLoadPct: 32 } },
      combinedLoad: 36,
    },
    {
      date: '2026-04-17',
      phoneMetrics: { ...mockPhoneMetrics, cognitiveLoadPct: 30 },
      desktopSessions: { 'desktop-456': { ...mockDesktopPayload, cognitiveLoadPct: 25 } },
      combinedLoad: 28,
    },
  ].map(day => ({
    ...day,
    phoneMetrics: { ...day.phoneMetrics, date: day.date },
    desktopSessions: Object.fromEntries(Object.entries(day.desktopSessions).map(([k, d]) => [k, { ...d, date: day.date }])),
  }));

  it('computes derived metrics for a combined session', () => {
    const today: SessionDocument = {
      date: '2026-04-24',
      phoneMetrics: mockPhoneMetrics,
      desktopSessions: { 'desktop-456': mockDesktopPayload },
      combinedLoad: 28,
      dualFragmentation: 2,
      phoneHighLoadOverlapHours: 3,
      combinedSwitchesTotal: 350,
      combinedSwitchVelocityPeak: 60,
      combinedHourlyLoad: Array(24).fill(12),
      lastMergeRun: new Date().toISOString(),
      carryover_debt_pts: 0,
      carryover_residue: 0,
    };

    const derived = computeDerivedDayMetrics(today, mockLast7, mockConfig);

    expect(derived.date).toBe('2026-04-24');
    expect(derived.cognitive_debt_score_pct).toBe(28);
    expect(derived.context_switches_count_today).toBe(350);
    expect(derived.context_switches_velocity_hourly).toHaveLength(24);
    expect(derived.context_switches_breach_count).toBeGreaterThanOrEqual(0);
    expect(derived.screen_time_hours_today).toBe(4);
    expect(derived.device_pickups_count_today).toBe(40);
    expect(derived.attention_residue_score_pct).toBeGreaterThanOrEqual(0);
    expect(derived.working_memory_strain_pct).toBeLessThanOrEqual(100);
    expect(derived.focus_blocks_duration_minutes_today).toBeGreaterThanOrEqual(0);
    expect(derived.recovery_duration_minutes_today).toBeGreaterThanOrEqual(0);
    expect(derived.debt_arc_hourly_points).toHaveLength(24);
    expect(derived.heatmap_weekly).toHaveLength(7);
    expect(derived.recovery_radar.sleep).toBeGreaterThanOrEqual(0);
    expect(derived.readiness_projected_baseline_pct).toBeGreaterThanOrEqual(0);
    expect(derived.cognitive_load_index_daily).toHaveLength(24);
    expect(derived.data_completeness_pct).toBeGreaterThanOrEqual(0);
    expect(derived.sanctuary_active_tier).toBeLessThanOrEqual(2);
  });

  it('handles phone-only sessions', () => {
    const today: SessionDocument = {
      date: '2026-04-24',
      phoneMetrics: mockPhoneMetrics,
      desktopSessions: {},
      combinedLoad: 30,
      dualFragmentation: 0,
      phoneHighLoadOverlapHours: 0,
      combinedSwitchesTotal: 150,
      combinedSwitchVelocityPeak: 60,
      combinedHourlyLoad: Array(24).fill(10),
      lastMergeRun: new Date().toISOString(),
      carryover_debt_pts: 0,
      carryover_residue: 0,
    };

    const derived = computeDerivedDayMetrics(today, mockLast7, mockConfig);

    expect(derived.cognitive_debt_score_pct).toBe(30);
    expect(derived.context_switches_count_today).toBe(150);
    expect(derived.screen_time_hours_today).toBe(4);
  });

  it('ignores historical estimated overnight carryover', () => {
    const today: SessionDocument = {
      date: '2026-04-24',
      phoneMetrics: mockPhoneMetrics,
      desktopSessions: { 'desktop-456': mockDesktopPayload },
      combinedLoad: 28,
      dualFragmentation: 2,
      phoneHighLoadOverlapHours: 3,
      combinedSwitchesTotal: 350,
      combinedSwitchVelocityPeak: 60,
      combinedHourlyLoad: Array(24).fill(12),
      lastMergeRun: new Date().toISOString(),
      carryover_debt_pts: 15,
      carryover_residue: 10,
    };

    const derived = computeDerivedDayMetrics(today, mockLast7, mockConfig);

    expect(derived.cognitive_debt_points_absolute).toBe(18);
    expect(derived.attention_residue_score_pct).toBe(10);
  });

  it('computes correct volatility levels', () => {
    const highVelocityPhone: StoredPhoneSyncPayload = {
      ...mockPhoneMetrics,
      switchVelocityPeak: 200, // Very high velocity
      hourlyLoad: Array(24).fill(80),
    };

    const today: SessionDocument = {
      date: '2026-04-24',
      phoneMetrics: highVelocityPhone,
      desktopSessions: {},
      combinedLoad: 80,
      dualFragmentation: 0,
      phoneHighLoadOverlapHours: 0,
      combinedSwitchesTotal: 500,
      combinedSwitchVelocityPeak: 200,
      combinedHourlyLoad: Array(24).fill(80),
      lastMergeRun: new Date().toISOString(),
      carryover_debt_pts: 0,
      carryover_residue: 0,
    };

    const derived = computeDerivedDayMetrics(today, mockLast7, mockConfig);

    expect(derived.context_switches_volatility_level).toBe('HIGH_VOLATILITY');
  });

  it('computes recovery radar correctly', () => {
    const today: SessionDocument = {
      date: '2026-04-24',
      phoneMetrics: mockPhoneMetrics,
      desktopSessions: { 'desktop-456': mockDesktopPayload },
      combinedLoad: 28,
      dualFragmentation: 2,
      phoneHighLoadOverlapHours: 3,
      combinedSwitchesTotal: 350,
      combinedSwitchVelocityPeak: 60,
      combinedHourlyLoad: Array(24).fill(12),
      lastMergeRun: new Date().toISOString(),
      carryover_debt_pts: 0,
      carryover_residue: 0,
    };

    const derived = computeDerivedDayMetrics(today, mockLast7, mockConfig);

    expect(derived.recovery_radar.sleep).toBeGreaterThanOrEqual(0);
    expect(derived.recovery_radar.focus).toBeGreaterThanOrEqual(0);
    expect(derived.recovery_radar.wm_strain).toBeGreaterThanOrEqual(0);
    expect(derived.recovery_radar.recovery).toBeGreaterThanOrEqual(0);
    expect(derived.recovery_radar.circadian).toBeGreaterThanOrEqual(0);
  });
  const protocolBreak = {
    start_time: '2026-04-24T08:00:00Z', end_time: '2026-04-24T08:05:00Z',
    activity_type: 'STRUCTURED' as const, duration_minutes: 5,
    debt_before: 20, debt_after: 10, pts_recovered: 10, efficiency_pct: 50,
  };

  it('preserves a completed protocol even without any measured phone payload', () => {
    const onlyProtocol = {
      date: mockPhoneMetrics.date,
      protocolBreakEvents: [protocolBreak],
    };
    const derived = computeDerivedDayMetrics(withResolvedPhoneMetrics(onlyProtocol), [], mockConfig);
    expect(derived.break_events).toEqual([protocolBreak]);
    expect(derived.recovery_verified_break_minutes).toBe(5);
    expect(derived.screen_time_hours_today).toBe(0);
  });

  it('preserves and deduplicates protocol events across mirror, devices and durable storage', () => {
    const older = { ...mockPhoneMetrics, lastUpdated: '2026-04-24T09:00:00Z', break_events: [protocolBreak] };
    const latest = { ...mockPhoneMetrics, deviceId: 'phone-B', lastUpdated: '2026-04-24T10:00:00Z', break_events: [] };
    const day = {
      date: mockPhoneMetrics.date,
      phoneMetrics: older,
      phoneMetricsByDevice: { [older.deviceId]: older, [latest.deviceId]: latest },
      protocolBreakEvents: [protocolBreak],
    };
    const normalized = withResolvedPhoneMetrics(day);
    expect(normalized.phoneMetrics?.deviceId).toBe('phone-B');
    const derived = computeDerivedDayMetrics(normalized, [], mockConfig);
    expect(derived.break_events).toEqual([protocolBreak]);
    expect(derived.recovery_verified_break_minutes).toBe(5);
    // The following snapshot replaces the phone arrays entirely.
    const reSynced = withResolvedPhoneMetrics({ ...day, phoneMetrics: latest, phoneMetricsByDevice: { 'phone-B': latest } });
    expect(computeDerivedDayMetrics(reSynced, [], mockConfig).break_events).toEqual([protocolBreak]);
  });

  const bins = (hour: number, value: number) => Array.from({ length: 24 }, (_, i) => i === hour ? value : 0);
  const goldPhone = {
    ...mockPhoneMetrics, totalScreenTime: 1, totalTimeMs: 3600000,
    totalSwitches: 3, hourlySwitches: bins(9, 3), hourlyLoad: bins(9, 40),
    cognitiveLoadPct: 40, peakLoadHour: 9, switchVelocityPeak: 0.6,
  };
  const goldDesktop = {
    ...mockDesktopPayload, totalFocusedTime: 1, totalTimeMs: 3600000,
    totalSwitches: 3, hourlySwitches: bins(9, 3), hourlyLoad: bins(9, 80),
    cognitiveLoadPct: 80, peakLoadHour: 9, switchVelocityPeak: 0.6,
  };
  it('uses observed counts, weighted load, correct focus units and no invented recovery', () => {
    const d = computeDerivedDayMetrics({ date: goldPhone.date, phoneMetrics: goldPhone,
      desktopSessions: { [goldDesktop.deviceId]: goldDesktop } }, [], mockConfig);
    expect(d.cognitive_debt_score_pct).toBe(58);
    expect(d.combined_hourly_load).toEqual(bins(9, 58));
    expect(d.context_switches_count_today).toBe(6);
    expect(d.context_switches_velocity_hourly).toEqual(bins(9, 6));
    expect(d.focus_blocks_duration_minutes_today).toBe(90);
    expect(d.recovery_duration_minutes_today).toBe(0);
    expect(d.recovery_verified_break_minutes).toBe(0);
  });
  it('derives desktop-only load from the source, not a stale merged summary', () => {
    const d = computeDerivedDayMetrics({ date: goldDesktop.date,
      combinedLoad: 0, combinedHourlyLoad: Array(24).fill(0),
      desktopSessions: { [goldDesktop.deviceId]: goldDesktop } }, [], mockConfig);
    expect(d.cognitive_debt_score_pct).toBe(80);
    expect(d.combined_hourly_load).toEqual(bins(9, 80));
    expect(d.context_switches_velocity_hourly).toEqual(bins(9, 3));
    expect(d.focus_blocks_duration_minutes_today).toBe(60);
    expect(d.stress_peak_hour).toBe(9);
  });
  it('does not cap observed hourly switches at 100', () => {
    const phone = { ...goldPhone, totalSwitches: 123, hourlySwitches: bins(9, 123) };
    const d = computeDerivedDayMetrics({ date: phone.date, phoneMetrics: phone }, [], mockConfig);
    expect(d.context_switches_velocity_hourly).toEqual(bins(9, 123));
    expect(d.context_switches_breach_count).toBe(1);
  });
  it('does not infer hourly counts from load for inconsistent legacy counts', () => {
    const phone = { ...goldPhone, hourlySwitches: bins(9, 0) };
    const d = computeDerivedDayMetrics({ date: phone.date, phoneMetrics: phone }, [], mockConfig);
    expect(d.context_switches_count_today).toBe(3);
    expect(d.context_switches_velocity_hourly).toEqual([]);
  });
  it('does not fuse incompatible local-hour time zones', () => {
    const desktop = { ...goldDesktop, timezone: 'Europe/Copenhagen' };
    const d = computeDerivedDayMetrics({ date: goldPhone.date, phoneMetrics: goldPhone,
      desktopSessions: { [desktop.deviceId]: desktop } }, [], mockConfig);
    expect(d.context_switches_count_today).toBe(6);
    expect(d.context_switches_velocity_hourly).toEqual([]);
    expect(d.combined_hourly_load).toEqual([]);
  });
  it('ignores malformed desktop leaves without dropping a valid phone', () => {
    const bad = { ...goldDesktop, totalFocusedTime: -1, cognitiveLoadPct: Infinity };
    const d = computeDerivedDayMetrics({ date: goldPhone.date, phoneMetrics: goldPhone,
      desktopSessions: { [bad.deviceId]: bad } }, [], mockConfig);
    expect(d.cognitive_debt_score_pct).toBe(40);
    expect(d.context_switches_count_today).toBe(3);
    expect(d.focus_blocks_duration_minutes_today).toBe(30);
  });

  it('distinguishes missing days from zero-use snapshots and selects exact prior date', () => {
    const zero = { ...goldPhone, date: '2026-04-23', totalScreenTime: 0, totalTimeMs: 0,
      totalSwitches: 0, hourlySwitches: bins(9, 0), hourlyLoad: bins(9, 0), cognitiveLoadPct: 0 };
    const prior = { ...goldPhone, date: '2026-04-17', cognitiveLoadPct: 20 };
    const future = { ...goldPhone, date: '2026-04-25', cognitiveLoadPct: 100 };
    const d = computeDerivedDayMetrics({ date: goldPhone.date, phoneMetrics: goldPhone }, [
      { date: future.date, phoneMetrics: future },
      { date: zero.date, phoneMetrics: zero },
      { date: prior.date, phoneMetrics: prior },
    ], mockConfig);
    expect(d.cognitive_debt_wow_change_pct).toBe(100);
    expect(d.source_coverage.same_weekday_comparable).toBe(true);
    expect(d.source_coverage.phone_yesterday_comparable).toBe(false);
    expect(d.data_completeness_pct).toBe(29);
    expect(d.heatmap_weekly[5]).toEqual({ date: '2026-04-22', hourly_load: null });
    expect(d.heatmap_weekly[6]).toEqual({ date: zero.date, hourly_load: bins(9, 0) });
  });
  it('sums all valid desktop counts and reports device-hours separately', () => {
    const second = { ...goldDesktop, deviceId: 'desk-2', totalSwitches: 7, hourlySwitches: bins(9, 7) };
    const d = computeDerivedDayMetrics({ date: goldPhone.date, phoneMetrics: goldPhone,
      desktopSessions: { [goldDesktop.deviceId]: goldDesktop, [second.deviceId]: second } }, [], mockConfig);
    expect(d.context_switches_count_today).toBe(13);
    expect(d.context_switches_velocity_hourly).toEqual(bins(9, 13));
    expect(d.focus_blocks_duration_minutes_today).toBe(150);
    expect(d.source_coverage.phone_active_hours).toBe(1);
    expect(d.source_coverage.desktop_active_device_hours).toBe(2);
    expect(d.source_coverage.observed_device_hours).toBe(3);
    expect(d.source_coverage.simultaneous_use_measured).toBe(false);
  });
  it('unions qualifying overlapping breaks and excludes inferred sleep', () => {
    const overlap = { ...protocolBreak, activity_type: 'IDLE' as const,
      start_time: '2026-04-24T08:03:00Z', end_time: '2026-04-24T08:08:00Z' };
    const sleep = { ...protocolBreak, activity_type: 'SLEEP' as const,
      start_time: '2026-04-24T00:00:00Z', end_time: '2026-04-24T08:00:00Z', duration_minutes: 480 };
    const d = computeDerivedDayMetrics({ date: goldPhone.date, phoneMetrics: { ...goldPhone, break_events: [overlap, sleep] },
      protocolBreakEvents: [protocolBreak] }, [], mockConfig);
    expect(d.recovery_duration_minutes_today).toBe(8);
    expect(d.recovery_verified_break_minutes).toBe(8);
    expect(d.source_coverage.sleep_measured).toBe(false);
    expect(d.break_events.some(b => b.activity_type === 'SLEEP')).toBe(false);
  });
  it('returns no invented peak, hourly bins or sync time on an empty day', () => {
    const d = computeDerivedDayMetrics({ date: goldPhone.date }, [], mockConfig);
    expect(d.stress_peak_hour).toBeNull();
    expect(d.context_switches_velocity_hourly).toEqual([]);
    expect(d.source_coverage.phone_active_hours).toBeNull();
    expect(d.source_coverage.desktop_active_device_hours).toBeNull();
    expect(d.source_coverage.observed_device_hours).toBeNull();
    expect(d.data_sync_status).toBe('OFFLINE');
    expect(d.data_sync_last_synced_at).toBe('');
  });

  it('only calibrates from seven eligible source days and never assumes eight active hours', () => {
    const days = Array.from({ length: 7 }, (_, i) => {
      const date = `2026-04-${10 + i}`;
      const p = { ...goldPhone, date, totalSwitches: 30, hourlySwitches: bins(9, 30) };
      return { date, phoneMetrics: p };
    });
    expect(calibratedThresholds(days.map(summarizeDay))).toEqual({
      switch_baseline: 30, switch_critical_threshold: 60, cognitive_debt_critical_threshold: 50,
    });
    const noCounts = { ...days[0], phoneMetrics: { ...days[0].phoneMetrics, hourlySwitches: bins(9, 0) } };
    expect(calibratedThresholds([noCounts, ...days.slice(1)].map(summarizeDay))).toBeNull();
  });
  it('includes protocol-only prior days in recovery comparison without claiming device coverage', () => {
    const priorBreak = { ...protocolBreak, start_time: '2026-04-23T08:00:00Z', end_time: '2026-04-23T08:05:00Z' };
    const d = computeDerivedDayMetrics({ date: goldPhone.date, protocolBreakEvents: [protocolBreak] },
      [{ date: '2026-04-23', protocolBreakEvents: [priorBreak] }], mockConfig);
    expect(d.recovery_vs_last_month_label).toBe('Stable vs last wk.');
    expect(d.source_coverage.observed_source_count).toBe(0);
    expect(d.source_coverage.recorded_break_events_present).toBe(true);
    expect(d.data_completeness_pct).toBe(0);
  });

  it('provides thirty exact calendar days with nullable history, not invented zeros', () => {
    const old = { ...goldPhone, date: '2026-03-26', cognitiveLoadPct: 60 };
    const zero = { ...goldPhone, date: '2026-04-23', cognitiveLoadPct: 0 };
    const d = computeDerivedDayMetrics({ date: goldPhone.date, phoneMetrics: goldPhone }, [
      { date: old.date, phoneMetrics: old }, { date: zero.date, phoneMetrics: zero },
    ], mockConfig);
    expect(d.history_daily).toHaveLength(30);
    expect(d.history_daily[0]).toMatchObject({ date: old.date, load_pct: 60 });
    expect(d.history_daily[1]).toMatchObject({ date: '2026-03-27', load_pct: null });
    expect(d.history_daily[28]).toMatchObject({ date: zero.date, load_pct: 0 });
    expect(d.history_daily[29]).toMatchObject({ date: goldPhone.date, load_pct: 40 });
  });
  it('does not compare different installations as like-for-like history', () => {
    const previous = { ...goldPhone, deviceId: 'other-phone', date: '2026-04-17', cognitiveLoadPct: 20 };
    const yesterday = { ...previous, date: '2026-04-23' };
    const d = computeDerivedDayMetrics({ date: goldPhone.date, phoneMetrics: goldPhone }, [
      { date: previous.date, phoneMetrics: previous }, { date: yesterday.date, phoneMetrics: yesterday },
    ], mockConfig);
    expect(d.source_coverage.same_weekday_comparable).toBe(false);
    expect(d.source_coverage.phone_yesterday_comparable).toBe(false);
    expect(d.source_coverage.focus_history_comparable).toBe(false);
    expect(d.data_completeness_pct).toBe(29);
  });
  it('does not treat a device timestamp as a server receipt', () => {
    const d = computeDerivedDayMetrics({ date: goldPhone.date, phoneMetrics: goldPhone }, [], mockConfig);
    expect(d.data_sync_last_synced_at).toBe('');
    expect(d.data_sync_status).toBe('OFFLINE');
  });


  it('does not extrapolate a short switch burst into an hourly threshold breach', () => {
    const phone = { ...goldPhone, totalSwitches: 10, hourlySwitches: bins(9, 10),
      switchVelocityPeak: 2 };
    const d = computeDerivedDayMetrics({ date: phone.date, phoneMetrics: phone }, [], mockConfig);
    expect(d.context_switches_breach_count).toBe(0);
    expect(d.context_switches_volatility_level).toBe('NORMAL');
    expect(d.combined_switch_velocity_peak).toBe(2); // separate observed per-minute rate
  });
  it('does not classify volatility or noise from missing hourly counts', () => {
    const phone = { ...goldPhone, hourlySwitches: undefined } as unknown as StoredPhoneSyncPayload;
    const d = computeDerivedDayMetrics({ date: phone.date, phoneMetrics: phone }, [], mockConfig);
    expect(d.context_switches_volatility_level).toBe('UNAVAILABLE');
    expect(d.working_memory_neural_noise_index).toBeNull();
  });
  it('uses the same productive plus tools focus definition on phone and desktop', () => {
    const phone = { ...goldPhone, categoryBreakdown: {
      productive: 0, tools: 100, entertainment: 0, social: 0, passiveWaste: 0,
    } };
    expect(computeDerivedDayMetrics({ date: phone.date, phoneMetrics: phone }, [], mockConfig)
      .focus_blocks_duration_minutes_today).toBe(60);
  });
  it('preserves the full raw debt from a lone desktop', () => {
    const desktop = { ...goldDesktop, cognitiveDebt: 120 };
    expect(computeDerivedDayMetrics({ date: desktop.date,
      desktopSessions: { [desktop.deviceId]: desktop } }, [], mockConfig)
      .cognitive_debt_points_absolute).toBe(120);
  });
  it('applies the same source blend to raw debt as to load rather than summing unlike weights', () => {
    const phone = { ...goldPhone, cognitiveDebt: 100 };
    const desktop = { ...goldDesktop, cognitiveDebt: 200 };
    const d = computeDerivedDayMetrics({ date: phone.date, phoneMetrics: phone,
      desktopSessions: { [desktop.deviceId]: desktop } }, [], mockConfig);
    expect(d.cognitive_debt_points_absolute).toBe(145);
  });
  it('does not mix estimated overnight sleep carryover into observed daily metrics', () => {
    const base = { date: goldPhone.date, phoneMetrics: goldPhone };
    const expected = computeDerivedDayMetrics(base, [], mockConfig);
    const d = computeDerivedDayMetrics({ ...base, carryover_debt_pts: 100, carryover_residue: 50 }, [], mockConfig);
    expect(d.cognitive_debt_points_absolute).toBe(expected.cognitive_debt_points_absolute);
    expect(d.attention_residue_score_pct).toBe(expected.attention_residue_score_pct);
  });
  it('records a five-minute idle interval even when coarse hourly load cannot estimate recovery', () => {
    const idle = { ...protocolBreak, activity_type: 'IDLE' as const,
      efficiency_pct: 0, pts_recovered: 0, debt_before: 0, debt_after: 0 };
    const phone = { ...goldPhone, break_events: [idle] };
    expect(computeDerivedDayMetrics({ date: phone.date, phoneMetrics: phone }, [], mockConfig)
      .recovery_verified_break_minutes).toBe(5);
  });
  it('does not award perfect recovery to periods lacking any positive observed load', () => {
    const d = computeDerivedDayMetrics({ date: goldPhone.date, phoneMetrics: goldPhone }, [], mockConfig);
    expect(d.recovery_coefficient_by_period.noon).toBeNull();
  });
  it('calibrates using actual switching-hour counts rather than unrelated load bins', () => {
    const days = Array.from({ length: 7 }, (_, i) => {
      const date = `2026-04-${10 + i}`;
      const hourlyLoad = bins(9, 40);
      hourlyLoad[10] = 40; // a load-only hour is not evidence of switches
      return { date, phoneMetrics: { ...goldPhone, date, hourlyLoad,
        totalSwitches: 30, hourlySwitches: bins(9, 30) } };
    });
    expect(calibratedThresholds(days.map(summarizeDay))?.switch_baseline).toBe(30);
  });
  it('does not compare different agent calculation revisions as identical models', () => {
    const phone = { ...goldPhone, cognitiveModelVersion: '4c.1' };
    const prior = { ...goldPhone, date: '2026-04-17', cognitiveLoadPct: 20 };
    const d = computeDerivedDayMetrics({ date: phone.date, phoneMetrics: phone },
      [{ date: prior.date, phoneMetrics: prior }], mockConfig);
    expect(d.source_coverage.same_weekday_comparable).toBe(false);
  });
  it('distinguishes measured desktop tab switches from unobserved tab capture', () => {
    const observed = { ...goldDesktop, tabSwitches: 2, hourlyTabSwitches: bins(9, 2) };
    const unknown = { ...goldDesktop, deviceId: 'other-desktop', tabSwitches: 0 };
    const both = computeDerivedDayMetrics({ date: observed.date,
      desktopSessions: { [observed.deviceId]: observed, [unknown.deviceId]: unknown } }, [], mockConfig);
    expect(both.source_coverage.observed_desktop_tab_switches).toBe(2);
    expect(both.source_coverage.desktop_tab_counts_complete).toBe(false);
    const zero = { ...observed, tabSwitches: 0, hourlyTabSwitches: bins(9, 0) };
    const known = computeDerivedDayMetrics({ date: zero.date,
      desktopSessions: { [zero.deviceId]: zero } }, [], mockConfig);
    expect(known.source_coverage.observed_desktop_tab_switches).toBe(0);
    expect(known.source_coverage.desktop_tab_counts_complete).toBe(true);
    const bad = { ...observed, tabSwitches: 4, hourlyTabSwitches: bins(9, 4) };
    const invalid = computeDerivedDayMetrics({ date: bad.date,
      desktopSessions: { [bad.deviceId]: bad } }, [], mockConfig);
    expect(invalid.source_coverage.observed_desktop_tab_switches).toBeNull();
    expect(invalid.source_coverage.desktop_tab_counts_complete).toBe(false);
  });

  it('does not count short idle or zero-length records as qualifying recovery evidence', () => {
    const short = { ...protocolBreak, activity_type: 'IDLE' as const,
      end_time: '2026-04-24T08:01:00Z', duration_minutes: 1 };
    const zero = { ...protocolBreak, end_time: protocolBreak.start_time, duration_minutes: 0 };
    const d = computeDerivedDayMetrics({ date: goldPhone.date, protocolBreakEvents: [zero],
      phoneMetrics: { ...goldPhone, break_events: [short] } }, [], mockConfig);
    expect(d.recovery_verified_break_minutes).toBe(0);
    expect(d.break_events).toEqual([]);
    expect(d.source_coverage.recorded_break_events_present).toBe(false);
  });
  it('does not calibrate a new revision from older-model history when its latest day has zero switches', () => {
    const days: SessionDocument[] = Array.from({ length: 7 }, (_, i) => {
      const date = `2026-04-${10 + i}`;
      return { date, phoneMetrics: { ...goldPhone, date, totalSwitches: 30, hourlySwitches: bins(9, 30) } };
    });
    const date = '2026-04-17';
    days.push({ date, phoneMetrics: { ...goldPhone, date, totalSwitches: 0,
      hourlySwitches: bins(9, 0), cognitiveModelVersion: '4c.1' } });
    expect(calibratedThresholds(days.map(summarizeDay))).toBeNull();
  });

});