const KEY = 'cognitrackPairingV1';
const BROWSERS = new Set(['chrome', 'edge', 'brave']);
const tokenPattern = /^[a-f0-9]{64}$/;
const id = value => Number.isSafeInteger(value) && value >= 0;
const validPort = value => Number.isInteger(value) && value > 0 && value <= 65535;

function parseCode(code, browser) {
  const match = typeof code === 'string' && /^ct1:(\d{1,5}):([a-f0-9]{64})$/.exec(code.trim());
  if (!match || !validPort(Number(match[1])) || !BROWSERS.has(browser)) throw Error('Copy a fresh pairing code from CogniTrack and select your browser.');
  return { port: Number(match[1]), key: match[2], browser };
}
function validPair(value) {
  return value && validPort(value.port) && tokenPattern.test(value.token) && BROWSERS.has(value.browser) && id(value.seq);
}
function focusedNormal(window) {
  return window && window.focused === true && window.type === 'normal' && window.incognito !== true && id(window.id);
}

/** Only Chrome API and transport are injected for tests. The worker's
 * session-scoped pairing/sequence is retained across MV3 worker restarts. */
export function createBrowserClient(api, transport = fetch, now = Date.now) {
  let tail = Promise.resolve(), pending = 0, overflow = false, overflowNotified = false;
  const storage = api.storage.session;
  async function getPair() {
    const value = (await storage.get(KEY))[KEY];
    return validPair(value) ? value : null;
  }
  async function post(port, endpoint, key, body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      return await transport(`http://127.0.0.1:${port}/v1/${endpoint}`, {
        method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: controller.signal,
      });
    } finally { clearTimeout(timeout); }
  }
  function ordered(action, bounded = false) {
    if (bounded && pending >= 32) { overflow = true; return Promise.resolve(); }
    pending++;
    const result = tail.then(async () => {
      if (overflow) {
        if (!overflowNotified) { overflowNotified = true; await send({ kind: 'blur', at: now() }); }
        // Drop the queued burst as well as the overflowed events. Otherwise
        // an old baseline could survive across the dropped tail.
        if (bounded) return;
      }
      return action();
    });
    const settled = result.finally(() => {
      pending--;
      if (pending === 0) { overflow = false; overflowNotified = false; }
    });
    tail = settled.catch(() => {});
    return settled;
  }
  async function send(observation) {
    const pair = await getPair();
    if (!pair) return;
    // Do not buffer historical activity. A stale/overflowed input invalidates
    // continuity rather than becoming a delayed switch in the new context.
    if (now() - observation.at > 2000 || observation.at > now() + 500) observation = { kind: 'blur', at: now() };
    if (pair.seq >= Number.MAX_SAFE_INTEGER) { await storage.remove(KEY); return; }
    const seq = pair.seq + 1;
    await storage.set({ [KEY]: { ...pair, seq } });
    try {
      const response = await post(pair.port, 'observe', pair.token, { ...observation, seq });
      if (response.status === 401 || response.status === 403) await storage.remove(KEY);
      // A transport failure or 400/409 is not replayed. The next successfully
      // received sequence will be discontinuous at the desktop boundary.
    } catch { /* No retry of past events. */ }
  }
  async function snapshot(windowId, kind = 'snapshot', at = now()) {
    if (!(await getPair())) return;
    try {
      const window = windowId === undefined ? await api.windows.getLastFocused({ windowTypes: ['normal'] }) :
        windowId === api.windows.WINDOW_ID_NONE ? null : await api.windows.get(windowId);
      if (!focusedNormal(window)) { await send({ kind: 'blur', at }); return; }
      const [tab] = await api.tabs.query({ active: true, windowId: window.id });
      if (!id(tab?.id) || !focusedNormal(await api.windows.get(window.id))) { await send({ kind: 'blur', at }); return; }
      await send({ kind, at, windowId: window.id, tabId: tab.id });
    } catch { await send({ kind: 'blur', at }); }
  }
  return {
    connect(code, browser) { return ordered(async () => {
      const input = parseCode(code, browser), old = await getPair();
      let response;
      try { response = await post(input.port, 'pair', input.key, { browser }); }
      catch { throw Error('Cannot reach CogniTrack. Sign in on desktop and copy a fresh code.'); }
      if (!response.ok) throw Error('Pairing rejected. Copy a fresh code from CogniTrack.');
      const { token } = await response.json();
      if (typeof token !== 'string' || !tokenPattern.test(token)) throw Error('Invalid pairing response.');
      if (old) { try { await post(old.port, 'disconnect', old.token, {}); } catch { /* Desktop logout revokes it. */ } }
      await storage.set({ [KEY]: { port: input.port, token, browser, seq: 0 } });
      await snapshot(undefined);
    }); },
    disconnect() { return ordered(async () => {
      const pair = await getPair();
      await storage.remove(KEY);
      if (pair) { try { await post(pair.port, 'disconnect', pair.token, {}); } catch { /* Local unpair still succeeds. */ } }
    }); },
    async status() { const pair = await getPair(); return pair ? { paired: true, browser: pair.browser } : { paired: false }; },
    activation({ windowId, tabId }) {
      const at = now();
      return ordered(async () => {
        if (!(await getPair()) || !id(windowId) || !id(tabId)) return;
        try {
          if (focusedNormal(await api.windows.get(windowId))) await send({ kind: 'activate', at, windowId, tabId });
        } catch { await send({ kind: 'blur', at }); }
      }, true);
    },
    focus(windowId) { const at = now(); return ordered(() => snapshot(windowId, 'focus', at), true); },
    snapshot() { const at = now(); return ordered(() => snapshot(undefined, 'snapshot', at), true); },
  };
}
