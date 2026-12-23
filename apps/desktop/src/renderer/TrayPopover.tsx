import React from 'react';
import type { DerivedTrayMetrics } from '@cognitrack/shared';

// ── Types ────────────────────────────────────────────────────────────────────────

interface TrayStats {
  isTracking:          boolean;
  cognitiveLoadPct:    number;
  totalSwitches:       number;
  wmCapacityRemaining: number;
  syncStatus: {
    pending: number;
    syncing: number;
    synced:  number;
    failed:  number;
    total:   number;
  };
}

interface TrayPopoverProps {
  stats:         TrayStats;
  loaded:        boolean;
  onPause:       () => void;
  onResume:      () => void;
  derived:       DerivedTrayMetrics | null;
  mobileSyncing: boolean;
  onSyncMobile:  () => void;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function loadColor(pct: number): string {
  if (pct <= 40) return 'var(--color-good)';
  if (pct <= 70) return 'var(--color-warn)';
  return 'var(--color-danger)';
}

function wmColor(pct: number): string {
  if (pct >= 60) return 'var(--color-good)';
  if (pct >= 30) return 'var(--color-warn)';
  return 'var(--color-danger)';
}

function syncLabel(sync: TrayStats['syncStatus']): string {
  if (sync.pending > 0 || sync.syncing > 0) return `${sync.pending + sync.syncing} pending`;
  if (sync.failed > 0)                      return `${sync.failed} failed`;
  if (sync.total === 0)                     return 'No data yet';
  return 'Synced';
}

function syncDotClass(sync: TrayStats['syncStatus']): string {
  if (sync.failed > 0)                          return 'dot dot--danger';
  if (sync.pending > 0 || sync.syncing > 0)     return 'dot dot--warn';
  return 'dot dot--good';
}

// ── Component ──────────────────────────────────────────────────────────────────

/**
 * TrayPopover — the main screen in the desktop client.
 *
 * 260×280px frameless window. Shows desktop metrics, a Firestore sync
 * indicator, mobile data snapshot, and pause/resume controls.
 * All detailed history UI lives on the mobile app.
 */
export function TrayPopover({
  stats,
  loaded,
  onPause,
  onResume,
  derived,
  mobileSyncing,
  onSyncMobile,
}: TrayPopoverProps) {
  const hasData = !!derived && derived.observedSources > 0;
  const date = new Date();
  const today = [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-');
  const current = hasData && derived?.date === today ? derived : null;
  const receiptMs = current?.sourceReceivedAt ? Date.parse(current.sourceReceivedAt) : NaN;
  const receiptAge = Number.isFinite(receiptMs) && receiptMs <= Date.now() ? Math.floor((Date.now() - receiptMs) / 60_000) : null;
  const receiptLabel = receiptAge == null ? 'Server receipt unknown' : `Last server receipt ${receiptAge}m ago`;
  const fmt = (n: number | null | undefined, suffix = '') => n == null ? '—' : `${Math.round(n * 10) / 10}${suffix}`;

  return (
    <div className="popover" id="tray-popover">

      {/* ── Header ────────────────────────────────────────────── */}
      <header className="popover__header">
        <div className="popover__brand">
          <svg className="popover__logo" width="16" height="16" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="8" r="7" stroke="url(#grad)" strokeWidth="2" />
            <circle cx="8" cy="8" r="3" fill="url(#grad)" />
            <defs>
              <linearGradient id="grad" x1="0" y1="0" x2="16" y2="16">
                <stop offset="0%" stopColor="#6C5CE7" />
                <stop offset="100%" stopColor="#00CEC9" />
              </linearGradient>
            </defs>
          </svg>
          <span className="popover__title">CogniTrack</span>
        </div>
        <span
          className={`dot ${stats.isTracking ? 'dot--good' : 'dot--off'}`}
          title={stats.isTracking ? 'Tracking active' : 'Tracking paused'}
        />
      </header>

      <div className="popover__divider" />

      {/* ── Desktop stats ────────────────────────────────────────── */}
      {!loaded ? (
        <div className="popover__loading">Loading…</div>
      ) : (
        <div className="popover__stats">
          <StatRow
            label="Combined load"
            value={fmt(current?.loadPct, "%")}
            color={current?.loadPct == null ? undefined : loadColor(current.loadPct)}
          />
          <StatRow
            label="Switches"
            value={fmt(current?.switches)}
          />
          <StatRow
            label="WM left"
            value={fmt(current?.wmCapacityPct, "%")}
            color={current?.wmCapacityPct == null ? undefined : wmColor(current.wmCapacityPct)}
          />
        </div>
      )}

      {/* ── Mobile data ──────────────────────────────────────────── */}
      <div className="popover__divider" />
      <div
        className="popover__mobile"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        <div className="popover__mobile-header">
          <span className="popover__mobile-label" title={receiptLabel}>Device-hours today</span>
          <button
            id="btn-sync-mobile"
            className="popover__btn popover__btn--ghost"
            onClick={onSyncMobile}
            disabled={mobileSyncing}
            title="Refresh server summary"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            {mobileSyncing ? '⟳' : '↻'}
          </button>
        </div>

        {current ? (
          <div style={{ display: 'flex', gap: '12px' }}>
            <div className="popover__mobile-stat"><span className="popover__mobile-val">{fmt(current.phoneHours, 'h')}</span><span className="popover__mobile-key">phone</span></div>
            <div className="popover__mobile-stat"><span className="popover__mobile-val">{fmt(current.desktopDeviceHours, 'h')}</span><span className="popover__mobile-key">desktop</span></div>
            <div className="popover__mobile-stat"><span className="popover__mobile-val">{fmt(current.deviceHours, 'h')}</span><span className="popover__mobile-key">observed total</span></div>
          </div>
        ) : (
          <div className="popover__mobile-value" style={{ color: 'var(--text-muted)' }}>
            {mobileSyncing ? 'Loading server summary…' : 'Server summary unavailable'}
          </div>
        )}
      </div>

      <div className="popover__divider" />

      {/* ── Footer ─────────────────────────────────────────────── */}
      <footer className="popover__footer">
        <div className="popover__sync" title="Local upload queue status">
          <span className={syncDotClass(stats.syncStatus)} />
          <span className="popover__sync-text">{'Upload: ' + syncLabel(stats.syncStatus)}</span>
        </div>
        <div className="popover__actions">
          {stats.isTracking ? (
            <button
              id="btn-pause"
              className="popover__btn popover__btn--secondary"
              onClick={onPause}
            >
              Pause
            </button>
          ) : (
            <button
              id="btn-resume"
              className="popover__btn popover__btn--primary"
              onClick={onResume}
            >
              Resume
            </button>
          )}
        </div>
      </footer>

    </div>
  );
}

// ── Sub-components ────────────────────────────────────────────────────────────

function StatRow({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div className="stat-row">
      <span className="stat-row__label">{label}</span>
      <span className="stat-row__value" style={color ? { color } : undefined}>
        {value}
      </span>
    </div>
  );
}
