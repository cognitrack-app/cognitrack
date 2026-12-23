import type { AccountLease } from './accounts';
import type { SQLiteStore } from './sqliteStore';
import { resolvePhoneMetrics, type SessionDocument } from '@cognitrack/shared';
import { getTodayDateString } from './utils';

type ReadOwner = { lease: AccountLease; store: SQLiteStore };

/** Account-bound query handlers, independent of Electron and Firebase transport. */
export function createAccountRequests<T extends ReadOwner>(
  match: (token: unknown) => T | null,
  fetchSession: (uid: string, date: string) => Promise<Pick<SessionDocument, 'phoneMetrics' | 'phoneMetricsByDevice'> | null>,
) {
  return {
    range(token: unknown, from: string, to: string) {
      const owner = match(token);
      return owner ? owner.store.getSessionsInRange(owner.lease.uid, from, to) : [];
    },
    async mobile(token: unknown, date = getTodayDateString()) {
      const owner = match(token);
      if (!owner) return null;
      try {
        const session = await fetchSession(owner.lease.uid, date);
        // Recheck the same resource and token after the asynchronous call.
        if (match(token) !== owner || !session) return null;
        const phone = resolvePhoneMetrics({ ...session, date });
        return phone ? {
          ...phone,
          totalScreenTimeMin: phone.totalScreenTime * 60,
          appSwitches: phone.totalSwitches,
        } : null;
      } catch {
        console.warn('[sync] Mobile metrics fetch failed');
        return null;
      }
    },
  };
}
