// Claim a page Stuntman added: sign in with any wallet (who is claiming), put the
// code on the project's site (proof you run it), and Stuntman checks the site now.
import { short, walletError } from './wallet.js';

const box = document.getElementById('claim');
if (box) {
  const project = box.dataset.project;
  const start = box.querySelector('[data-claim-start]');
  const panel = box.querySelector('.claim-panel');
  const KEY = `stuntman-claim:${project}`;
  const saved = () => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? 'null');
    } catch {
      return null;
    }
  };
  const save = (v) => {
    try {
      v ? localStorage.setItem(KEY, JSON.stringify(v)) : localStorage.removeItem(KEY);
    } catch {
      /* private mode: the sign-in lasts for this visit */
    }
  };

  const post = async (body) => {
    const res = await fetch('/api/witness/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project, ...body }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(out.error ?? `Something went wrong (HTTP ${res.status}).`), { status: res.status });
    return out;
  };

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const copyRow = (label, value) => {
    const row = el('div', 'claim-copy');
    row.append(el('span', 'claim-copy-label', label));
    const code = el('code', '', value);
    const btn = el('button', 'btn small', 'Copy');
    btn.type = 'button';
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(value);
        btn.textContent = 'Copied';
        setTimeout(() => (btn.textContent = 'Copy'), 1500);
      } catch {
        btn.textContent = 'Select and copy';
      }
    });
    row.append(code, btn);
    return row;
  };

  const status = el('p', 'claim-status');
  status.setAttribute('role', 'status');
  const say = (text, bad = false) => {
    status.textContent = text;
    status.classList.toggle('bad', bad);
  };

  const showCode = (s) => {
    start.hidden = true;
    panel.hidden = false;
    panel.replaceChildren();
    panel.append(el('p', 'hint', `Signed in as ${short(s.address)}. Add one of these to ${s.host}, then check.`));
    panel.append(copyRow(`A file at ${s.file.replace(/^https:\/\//, '')}`, s.fileContent));
    panel.append(copyRow('Or a tag in your homepage <head>', s.meta));
    const check = el('button', 'btn primary', 'Check my site');
    check.type = 'button';
    const out = el('button', 'btn', 'Sign out');
    out.type = 'button';
    out.addEventListener('click', () => {
      save(null);
      panel.hidden = true;
      start.hidden = false;
      say('');
    });
    check.addEventListener('click', async () => {
      check.disabled = true;
      say(`Checking ${s.host}...`);
      try {
        await post({ step: 'verify', token: s.token });
        save(null);
        say('Verified. Updating the page...');
        location.replace(`${location.pathname}?verified=${Date.now()}`);
      } catch (err) {
        if (err.status === 401) save(null);
        say(err.message, true);
        check.disabled = false;
      }
    });
    const actions = el('div', 'claim-actions');
    actions.append(check, out);
    panel.append(actions, status);
  };

  // No wallet in this browser (a phone's Safari or Chrome): open this page inside a wallet app,
  // where signing in carries on by itself.
  const pickWallet = () => {
    const here = new URL(location.href);
    here.search = '?claim=1';
    here.hash = 'claim';
    const url = here.toString();
    const wallets = [
      ['MetaMask', `https://link.metamask.io/dapp/${url.replace(/^https?:\/\//, '')}`],
      ['Coinbase Wallet', `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(url)}`],
      ['Trust Wallet', `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(url)}`],
    ];
    panel.hidden = false;
    panel.replaceChildren(el('p', 'hint', 'Choose your wallet to open this page in it and sign in there.'));
    const picks = el('div', 'wallet-picks');
    for (const [name, href] of wallets) {
      const a = el('a', 'btn', name);
      a.href = href;
      a.rel = 'noopener';
      picks.append(a);
    }
    const copy = el('button', 'btn', 'Copy link for another wallet');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(url);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = url;
      }
    });
    picks.append(copy);
    panel.append(picks);
  };

  const signIn = async () => {
    if (!window.ethereum) return pickWallet();
    start.disabled = true;
    try {
      const [address] = await window.ethereum.request({ method: 'eth_requestAccounts' });
      if (!address) throw new Error('The wallet did not share an account.');
      const challenge = await post({ step: 'start', address });
      const hex = `0x${Array.from(new TextEncoder().encode(challenge.message), (b) => b.toString(16).padStart(2, '0')).join('')}`;
      const signature = await window.ethereum.request({ method: 'personal_sign', params: [hex, address] });
      const session = await post({ step: 'signin', nonce: challenge.nonce, signature });
      save(session);
      showCode(session);
    } catch (err) {
      panel.hidden = false;
      panel.replaceChildren(status);
      say(err.status ? err.message : walletError(err), true);
    } finally {
      start.disabled = false;
    }
  };

  start.addEventListener('click', signIn);
  const s = saved();
  if (s?.token) showCode(s);
  else if (new URLSearchParams(location.search).get('claim') === '1' && window.ethereum) {
    box.scrollIntoView({ block: 'start' });
    signIn();
  }
}
