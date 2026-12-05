// Deploy page: deploys StuntmanCredits from the connected wallet.
import { CREDITS_BYTECODE } from './credits.generated.js';
import { EXPLORER, api, connect, encAddress, encUint, isAddress, sendTx, waitForReceipt, walletError } from './wallet.js';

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

$('[data-deploy]').addEventListener('submit', async (e) => {
  e.preventDefault();
  const token = $('#d-token').value.trim();
  const treasury = $('#d-treasury').value.trim();
  const operator = $('#d-operator').value.trim();
  const burn = Number($('#d-burn').value);
  const owner = $('#d-owner').value.trim();
  if (owner && !isAddress(owner)) return status('The owner must be 0x followed by 40 characters, or left empty.', true);
  if (![token, treasury, operator].every(isAddress)) return status('Each address must be 0x followed by 40 characters.', true);
  if (!Number.isFinite(burn) || burn < 0 || burn > 100) return status('The burned share must be between 0 and 100.', true);
  const btn = e.submitter ?? $('[data-deploy] button');
  btn.disabled = true;
  try {
    const from = await connect();
    const args = encAddress(token) + encAddress(treasury) + encAddress(operator) + encUint(Math.round(burn * 100));
    status('Confirm the deployment in your wallet...');
    const hash = await sendTx(from, { data: CREDITS_BYTECODE + args });
    status('Waiting for the deployment to confirm...');
    const receipt = await waitForReceipt(hash);
    if (owner && owner.toLowerCase() !== from.toLowerCase()) {
      status('Deployed. Now confirm handing ownership to the new owner...');
      const h2 = await sendTx(from, { to: receipt.contractAddress, data: `0xf2fde38b${encAddress(owner)}` });
      status('Waiting for the ownership change to confirm...');
      await waitForReceipt(h2);
    }
    const a = document.createElement('a');
    a.href = `${EXPLORER}/address/${receipt.contractAddress}`;
    a.rel = 'noopener';
    a.textContent = receipt.contractAddress;
    const el = $('[data-deploy-status]');
    el.classList.remove('bad');
    el.replaceChildren('Deployed at ', a, owner ? ', owned by the address you named. Send this address to finish the launch.' : '. Send this address to finish the launch.');
  } catch (err) {
    status(walletError(err), true);
  } finally {
    btn.disabled = false;
  }
});
