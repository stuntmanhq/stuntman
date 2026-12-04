// Economics page: live numbers from the witness and the credits contract.
import { EXPLORER, api, formatUnits, short, when } from './wallet.js';

const $ = (s) => document.querySelector(s);
const set = (sel, text) => {
  const el = $(sel);
  if (el) el.textContent = text;
};
const link = (sel, href, text) => {
  const el = $(sel);
  if (!el) return;
  const a = document.createElement('a');
  a.href = href;
  a.rel = 'noopener';
  a.textContent = text;
  el.replaceChildren(a);
};

async function load() {
  let config;
  let stats;
  try {
    [config, stats] = await Promise.all([api('/api/witness/config'), api('/api/witness/stats')]);
  } catch (err) {
    $('[data-loading]').hidden = true;
    const e = $('[data-error]');
    e.textContent = 'Live numbers are not available right now.';
    e.hidden = false;
    set('[data-a="witness"]', 'Not available');
    return;
  }
  for (const el of document.querySelectorAll('[data-free]')) el.textContent = String(config.freeTakes);
  for (const el of document.querySelectorAll('[data-burn]')) el.textContent = String((stats.chain?.burnBps ? Number(stats.chain.burnBps) : config.burnBps) / 100);
  set('[data-price-usd]', `$${config.takePriceUsd}`);

  const sym = config.symbol ?? 'tokens';
  const tok = (v) => (config.decimals === null || config.decimals === undefined ? '0' : `${formatUnits(v ?? '0', config.decimals)} ${sym}`);
  set('[data-k="agents"]', stats.agents.toLocaleString('en-US'));
  set('[data-k="takes"]', stats.takes.simulated.toLocaleString('en-US'));
  set('[data-k="charged"]', config.billing ? tok(stats.chain?.charged ?? stats.charged) : 'Free until launch');
  set('[data-k="burned"]', config.billing ? tok(stats.chain?.burned ?? '0') : 'Starts at launch');
  set('[data-k="treasury"]', config.billing ? tok(stats.chain?.toTreasury ?? '0') : 'Starts at launch');
  set('[data-k="settlements"]', stats.settlements.toLocaleString('en-US'));
  const last = stats.lastSettlement;
  if (!last) set('[data-k="last"]', 'None yet');
  else if (last.txs?.length) link('[data-k="last"]', `${EXPLORER}/tx/${last.txs[0]}`, when(last.at));
  else set('[data-k="last"]', `${when(last.at)}, kept off chain until launch`);

  if (config.token) link('[data-a="token"]', `${EXPLORER}/token/${config.token}`, short(config.token));
  if (config.credits) link('[data-a="credits"]', `${EXPLORER}/address/${config.credits}`, short(config.credits));
  link('[data-a="witness"]', `${EXPLORER}/address/${config.witness}`, short(config.witness));

  $('[data-loading]').hidden = true;
  $('[data-stats]').hidden = false;
}

load();
