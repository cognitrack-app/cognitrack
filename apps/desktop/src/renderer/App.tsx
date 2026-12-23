import React, { useState, useEffect, useCallback, useRef } from 'react';
import { TrayPopover } from './TrayPopover';
import { SignInPopover } from './SignInPopover';
import type { DerivedTrayMetrics } from '@cognitrack/shared';
import type { TrayStats } from '../electron/preload/index';
import type { AuthSnapshot } from '../electron/main/accounts';

const EMPTY_STATS: TrayStats = {
  isTracking: false, cognitiveLoadPct: 0, totalSwitches: 0, wmCapacityRemaining: 100,
  syncStatus: { pending: 0, syncing: 0, synced: 0, failed: 0, total: 0 },
};

/** Main-process Firebase authentication is the only authority for the tray. */
export default function App() {
  const [state, setState] = useState<AuthSnapshot | null>(null);
  useEffect(() => {
    let mounted = true;
    const apply = (next: AuthSnapshot) => {
      if (mounted) setState(previous => previous && previous.revision > next.revision ? previous : next);
    };
    const unsubscribe = window.electronAPI.onAuthState(apply);
    void window.electronAPI.getAuthState().then(apply).catch(() => apply({ revision: -1, session: null }));
    return () => { mounted = false; unsubscribe(); };
  }, []);
  if (!state) return <div className="popover"><div className="popover__loading">Loading…</div></div>;
  if (!state.session) return <SignInPopover />;
  // New token => new component state: neither cached metrics nor async results
  // from A can be carried into B (even A -> B -> A in one process).
  return <AccountPopover key={state.session.token} token={state.session.token} />;
}

function AccountPopover({ token }: { token: string }) {
  const [stats, setStats] = useState(EMPTY_STATS);
  const [loaded, setLoaded] = useState(false);
  const [derived, setDerived] = useState<DerivedTrayMetrics | null>(null);
  const request = useRef(0);
  const [mobileSyncing, setMobileSyncing] = useState(false);

  const fetchStats = useCallback(async () => {
    try { setStats(await window.electronAPI.getStats(token)); setLoaded(true); }
    catch { console.warn('[popover] Stats unavailable'); }
  }, [token]);
  const fetchDerivedData = useCallback(async () => {
    const id = ++request.current;
    setMobileSyncing(true);
    try {
      const value = await window.electronAPI.getDerivedMetrics(token);
      if (id === request.current) setDerived(value);
    } catch { if (id === request.current) setDerived(null); }
    finally { if (id === request.current) setMobileSyncing(false); }
  }, [token]);
  useEffect(() => {
    void fetchStats();
    void fetchDerivedData();
    const interval = setInterval(() => { void fetchStats(); void fetchDerivedData(); }, 30_000);
    const cleanup = window.electronAPI.onStatsUpdate((owner, data) => {
      if (owner === token) { setStats(data); setLoaded(true); }
    });
    return () => { clearInterval(interval); ++request.current; cleanup(); };
  }, [fetchStats, fetchDerivedData, token]);

  const handlePause = useCallback(async () => {
    const result = await window.electronAPI.pauseTracking(token);
    setStats(prev => ({ ...prev, isTracking: result.isTracking }));
  }, [token]);
  const handleResume = useCallback(async () => {
    const result = await window.electronAPI.resumeTracking(token);
    setStats(prev => ({ ...prev, isTracking: result.isTracking }));
  }, [token]);
  return <TrayPopover stats={stats} loaded={loaded} onPause={handlePause} onResume={handleResume}
    derived={derived} mobileSyncing={mobileSyncing} onSyncMobile={fetchDerivedData} />;
}
