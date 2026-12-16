// Wallet sign-in for the site's pages: a wallet in this browser (an extension, or a
// wallet app's own browser), or a wallet app through WalletConnect. On a phone the
// WalletConnect buttons jump to the wallet and back; on a computer, a code to scan.
import { short } from './wallet.js';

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
export const PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
// A WalletConnect link lasts five minutes, so one older than four is replaced.
const LINK_TTL = 4 * 60_000;

export const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

/** A message as hex, for personal_sign. */
export const toHex = (message) => `0x${Array.from(new TextEncoder().encode(message), (b) => b.toString(16).padStart(2, '0')).join('')}`;

/** Thrown by connect() when the visitor went back; callers stay quiet about it. */
export const isCancelled = (err) => !!err?.cancelled;
const cancelled = () => Object.assign(new Error('Cancelled.'), { cancelled: true });

// One wallet link for the whole page, made ahead of the tap so the wallets show at once.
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
        description: 'Sign in on the Stuntman explorer.',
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


/**
 * panel     where the connect step is shown
 * back      called by the Back buttons; it should call cancel()
 * reopen    { search, hash } to come back to when this page is opened in a wallet app
 */
export function walletSignIn({ panel, back, reopen }) {
  let wc = null;
  let attempt = 0;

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

  const cancel = () => {
    attempt += 1;
    drop(ready);
    ready = null;
    closeWc();
  };

  const backRow = () => {
    const b = el('button', 'btn small', 'Back');
    b.type = 'button';
    b.addEventListener('click', back);
    const row = el('div', 'claim-actions');
    row.append(b);
    return row;
  };

  // Last resort: open this page inside a wallet app's own browser.
  const openInWallet = () => {
    const here = new URL(location.href);
    here.search = reopen.search;
    here.hash = reopen.hash;
    const url = here.toString();
    const wallets = [
      ['MetaMask', `https://link.metamask.io/dapp/${url.replace(/^https?:\/\//, '')}`],
      ['Coinbase Wallet', `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(url)}`],
      ['Trust Wallet', `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(url)}`],
    ];
    panel.hidden = false;
    panel.replaceChildren(el('p', 'hint', 'Open this page in your wallet and carry on there.'));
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
      panel.append(el('p', 'hint', "Scan with your phone's wallet app to sign in."), img);
    }
    const alt = el('button', 'link-button', PHONE ? 'Or open this page in your wallet app' : 'Copy connection link');
    alt.type = 'button';
    alt.addEventListener('click', async () => {
      if (PHONE) {
        cancel();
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

  /**
   * Connects a wallet. Resolves to { address, request, via, tap, done }: request sends a
   * wallet request; tap is true when the signature needs its own tap (a phone, through
   * WalletConnect, only opens the wallet from a tap); call done() when finished.
   */
  const connect = async () => {
    if (window.ethereum) {
      const [address] = await window.ethereum.request({ method: 'eth_requestAccounts' });
      if (!address) throw new Error('The wallet did not share an account.');
      return { address, request: (a) => window.ethereum.request(a), via: 'browser', tap: false, done: async () => {} };
    }
    const mine = ++attempt;
    panel.hidden = false;
    panel.replaceChildren();
    const r = prepare();
    const waiting = setTimeout(() => mine === attempt && !wc && panel.replaceChildren(el('p', 'hint', 'Getting your wallet link ready...'), backRow()), 200);
    try {
      const [uri, provider] = await Promise.all([r.uri, r.provider]);
      clearTimeout(waiting);
      if (mine !== attempt) throw cancelled();
      wc = provider;
      showConnect(uri, r.qrcode);
      await r.connected;
      if (ready === r) ready = null;
      if (mine !== attempt) throw cancelled();
      const address = provider.accounts[0];
      if (!address) throw new Error('The wallet did not share an account.');
      panel.replaceChildren(el('p', 'hint', `Connected as ${short(address)}.`));
      return { address, request: (a) => provider.request(a), via: 'walletconnect', tap: PHONE, done: closeWc };
    } catch (err) {
      clearTimeout(waiting);
      if (ready === r) ready = null;
      if (isCancelled(err) || mine !== attempt) throw cancelled();
      closeWc();
      throw err;
    }
  };

  /** Starts making the wallet link once the visitor nears `target` or touches `trigger`. */
  const warm = (target, trigger) => {
    if (window.ethereum) return;
    trigger?.addEventListener('pointerdown', prepare, { once: true });
    if (!('IntersectionObserver' in window)) return;
    const seen = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          seen.disconnect();
          prepare();
        }
      },
      { rootMargin: '800px 0px' },
    );
    seen.observe(target);
  };

  return { connect, cancel, warm, backRow };
}
