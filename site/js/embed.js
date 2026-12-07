// The hosted Simulate embed (/embed/<app>): runs the app's scripted practice flow
// from the browser. Each step's calls are simulated together at the latest block
// of Robinhood Chain with practice balances. Nothing is signed or broadcast.
import { rpcBatch, failureReason } from './take.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const flow = JSON.parse(document.getElementById('embed-flow')?.textContent || 'null');
const list = document.getElementById('embed-takes');
const button = document.getElementById('embed-run');

function item(n, label, state, why = '', gas = '') {
  const chip = state === 'filled' ? '<span class="chip">Filled</span>' : state === 'failed' ? '<span class="chip bad">Failed</span>' : '<span class="chip wait">Simulating</span>';
  return `<li class="sheet"><div class="take-title"><h3>Take ${n}</h3>${chip}</div><p class="take-summary">${esc(label)}${why ? `<span class="why">${esc(why)}</span>` : ''}</p>${gas ? `<p class="embed-gas">Gas ${esc(gas)} units. Broadcast: never.</p>` : ''}</li>`;
}

async function run() {
  if (!flow || !list) return;
  button.disabled = true;
  list.innerHTML = '';
  for (const [i, step] of flow.steps.entries()) {
    list.insertAdjacentHTML('beforeend', item(i + 1, step.label, 'wait'));
    const slot = list.lastElementChild;
    let html;
    try {
      const [r] = await rpcBatch([['eth_simulateV1', [{ blockStateCalls: [{ stateOverrides: step.overrides, calls: step.calls }], validation: false }, 'latest']]]);
      if (r.error) throw new Error(r.error.message);
      const calls = r.result[0].calls;
      const bad = calls.find((c) => c.status !== '0x1');
      const gas = calls.reduce((s, c) => s + BigInt(c.gasUsed || '0x0'), 0n).toLocaleString('en-US');
      html = bad ? item(i + 1, step.label, 'failed', failureReason(bad), gas) : item(i + 1, step.label, 'filled', '', gas);
    } catch (e) {
      html = item(i + 1, step.label, 'failed', e.message || 'The simulation could not run.');
    }
    slot.outerHTML = html;
  }
  button.disabled = false;
  button.textContent = 'Run it again';
}

button?.addEventListener('click', run);
