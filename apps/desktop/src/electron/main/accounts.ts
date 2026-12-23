import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { SQLiteStore } from './sqliteStore';
import { openDesktopSync } from './desktopSync';
import { persistBatch } from './batchProcessor';
import type { DesktopSyncPayload } from '@cognitrack/shared';

export type AuthRequest =
  | { kind: 'email'; email: string; password: string }
  | { kind: 'google'; idToken: string | null; accessToken: string | null };

export interface AuthBackend {
  currentUid(): string | null;
  signIn(request: AuthRequest): Promise<string>;
  signOut(): Promise<void>;
}

export interface AuthSnapshot {
  revision: number;
  session: { uid: string; token: string } | null;
}

function nonempty(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit;
}

export function validateAuthRequest(value: unknown): AuthRequest {
  if (!value || typeof value !== 'object') throw new Error('Invalid sign-in request');
  const request = value as Record<string, unknown>;
  if (request.kind === 'email' && nonempty(request.email, 320) && nonempty(request.password, 4096)) {
    return { kind: 'email', email: request.email, password: request.password };
  }
  if (request.kind === 'google' &&
      (request.idToken === null || nonempty(request.idToken, 16384)) &&
      (request.accessToken === null || nonempty(request.accessToken, 16384)) &&
      (request.idToken || request.accessToken)) {
    return { kind: 'google', idToken: request.idToken as string | null, accessToken: request.accessToken as string | null };
  }
  throw new Error('Invalid sign-in request');
}

/** An immutable account/installation identity with a revocable process lifetime. */
export class AccountLease {
  readonly token = randomUUID();
  private revoked = false;

  constructor(readonly uid: string, readonly deviceId: string, private readonly currentUid: () => string | null) {
    if (!uid || !deviceId) throw new Error('Missing account identity');
  }

  isCurrent(): boolean { return !this.revoked && this.currentUid() === this.uid; }
  revoke(): void { this.revoked = true; }
  requireCurrent(): void {
    if (!this.isCurrent()) throw new Error('Account session is retired');
  }

  databaseDirectory(profile: string): string {
    const key = createHash('sha256').update(JSON.stringify([this.uid, this.deviceId])).digest('hex');
    return path.join(profile, 'accounts-v1', key);
  }
}

interface OwnedResource {
  lease: AccountLease;
  close(): void;
}

/** Serialize Firebase credential operations, but revoke resources before awaiting sign-out. */
export class AccountController<T extends OwnedResource> {
  private resource: T | null = null;
  private revision = 0;
  private operations: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly backend: AuthBackend,
    private readonly deviceId: string,
    private readonly create: (lease: AccountLease) => T,
    private readonly changed: () => void = () => {},
  ) {}

  get current(): T | null { return this.resource?.lease.isCurrent() ? this.resource : null; }
  snapshot(): AuthSnapshot {
    const lease = this.current?.lease;
    return { revision: this.revision, session: lease ? { uid: lease.uid, token: lease.token } : null };
  }

  match(token: unknown): T | null {
    const resource = this.current;
    return resource && token === resource.lease.token ? resource : null;
  }

  retire(): void {
    this.revision++;
    const old = this.resource;
    this.resource = null;
    old?.lease.revoke();
    try { old?.close(); }
    catch { console.warn('[account] Could not finish local account cleanup'); }
    finally { this.changed(); }
  }

  checkAuth(): void {
    if (this.resource && !this.resource.lease.isCurrent()) this.retire();
  }

  private serialize<R>(action: () => Promise<R>): Promise<R> {
    const result = this.operations.then(action);
    this.operations = result.catch(() => {});
    return result;
  }

  signIn(raw: unknown): Promise<boolean> {
    const request = validateAuthRequest(raw);
    this.retire();
    const revision = this.revision;
    return this.serialize(async () => {
      if (revision !== this.revision) return false;
      try {
        await this.backend.signOut();
        if (revision !== this.revision) return false;
        const uid = await this.backend.signIn(request);
        if (revision !== this.revision) {
          await this.backend.signOut();
          return false;
        }
        if (!uid || this.backend.currentUid() !== uid) throw new Error('Main-process authentication failed');
        const lease = new AccountLease(uid, this.deviceId, () => this.backend.currentUid());
        this.resource = this.create(lease);
        this.revision++;
        this.changed();
        return true;
      } catch (error) {
        if (this.resource) this.retire();
        await this.backend.signOut().catch(() => {});
        throw error;
      }
    });
  }

  signOut(): Promise<void> {
    this.retire();
    return this.serialize(() => this.backend.signOut());
  }
}

interface StorageOptions {
  online: () => boolean;
  writeSession: (uid: string, date: string, deviceId: string, payload: DesktopSyncPayload) => Promise<void>;
}

/** Open ONLY the authenticated owner's databases; legacy userData/db is never opened here. */
export function openAccountStorage(profile: string, lease: AccountLease, options: StorageOptions) {
  lease.requireCurrent();
  const directory = lease.databaseDirectory(profile);
  const store = new SQLiteStore(directory);
  try {
    const sync = openDesktopSync(directory, {
      getOnlineStatus: () => lease.isCurrent() && options.online(),
      writeSessionFn: async (uid, date, deviceId, payload) => {
        lease.requireCurrent();
        if (uid !== lease.uid || deviceId !== lease.deviceId || payload.deviceId !== deviceId || payload.date !== date) {
          throw new Error('Queued payload does not belong to this account and installation');
        }
        await options.writeSession(uid, date, deviceId, payload);
        lease.requireCurrent();
      },
    });
    // A previous crash or logout may leave raw events without a queued summary.
    // Recompute only dates whose raw events are newer than their local snapshot.
    const persistUnprocessed = () => {
      for (const date of store.getUnprocessedEventDates()) {
        persistBatch(store, sync.engine, lease.uid, lease.deviceId, null, null, date);
      }
    };
    try { persistUnprocessed(); } catch (error) { sync.close(); throw error; }
    let closed = false;
    return {
      lease, store, sync,
      close() {
        if (closed) return;
        closed = true;
        lease.revoke();
        // The lease is already revoked. This local computation cannot trigger
        // a cloud write, but preserves the final partial day's activity for A.
        try { persistUnprocessed(); }
        finally { try { sync.close(); } finally { store.close(); } }
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
