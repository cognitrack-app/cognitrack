import { createBrowserClient } from './client.mjs';

const client = createBrowserClient(chrome);
const safe = promise => { void promise.catch(() => {}); };
chrome.tabs.onActivated.addListener(info => safe(client.activation(info)));
chrome.windows.onFocusChanged.addListener(windowId => safe(client.focus(windowId)));
const alarmName = 'cognitrack-snapshot';
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === alarmName) safe(client.snapshot()); });
safe(chrome.alarms.get(alarmName).then(alarm => { if (!alarm) chrome.alarms.create(alarmName, { periodInMinutes: 1 }); }));

// No content scripts or externally connectable messages. Only the extension's
// own popup can request pairing or disconnection.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return false;
  const operation = message?.kind === 'connect' ? client.connect(message.code, message.browser) :
    message?.kind === 'disconnect' ? client.disconnect() : message?.kind === 'status' ? Promise.resolve() : null;
  if (!operation) return false;
  void operation.then(() => client.status()).then(status => respond({ ok: true, ...status }))
    .catch(error => respond({ ok: false, error: error instanceof Error ? error.message : 'Pairing failed.' }));
  return true;
});
