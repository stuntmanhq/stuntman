// Claim a page Stuntman added: sign in with any wallet (who is claiming), put the
// code on the project's site (proof you run it), and Stuntman checks the site now.
// Without a wallet in the browser, sign-in goes through WalletConnect.
import { short, walletError } from './wallet.js';

// WalletConnect project for stuntmanhq.xyz. Public by design: it only names the site to the relay.
const WC_PROJECT = 'c87bd6f0dd62f5d893f1ebe16688a8ab';
// Where WalletConnect keeps the chosen wallet, so a signature request reopens that wallet.
const DEEPLINK = 'WALLETCONNECT_DEEPLINK_CHOICE';
const WALLETS = [
  ['MetaMask', 'https://metamask.app.link'],
  ['Trust Wallet', 'https://link.trustwallet.com'],
  ['Rainbow', 'https://rnbwapp.com'],
  ['Coinbase Wallet', 'https://go.cb-w.com'],
];
const PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));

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

  // Last resort: open this page inside a wallet app's own browser, where signing in carries on by itself.
  const openInWallet = () => {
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
    panel.replaceChildren(el('p', 'hint', 'Open this page in your wallet and sign in there.'));
    const picks = el('div', 'wallet-picks');
    for (const [name, href] of wallets) {
      const a = el('a', 'btn', name);
      a.href = href;
      a.rel = 'noopener';
      picks.append(a);
    }
    const copy = el('button', 'btn', 'Copy link');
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
    panel.append(picks, backRow());
  };

  const backRow = () => {
    const back = el('button', 'btn small', 'Back');
    back.type = 'button';
    back.addEventListener('click', reset);
    const row = el('div', 'claim-actions');
    row.append(back);
    return row;
  };

  let wc = null;
  let attempt = 0; // bumped by Back, so a dropped attempt stays quiet
  const closeWc = async () => {
    const p = wc;
    wc = null;
    try {
      localStorage.removeItem(DEEPLINK);
    } catch {
      /* nothing saved */
    }
    try {
      if (p?.session) await p.disconnect();
    } catch {
      /* already gone */
    }
  };

  const reset = () => {
    attempt += 1;
    drop(ready);
    ready = null;
    closeWc();
    panel.hidden = true;
    panel.replaceChildren();
    start.hidden = false;
    start.disabled = false;
  };

  // Ask the wallet who is claiming, have it sign the challenge, and start the session.
  const finish = async (request, address, before) => {
    const challenge = await post({ step: 'start', address });
    const hex = `0x${Array.from(new TextEncoder().encode(challenge.message), (b) => b.toString(16).padStart(2, '0')).join('')}`;
    if (before) await before();
    const signature = await request({ method: 'personal_sign', params: [hex, address] });
    const session = await post({ step: 'signin', nonce: challenge.nonce, signature });
    save(session);
    showCode(session);
  };

  const fail = (err) => {
    panel.hidden = false;
    panel.replaceChildren(status, backRow());
    say(err.status ? err.message : walletError(err), true);
    start.hidden = false;
    start.disabled = false;
  };

  // A wallet in this browser (an extension, or a wallet app's own browser).
  const signInHere = async () => {
    start.disabled = true;
    try {
      const [address] = await window.ethereum.request({ method: 'eth_requestAccounts' });
      if (!address) throw new Error('The wallet did not share an account.');
      await finish((a) => window.ethereum.request(a), address);
    } catch (err) {
      fail(err);
    }
  };

  // The wallet link is made ahead of the tap: the code loads and the link is set up while the
  // visitor scrolls toward this section, so "Sign in to claim" shows the wallets at once.
  // A link lasts five minutes, so one older than four is replaced.
  const LINK_TTL = 4 * 60_000;
  let ready = null;
  const drop = (r) => {
    if (!r) return;
    r.stale = true;
    r.provider
      .then((p) => {
        try {
          p.signer?.abortPairingAttempt?.();
        } catch {
          /* nothing pending */
        }
      })
      .catch(() => {});
  };
  const prepare = () => {
    if (ready && !ready.stale && Date.now() - ready.at < LINK_TTL) return ready;
    drop(ready);
    const r = { at: Date.now(), stale: false, qrcode: null };
    r.provider = import('./vendor/walletconnect.js').then(async ({ EthereumProvider, qrcode }) => {
      r.qrcode = qrcode;
      return EthereumProvider.init({
        projectId: WC_PROJECT,
        optionalChains: [1, 4663],
        rpcMap: { 4663: 'https://rpc.mainnet.chain.robinhood.com' },
        methods: ['personal_sign'],
        showQrModal: false,
        telemetryEnabled: false,
        metadata: {
          name: 'Stuntman',
          description: 'Sign in to claim a project page on the Stuntman explorer.',
          url: location.origin,
          icons: [`${location.origin}/apple-touch-icon.png`],
          redirect: { universal: location.href },
        },
      });
    });
    r.uri = new Promise((resolve, reject) => {
      r.connected = r.provider.then((p) => {
        p.on('display_uri', resolve);
        return p.connect();
      });
      r.connected.catch((err) => {
        r.stale = true;
        reject(err);
      });
    });
    r.uri.catch(() => {});
    ready = r;
    return r;
  };

  // No wallet in this browser: connect a wallet app with WalletConnect. On a phone the
  // buttons jump to the wallet and back; on a computer, scan the code with a phone.
  const signInWithWalletConnect = async () => {
    const mine = ++attempt;
    start.hidden = true;
    panel.hidden = false;
    panel.replaceChildren();
    const r = prepare();
    const waiting = setTimeout(() => mine === attempt && !wc && panel.replaceChildren(el('p', 'hint', 'Getting your wallet link ready...'), backRow()), 200);
    try {
      const [uri, provider] = await Promise.all([r.uri, r.provider]);
      clearTimeout(waiting);
      if (mine !== attempt) return;
      wc = provider;
      showConnect(uri, r.qrcode);
      await r.connected;
      if (ready === r) ready = null;
      if (mine !== attempt) return;
      const address = provider.accounts[0];
      if (!address) throw new Error('The wallet did not share an account.');
      const sign = () => finish((a) => provider.request(a), address).then(closeWc);
      if (!PHONE) {
        panel.replaceChildren(el('p', 'hint', `Connected as ${short(address)}. Approve the sign-in on your phone.`), status);
        await sign();
        return;
      }
      // Phones only open the wallet from a tap, so the signature gets its own button.
      const go = el('button', 'btn primary', 'Sign in');
      go.type = 'button';
      go.addEventListener('click', async () => {
        go.disabled = true;
        say('Approve the sign-in in your wallet, then come back here.');
        try {
          await sign();
        } catch (err) {
          go.disabled = false;
          say(err.status ? err.message : walletError(err), true);
        }
      });
      const actions = el('div', 'claim-actions');
      actions.append(go);
      panel.replaceChildren(el('p', 'hint', `Connected as ${short(address)}. One more step: sign in to show it is you.`), actions, status);
    } catch (err) {
      clearTimeout(waiting);
      if (mine !== attempt) return;
      if (ready === r) ready = null;
      closeWc();
      fail(err);
    }
  };

  // The connect step: wallet buttons on a phone, a code to scan on a computer.
  const showConnect = (uri, qrcode) => {
    panel.replaceChildren();
    if (PHONE) {
      panel.append(el('p', 'hint', 'Choose your wallet. Approve the connection there, then come back here.'));
      const picks = el('div', 'wallet-picks');
      for (const [name, base] of WALLETS) {
        const a = el('a', 'btn', name);
        a.href = `${base}/wc?uri=${encodeURIComponent(uri)}`;
        a.rel = 'noopener';
        a.addEventListener('click', () => {
          try {
            localStorage.setItem(DEEPLINK, JSON.stringify({ href: base, name }));
          } catch {
            /* the wallet still opens; switch back to it by hand to sign */
          }
        });
        picks.append(a);
      }
      const other = el('a', 'btn', 'Other wallet');
      other.href = uri;
      other.addEventListener('click', () => {
        try {
          localStorage.removeItem(DEEPLINK);
        } catch {
          /* nothing saved */
        }
      });
      picks.append(other);
      panel.append(picks);
    } else {
      const qr = qrcode(0, 'M');
      qr.addData(uri);
      qr.make();
      const img = el('img', 'claim-qr');
      img.src = qr.createDataURL(6, 2);
      img.alt = 'WalletConnect code to scan with a phone wallet';
      img.width = img.height = 240;
      panel.append(el('p', 'hint', 'Scan with your phone\'s wallet app to sign in.'), img);
    }
    const alt = el('button', 'link-button', PHONE ? 'Or open this page in your wallet app' : 'Copy connection link');
    alt.type = 'button';
    alt.addEventListener('click', async () => {
      if (PHONE) {
        closeWc();
        openInWallet();
        return;
      }
      try {
        await navigator.clipboard.writeText(uri);
        alt.textContent = 'Copied';
      } catch {
        alt.textContent = uri;
      }
    });
    panel.append(alt, backRow());
  };

  const signIn = () => (window.ethereum ? signInHere() : signInWithWalletConnect());

  start.addEventListener('click', signIn);
  const s = saved();
  if (s?.token) showCode(s);
  else if (!window.ethereum) {
    // Get the wallet link ready before the tap.
    start.addEventListener('pointerdown', prepare, { once: true });
    if ('IntersectionObserver' in window) {
      const seen = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          seen.disconnect();
          prepare();
        }
      }, { rootMargin: '800px 0px' });
      seen.observe(box);
    }
  }
  else if (new URLSearchParams(location.search).get('claim') === '1' && window.ethereum) {
    box.scrollIntoView({ block: 'start' });
    signIn();
  }
}
