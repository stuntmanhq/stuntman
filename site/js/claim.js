// Claim a page Stuntman added: sign in with any wallet (who is claiming), put the
// code on the project's site (proof you run it), and Stuntman checks the site now.
import { short, walletError } from './wallet.js';
import { el, isCancelled, toHex, walletSignIn } from './connect.js';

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

  const reset = () => {
    wallet.cancel();
    panel.hidden = true;
    panel.replaceChildren();
    start.hidden = false;
    start.disabled = false;
  };
  const wallet = walletSignIn({ panel, back: reset, reopen: { search: '?claim=1', hash: 'claim' } });

  // Have the wallet sign the challenge, and start the session.
  const finish = async (w) => {
    const challenge = await post({ step: 'start', address: w.address });
    const signature = await w.request({ method: 'personal_sign', params: [toHex(challenge.message), w.address] });
    const session = await post({ step: 'signin', nonce: challenge.nonce, signature });
    await w.done();
    save(session);
    showCode(session);
  };

  const fail = (err) => {
    panel.hidden = false;
    panel.replaceChildren(status, wallet.backRow());
    say(err.status ? err.message : walletError(err), true);
    start.hidden = false;
    start.disabled = false;
  };

  const signIn = async () => {
    start.disabled = true;
    if (!window.ethereum) start.hidden = true;
    let w = null;
    try {
      w = await wallet.connect();
      if (!w.tap) {
        if (w.via === 'walletconnect') panel.replaceChildren(el('p', 'hint', `Connected as ${short(w.address)}. Approve the sign-in on your phone.`), status);
        await finish(w);
        return;
      }
      // Phones only open the wallet from a tap, so the signature gets its own button.
      const go = el('button', 'btn primary', 'Sign in');
      go.type = 'button';
      go.addEventListener('click', async () => {
        go.disabled = true;
        say('Approve the sign-in in your wallet, then come back here.');
        try {
          await finish(w);
        } catch (err) {
          go.disabled = false;
          say(err.status ? err.message : walletError(err), true);
        }
      });
      const actions = el('div', 'claim-actions');
      actions.append(go);
      panel.replaceChildren(el('p', 'hint', `Connected as ${short(w.address)}. One more step: sign in to show it is you.`), actions, status);
    } catch (err) {
      if (isCancelled(err)) return;
      w?.done();
      fail(err);
    }
  };

  start.addEventListener('click', signIn);
  const s = saved();
  if (s?.token) showCode(s);
  else if (!window.ethereum) wallet.warm(box, start);
  else if (new URLSearchParams(location.search).get('claim') === '1' && window.ethereum) {
    box.scrollIntoView({ block: 'start' });
    signIn();
  }
}
