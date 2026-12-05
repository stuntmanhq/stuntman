// A witnessed agent's public record: /a/<address>.
import { EXPLORER, api, formatUnits, isAddress, short, when } from './wallet.js';

const $ = (s) => document.querySelector(s);
const address = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() ?? '');

function missing(text) {
  $('[data-loading]').hidden = true;
  $('[data-missing-text]').textContent = text;
  $('[data-missing]').hidden = false;
}

function row(key, value) {
  const el = $(`[data-r="${key}"]`);
  if (el) el.textContent = value;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function takeItem(t) {
  const li = el('li', 'take-item');
  const top = el('div', 'take-top');
  top.append(el('span', 'take-id', `Take ${t.take.id}`));
  const label = t.take.status === 'filled' ? 'Filled' : t.take.status === 'reverted' ? 'Failed' : 'Refused';
  top.append(el('span', t.take.status === 'filled' ? 'chip' : 'chip bad', label));
  li.append(top);
  li.append(el('p', 'take-line', t.take.summary));
  if (t.take.reason && t.take.status !== 'filled') li.append(el('p', 'take-why', t.take.reason));
  const meta = el('p', 'take-meta', `${when(t.take.at)}  ·  block ${Number(t.take.blockNumber).toLocaleString('en-US')}`);
  li.append(meta);
  const details = el('details', 'take-proof');
  details.append(el('summary', '', 'Signature'));
  const dl = el('dl', 'rows');
  const add = (k, v) => {
    dl.append(el('dt', '', k));
    dl.append(el('dd', '', v));
  };
  add('Digest', t.digest);
  add('Signature', t.signature);
  add('Witness', t.witness);
  add('Practice hash', t.take.txHash);
  details.append(dl);
  const fields = el('pre', 'code small');
  fields.textContent = JSON.stringify(t.signed, null, 2);
  details.append(el('p', 'hint', 'Signed fields (the digest is keccak-256 of these as compact JSON):'));
  details.append(fields);
  li.append(details);
  return li;
}

async function load() {
  if (!isAddress(address)) return missing('That is not a wallet address.');
  $('[data-title]').textContent = short(address);
  document.title = `Witnessed record ${short(address)}: Stuntman`;
  let rec;
  let config = null;
  try {
    [rec, config] = await Promise.all([api(`/api/witness/agent?address=${address}&limit=200`), api('/api/witness/config').catch(() => null)]);
  } catch (err) {
    return missing('The record could not be loaded right now. Try again in a minute.');
  }
  if (rec.found === false) return missing('No witnessed agent has this address yet.');
  const n = (v) => Number(v).toLocaleString('en-US');
  row('account', rec.account);
  row('simulated', n(rec.counts.simulated));
  row('filled', n(rec.counts.filled));
  row('reverted', n(rec.counts.reverted));
  row('rejected', n(rec.counts.rejected));
  row('since', rec.first ? when(rec.first) : rec.since ? when(rec.since) : 'No takes yet');
  row('last', rec.last ? when(rec.last) : 'No takes yet');
  row('funds', rec.funds.length ? rec.funds.map((f) => `${formatUnits(f.amount, f.decimals)} ${f.symbol}`).join(', ') : 'None');
  // Priors' credit record, in Priors' own terms: loans repaid and whether it defaulted, nothing more.
  const pr = $('[data-r="priors"]');
  if (!rec.priors) pr.textContent = 'Could not be read right now';
  else if (rec.priors.none) pr.textContent = 'No record on Priors';
  else {
    pr.replaceChildren();
    for (const ag of rec.priors.agents) {
      const line = el('span', 'priors-line');
      const link = el('a', '', `Agent #${ag.agentId}`);
      link.href = ag.page;
      link.rel = 'noopener';
      line.append(link, `: ${ag.loansRepaid} ${ag.loansRepaid === 1 ? 'loan' : 'loans'} repaid, ${ag.defaulted ? 'has defaulted' : 'never defaulted'}`);
      pr.append(line);
    }
    if (rec.priors.more) pr.append(el('span', 'priors-line', `And ${rec.priors.more} more.`));
    pr.append(el('span', 'priors-line hint', 'A record, not a review.'));
  }
  const w = $('[data-r="witness"]');
  const a = el('a', '', short(rec.witness));
  a.href = `${EXPLORER}/address/${rec.witness}`;
  a.rel = 'noopener';
  w.replaceChildren(a);
  if (config && config.witness && config.witness.toLowerCase() !== rec.witness.toLowerCase()) w.append(' (not the current witness)');

  const list = $('[data-takes]');
  for (const t of rec.takes) list.append(takeItem(t));
  $('[data-none]').hidden = rec.takes.length > 0;
  $('[data-more]').hidden = rec.takes.length < 200;
  $('[data-loading]').hidden = true;
  $('[data-record]').hidden = false;
}

load();
