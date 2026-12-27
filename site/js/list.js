// List a project: sign in with a wallet for the site, put the code on the site, send the
// project's details. Stuntman checks the site at once and runs the first tests.
import { walletError } from './wallet.js';
import { el, isCancelled, toHex, walletSignIn } from './connect.js';

const box = document.querySelector('[data-list]');
if (box) {
  const KEY = 'stuntman-list';
  const step = (n) => box.querySelector(`[data-step="${n}"]`);
  const input = (n) => box.querySelector(`[name="${n}"]`);
  const status = (n) => box.querySelector(`[data-status="${n}"]`);
  const say = (where, msg, bad = false) => {
    const s = status(where);
    s.textContent = msg;
    s.classList.toggle('bad', bad);
  };
  const signBtn = box.querySelector('[data-sign]');
  const walletBox = box.querySelector('.list-wallet');

  const post = async (body) => {
    const res = await fetch('/api/witness/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(out.error ?? `Something went wrong (HTTP ${res.status}).`), { status: res.status });
    return out;
  };

  const saved = () => {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) ?? 'null');
      return s && Date.now() < s.until ? s : null;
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
  const draftFields = ['name', 'description', 'api', 'mcp', 'mcpTool', 'contracts'];
  const keepDraft = () => {
    const s = saved();
    if (s) save({ ...s, draft: Object.fromEntries(draftFields.map((f) => [f, input(f).value])) });
  };
  for (const f of draftFields) input(f).addEventListener('input', keepDraft);

  const copyRow = (label, text) => {
    const row = el('div', 'copy-row');
    const code = el('code', '', text);
    const b = el('button', 'btn small', 'Copy');
    b.type = 'button';
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        b.textContent = 'Copied';
      } catch {
        b.textContent = 'Select and copy';
      }
      setTimeout(() => (b.textContent = 'Copy'), 2000);
    });
    row.append(el('span', 'hint', label), code, b);
    return row;
  };

  const showSession = (s) => {
    input('url').value = s.site;
    input('url').disabled = true;
    signBtn.hidden = true;
    walletBox.hidden = true;
    say('site', `Signed in for ${s.host}.`);
    const code = box.querySelector('[data-code]');
    code.replaceChildren(
      copyRow('File', `${s.file}`),
      copyRow('Contents', s.fileContent),
      el('p', 'hint', 'or, in the <head> of your home page:'),
      copyRow('Meta tag', s.meta),
    );
    step('code').hidden = false;
    step('details').hidden = false;
    for (const f of draftFields) if (s.draft?.[f] !== undefined && !input(f).value) input(f).value = s.draft[f];
  };

  const reset = () => {
    wallet.cancel();
    walletBox.hidden = true;
    walletBox.replaceChildren();
    signBtn.hidden = false;
    signBtn.disabled = false;
    input('url').disabled = false;
  };
  const wallet = walletSignIn({ panel: walletBox, back: reset, reopen: { search: '', hash: '' } });

  signBtn.addEventListener('click', async () => {
    const url = input('url').value.trim();
    if (!/^https:\/\//.test(url)) return say('site', 'Enter your site, starting with https://.', true);
    signBtn.disabled = true;
    input('url').disabled = true;
    say('site', '');
    walletBox.hidden = false;
    let w = null;
    try {
      w = await wallet.connect();
      const started = await post({ step: 'start', address: w.address, url });
      const sign = async () => {
        const signature = await w.request({ method: 'personal_sign', params: [toHex(started.message), w.address] });
        const s = await post({ step: 'signin', nonce: started.nonce, signature });
        await w.done();
        const session = { ...s, until: Date.now() + 7 * 86400_000 };
        save(session);
        showSession(session);
      };
      if (!w.tap) {
        walletBox.replaceChildren(el('p', 'hint', 'Approve the sign-in in your wallet.'));
        await sign();
        return;
      }
      // Phones only open the wallet from a tap, so the signature gets its own button.
      const go = el('button', 'btn primary', 'Sign in');
      go.type = 'button';
      go.addEventListener('click', async () => {
        go.disabled = true;
        say('site', 'Approve the sign-in in your wallet, then come back here.');
        try {
          await sign();
        } catch (err) {
          go.disabled = false;
          say('site', err.status ? err.message : walletError(err), true);
        }
      });
      const row = el('div', 'claim-actions');
      row.append(go, wallet.backRow());
      walletBox.replaceChildren(el('p', 'hint', 'Connected. One more step: sign in to show it is you.'), row);
    } catch (err) {
      if (isCancelled(err)) return;
      w?.done();
      reset();
      say('site', err.status ? err.message : walletError(err), true);
    }
  });

  box.querySelector('[data-submit]').addEventListener('click', async (e) => {
    const s = saved();
    if (!s) return say('details', 'Your sign-in expired. Sign in again.', true);
    const b = e.currentTarget;
    b.disabled = true;
    say('details', `Checking ${s.host} for the code...`);
    try {
      const out = await post({ step: 'submit', token: s.token, ...Object.fromEntries(draftFields.map((f) => [f, input(f).value])) });
      save(null);
      say('details', 'Listed. Opening your page: the first test results appear there within a minute.');
      location.assign(`/p/${out.project}?listed=${Date.now()}`);
    } catch (err) {
      b.disabled = false;
      if (err.status === 401) {
        save(null);
        location.reload();
        return;
      }
      say('details', err.message, true);
    }
  });

  box.querySelector('[data-signout]').addEventListener('click', () => {
    save(null);
    location.reload();
  });

  const s = saved();
  if (s) showSession(s);
  else wallet.warm(box, signBtn);
}
