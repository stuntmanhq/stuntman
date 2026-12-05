// Deploy page: deploys StuntmanCredits from the connected wallet. It goes
// through the standard deterministic deployer, so the wallet only sends an
// ordinary transaction (some mobile wallets can't send a plain deployment).
import { CREDITS_BYTECODE } from './credits.generated.js';
import { EXPLORER, api, connect, encAddress, encUint, isAddress, rpc, sendTx, waitForReceipt, walletError } from './wallet.js';

// Arachnid's deterministic deployment proxy: input is a 32-byte salt followed
// by creation code; it creates the contract with CREATE2 and returns its address.
const DEPLOYER = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

const $ = (s) => document.querySelector(s);
const status = (text, bad = false) => {
  const el = $('[data-deploy-status]');
  el.textContent = text;
  el.classList.toggle('bad', bad);
};

api('/api/witness/config')
  .then((c) => {
    if (c.token && !$('#d-token').value) $('#d-token').value = c.token;
    if (c.witness && !$('#d-operator').value) $('#d-operator').value = c.witness;
    if (c.burnBps !== undefined) $('#d-burn').value = String(c.burnBps / 100);
  })
  .catch(() => {});

function salt() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

$('[data-deploy]').addEventListener('submit', async (e) => {
  e.preventDefault();
  const token = $('#d-token').value.trim();
  const treasury = $('#d-treasury').value.trim();
  const operator = $('#d-operator').value.trim();
  const ownerInput = $('#d-owner').value.trim();
  const burn = Number($('#d-burn').value);
  if (![token, treasury, operator].every(isAddress)) return status('Each address must be 0x followed by 40 characters.', true);
  if (ownerInput && !isAddress(ownerInput)) return status('The owner must be 0x followed by 40 characters, or left empty.', true);
  if (!Number.isFinite(burn) || burn < 0 || burn > 100) return status('The burned share must be between 0 and 100.', true);
  const btn = e.submitter ?? $('[data-deploy] button');
  btn.disabled = true;
  try {
    const from = await connect();
    const owner = ownerInput || from;
    if ((await rpc('eth_getCode', [DEPLOYER, 'latest'])) === '0x') throw new Error('The deployer contract is missing on this network.');
    const args = encAddress(token) + encAddress(owner) + encAddress(treasury) + encAddress(operator) + encUint(Math.round(burn * 100));
    const data = `0x${salt()}${CREDITS_BYTECODE.slice(2)}${args}`;
    // The deployer returns the new address; ask for it before sending.
    const ret = await rpc('eth_call', [{ from, to: DEPLOYER, data }, 'latest']);
    const address = `0x${ret.replace(/^0x/, '').slice(-40)}`;
    if (!isAddress(address) || /^0x0{40}$/.test(address)) throw new Error('The deployment would fail. Check the addresses and try again.');
    status('Confirm the deployment in your wallet...');
    const hash = await sendTx(from, { to: DEPLOYER, data, value: '0x0' });
    status('Waiting for the deployment to confirm...');
    await waitForReceipt(hash);
    if ((await rpc('eth_getCode', [address, 'latest'])) === '0x') throw new Error('The transaction confirmed but no contract was created.');
    const a = document.createElement('a');
    a.href = `${EXPLORER}/address/${address}`;
    a.rel = 'noopener';
    a.textContent = address;
    const el = $('[data-deploy-status]');
    el.classList.remove('bad');
    el.replaceChildren('Deployed at ', a, '. Send this address to finish the launch.');
  } catch (err) {
    status(walletError(err), true);
  } finally {
    btn.disabled = false;
  }
});
