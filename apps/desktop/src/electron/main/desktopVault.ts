import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SafeStorage } from 'electron';
import type { AccountLease } from './accounts';

export interface DesktopVault {
  read(): string | undefined;
  write(value: string): void;
  remove(): void;
}

/** Call with Electron safeStorage after app readiness. No plaintext fallback. */
export function desktopVault(owner: AccountLease, profile: string,
  os: Pick<SafeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'>,
  platform = process.platform): DesktopVault {
  const directory = owner.databaseDirectory(profile);
  const target = path.join(directory, 'peer-v1.bin');
  function check() {
    owner.requireCurrent();
    if (!['darwin', 'win32'].includes(platform) || !os.isEncryptionAvailable()) {
      throw new Error('Device key storage unavailable');
    }
  }
  return {
    read() {
      check();
      try {
        return os.decryptString(fs.readFileSync(target));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw new Error('Cannot read device enrollment');
      }
    },
    write(value) {
      check();
      const sealed = os.encryptString(value);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const tmp = target + '.' + randomUUID();
      try {
        fs.writeFileSync(tmp, sealed, { flag: 'wx', mode: 0o600, flush: true });
        check();
        fs.renameSync(tmp, target);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    },
    remove() {
      check();
      fs.rmSync(target, { force: true });
    },
  };
}
