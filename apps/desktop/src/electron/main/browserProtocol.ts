export type BrowserFamily = 'chrome' | 'edge' | 'brave';
export type BrowserObservation = { seq: number; at: number } & (
  { kind: 'blur' } | { kind: 'focus' | 'activate' | 'snapshot'; windowId: number; tabId: number }
);
export interface BrowserSignal {
  browser: BrowserFamily;
  connectionId: string;
  continuous: boolean;
  observation: BrowserObservation;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function parseBrowserPair(value: unknown): BrowserFamily | null {
  if (!isRecord(value) || !exact(value, ['browser'])) return null;
  return value.browser === 'chrome' || value.browser === 'edge' || value.browser === 'brave' ? value.browser : null;
}

export function parseBrowserObservation(value: unknown, now: number): BrowserObservation | null {
  if (!isRecord(value) || !integer(value.seq) || value.seq === 0 || !integer(value.at) || value.at > now + 500 || now - value.at > 2_500) return null;
  const { seq, at, kind } = value;
  if (kind === 'blur' && exact(value, ['seq','at','kind'])) return { seq, at, kind };
  if ((kind === 'focus' || kind === 'activate' || kind === 'snapshot') && exact(value, ['seq','at','kind','windowId','tabId']) && integer(value.windowId) && integer(value.tabId)) {
    return { seq, at, kind, windowId: value.windowId, tabId: value.tabId };
  }
  return null;
}
