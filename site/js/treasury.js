// The owner points the credits contract's treasury at Stuntman's witness wallet, so
// Stuntman can burn community review fees in full and pass the rest on after each settlement.
import { EXPLORER, connect, encAddress, read, sendTx, short, waitForReceipt, walletError, witnessConfig } from './wallet.js';

const box = document.querySelector('[data-treasury]');
if (box) {
  const field = (k) => box.querySelector(`[data-t="${k}"]`);
  const go = box.querySelector('[data-t-go]');
  const status = box.querySelector('[data-t-status]');
  const say = (msg, bad = false) => {
    status.textContent = msg;
    status.classList.toggle('bad', bad);
  };
  const link = (a) => {
    const el = document.createElement('a');
    el.href = `${EXPLORER}/address/${a}`;
    el.rel = 'noopener';
    el.textContent = short(a);
    el.title = a;
    return el;
  };
  const addr = (hex) => `0x${hex.slice(-40)}`;
  let cfg = null;
  let owner = null;

  const load = async () => {
    cfg = await witnessConfig();
    if (!cfg.credits) throw new Error('No credits contract is set yet.');
    const [treasury, own] = await Promise.all([read(cfg.credits, '0x61d027b3'), read(cfg.credits, '0x8da5cb5b')]);
    owner = addr(own).toLowerCase();
    field('credits').replaceChildren(link(cfg.credits));
    field('treasury').replaceChildren(link(addr(treasury)));
    field('witness').replaceChildren(link(cfg.witness));
    field('forward').replaceChildren(cfg.treasuryForward ? link(cfg.treasuryForward) : 'Not set');
    const done = addr(treasury).toLowerCase() === cfg.witness.toLowerCase();
    go.disabled = done;
    if (done) say('Done. The treasury points at Stuntman, so review fees are burned in full.');
    else say(`Only the contract's owner (${short(owner)}) can do this. It's one transaction.`);
  };

  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const from = await connect();
      if (from.toLowerCase() !== owner) throw new Error(`This wallet isn't the owner. Switch to ${short(owner)}.`);
      say('Confirm the transaction in your wallet.');
      const hash = await sendTx(from, { to: cfg.credits, data: `0xf0f44260${encAddress(cfg.witness)}` });
      say('Waiting for it to confirm...');
      await waitForReceipt(hash);
      await load();
    } catch (err) {
      say(walletError(err), true);
      go.disabled = false;
    }
  });

  load().catch((err) => say(err.message, true));
}
