const status = document.getElementById('status');
const form = document.getElementById('pair');
const code = document.getElementById('code');
const browser = document.getElementById('browser');
const connect = document.getElementById('connect');
const disconnect = document.getElementById('disconnect');
async function call(message) {
  connect.disabled = disconnect.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage(message);
    if (!result?.ok) throw Error(result?.error || 'Pairing unavailable.');
    status.textContent = result.paired ? 'Paired for this browser session. Re-pair after desktop sign-out or restart.' : 'Not paired.';
    disconnect.hidden = !result.paired;
    if (result.browser) browser.value = result.browser;
  } catch (error) { status.textContent = error.message || 'Pairing unavailable.'; }
  finally { connect.disabled = disconnect.disabled = false; code.value = ''; }
}
form.addEventListener('submit', event => { event.preventDefault(); void call({ kind: 'connect', code: code.value, browser: browser.value }); });
disconnect.addEventListener('click', () => { void call({ kind: 'disconnect' }); });
void call({ kind: 'status' });
