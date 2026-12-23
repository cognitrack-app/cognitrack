import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Random installation identity. No hardware GUID, shell command, or PII. */
export function getDeviceId(profile: string): string {
  fs.mkdirSync(profile, { recursive: true });
  const filename = path.join(profile, 'installation-id-v1.txt');
  function read(): string {
    const id = fs.readFileSync(filename, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Invalid installation identity; preserve data and repair the profile');
    return id;
  }
  if (fs.existsSync(filename)) return read();
  const id = randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(filename, id, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return read();
    throw error;
  }
}
