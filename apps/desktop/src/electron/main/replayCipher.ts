import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { TimelineDevice } from '@cognitrack/shared';

export interface ReplayDevice extends TimelineDevice {
  generation: string;
  key: Uint8Array;
}

const MAX_BYTES = 5 * 1024 * 1024;
export const digest = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
export const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
export const identity = (d: ReplayDevice) => [d.deviceId, d.deviceType, d.generation];

/** Fixed account and enrollment context, never serialized onto the channel.
 * Layout: 12-byte random nonce, ciphertext, 16-byte authentication tag. */
export class ReplayCipher {
  private readonly account: string;
  constructor(uid: string) { this.account = digest(uid); }

  private context(purpose: string, from: ReplayDevice, to: ReplayDevice, metadata: unknown): Buffer {
    return encode(['cognitrack-replay-v1', this.account, purpose, identity(from), identity(to), metadata]);
  }

  seal(key: Uint8Array, value: unknown, purpose: string, from: ReplayDevice, to: ReplayDevice, metadata: unknown = null): Buffer {
    const plaintext = encode(value);
    if (plaintext.length > MAX_BYTES) throw new Error('Replay payload too large');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(this.context(purpose, from, to, metadata));
    return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }

  open(key: Uint8Array, bytes: Uint8Array, purpose: string, from: ReplayDevice, to: ReplayDevice, metadata: unknown = null): unknown {
    if (!(bytes instanceof Uint8Array) || bytes.length < 29 || bytes.length > MAX_BYTES + 28) {
      throw new Error('Invalid replay envelope');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(this.context(purpose, from, to, metadata));
    decipher.setAuthTag(bytes.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
  }
}
