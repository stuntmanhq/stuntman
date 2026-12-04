// Site behaviour: mobile menu, copy buttons, the year, docs contents, and the live take.

import { runTake, rpcBatch, parseUnits, isAddress, randomAddress, impliedPrice, ETH, USD, TakeError } from './take.js';

const $ = (sel, root = document) => root.querySelector(sel);

// ---------- year ----------
for (const el of document.querySelectorAll('[data-year]')) el.textContent = String(new Date().getFullYear());

// ---------- mobile menu ----------
const menuBtn = $('.menu-btn');
const nav = $('#site-nav');
if (menuBtn && nav) {
  const setOpen = (open) => {
    nav.classList.toggle('open', open);
    menuBtn.setAttribute('aria-expanded', String(open));
    menuBtn.textContent = open ? 'Close' : 'Menu';
  };
  menuBtn.addEventListener('click', () => setOpen(!nav.classList.contains('open')));
  nav.addEventListener('click', (e) => {
    if (e.target.closest('a')) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && nav.classList.contains('open')) {
      setOpen(false);
      menuBtn.focus();
    }
  });
  document.addEventListener('click', (e) => {
    if (nav.classList.contains('open') && !e.target.closest('.site-header')) setOpen(false);
  });
  window.matchMedia('(min-width: 821px)').addEventListener('change', (m) => {
    if (m.matches) setOpen(false);
  });
}

// ---------- copy buttons ----------
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.className = 'visually-hidden';
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  if (!ok) throw new Error('copy failed');
}

for (const btn of document.querySelectorAll('[data-copy]')) {
  let timer;
  btn.addEventListener('click', async () => {
    clearTimeout(timer);
    try {
      await copyText(btn.dataset.copy);
      btn.dataset.state = 'done';
      btn.textContent = 'Copied';
    } catch {
      btn.dataset.state = 'error';
      btn.textContent = 'Select it';
      const code = btn.parentElement.querySelector('code');
      if (code) {
        const range = document.createRange();
        range.selectNodeContents(code);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
    timer = setTimeout(() => {
      btn.dataset.state = '';
      btn.textContent = 'Copy';
    }, 2000);
  });
}

// ---------- tabs ----------
for (const list of document.querySelectorAll('[role="tablist"]')) {
  const tabs = [...list.querySelectorAll('[role="tab"]')];
  const select = (tab, focus) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
    }
    if (focus) tab.focus();
  };
  for (const t of tabs) t.addEventListener('click', () => select(t, false));
  list.addEventListener('keydown', (e) => {
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    let next;
    if (e.key === 'ArrowRight') next = tabs[(i + 1) % tabs.length];
    else if (e.key === 'ArrowLeft') next = tabs[(i - 1 + tabs.length) % tabs.length];
    else if (e.key === 'Home') next = tabs[0];
    else if (e.key === 'End') next = tabs[tabs.length - 1];
    if (next) {
      e.preventDefault();
      select(next, true);
    }
  });
}

// ---------- docs contents: highlight the section in view ----------
const toc = $('.toc');
if (toc && 'IntersectionObserver' in window) {
  const links = new Map([...toc.querySelectorAll('a[href^="#"]')].map((a) => [a.getAttribute('href').slice(1), a]));
  const seen = new Map();
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) seen.set(e.target.id, e.isIntersecting);
      const first = [...links.keys()].find((id) => seen.get(id));
      if (!first) return;
      for (const [id, a] of links) a.setAttribute('aria-current', String(id === first));
    },
    { rootMargin: '-80px 0px -60% 0px' },
  );
  for (const id of links.keys()) {
    const el = document.getElementById(id);
    if (el) io.observe(el);
  }
}

// ---------- live take ----------
const form = $('#take-form');
if (form) setupDemo();

function setupDemo() {
  const START_ETH = 10n ** 18n;
  const sheet = $('#sheet');
  const live = $('#live');
  const liveText = $('#live-text');
  const rollBtn = $('#roll');
  const badBtn = $('#roll-bad');
  const amountIn = $('#f-amount');
  const accountIn = $('#f-account');
  const slipIn = $('#f-slip');
  const eAmount = $('#e-amount');
  const eAccount = $('#e-account');

  const fresh = randomAddress();
  const ledger = { eth: START_ETH, usdg: 0n, takes: 0 };
  let running = false;

  const showLedger = () => {
    $('#led-eth').textContent = ETH(ledger.eth, 6);
    $('#led-usdg').textContent = USD(ledger.usdg);
    $('#led-takes').textContent = String(ledger.takes);
  };

  $('#led-reset').addEventListener('click', () => {
    ledger.eth = START_ETH;
    ledger.usdg = 0n;
    ledger.takes = 0;
    showLedger();
    renderEmpty();
  });

  // Live block number, so it is clear this is the real chain.
  let blockTimer;
  async function refreshBlock() {
    try {
      const [res] = await rpcBatch([['eth_blockNumber', []]]);
      if (res.error) throw new Error(res.error.message);
      live.dataset.state = 'ok';
      liveText.textContent = `Block ${BigInt(res.result).toLocaleString('en-US')}`;
    } catch {
      live.dataset.state = 'error';
      liveText.textContent = 'Chain unreachable';
    }
  }
  const startBlocks = () => {
    clearInterval(blockTimer);
    refreshBlock();
    blockTimer = setInterval(() => {
      if (!document.hidden && !running) refreshBlock();
    }, 12000);
  };
  startBlocks();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshBlock();
  });

  function validate() {
    let ok = true;
    const amt = parseUnits(amountIn.value, 18);
    eAmount.textContent = '';
    amountIn.parentElement.dataset.invalid = 'false';
    if (amt === null || amt === 0n) {
      eAmount.textContent = 'Enter an amount of ETH, like 0.05.';
      amountIn.parentElement.dataset.invalid = 'true';
      ok = false;
    } else if (amt > 50n * 10n ** 18n) {
      eAmount.textContent = 'Keep it under 50 ETH for the demo.';
      amountIn.parentElement.dataset.invalid = 'true';
      ok = false;
    }
    const acct = accountIn.value.trim();
    eAccount.textContent = '';
    accountIn.parentElement.dataset.invalid = 'false';
    if (acct && !isAddress(acct)) {
      eAccount.textContent = 'That is not a wallet address. Leave it empty for a fresh one.';
      accountIn.parentElement.dataset.invalid = 'true';
      ok = false;
    }
    return ok ? { amount: amt, account: (acct || fresh).toLowerCase() } : null;
  }

  amountIn.addEventListener('input', () => {
    if (eAmount.textContent) validate();
  });
  accountIn.addEventListener('input', () => {
    if (eAccount.textContent) validate();
  });

  const STEPS = [
    ['block', 'Reading the latest block'],
    ['quote', 'Getting a Uniswap quote'],
    ['simulate', 'Playing out the swap with practice ETH'],
  ];

  function renderLoading() {
    sheet.setAttribute('aria-busy', 'true');
    sheet.innerHTML = `<ol class="steps">${STEPS.map(([k, t]) => `<li data-step="${k}" data-state="todo">${t}</li>`).join('')}</ol>
      <div class="skeleton" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span></div>`;
  }

  function markStep(step) {
    const order = STEPS.map(([k]) => k);
    const at = step === 'done' ? order.length : order.indexOf(step);
    sheet.querySelectorAll('.steps li').forEach((li, i) => {
      li.dataset.state = i < at ? 'done' : i === at ? 'active' : 'todo';
    });
  }

  function renderEmpty() {
    sheet.removeAttribute('aria-busy');
    sheet.innerHTML = `<div class="sheet-empty"><p>Press roll. Stuntman quotes the swap on Uniswap, then plays it out on the latest Robinhood Chain block with practice ETH.</p><p>A bad take asks for more than the pool can give, so you can see how a failed send looks.</p></div>`;
  }

  function renderError(err) {
    sheet.removeAttribute('aria-busy');
    const msg = err instanceof TakeError ? err.message : 'Something went wrong while reaching Robinhood Chain.';
    sheet.innerHTML = `<div class="alert" role="alert"><p>${escapeHtml(msg)}</p><button class="btn" type="button" id="retry">Try again</button></div>`;
    $('#retry', sheet).addEventListener('click', () => roll(lastBad));
  }

  function row(label, value, cls = '') {
    return `<dt>${label}</dt><dd${cls ? ` class="${cls}"` : ''}>${value}</dd>`;
  }

  function renderTake(t, n) {
    sheet.removeAttribute('aria-busy');
    const good = t.status === 'filled';
    const title = good ? 'Filled' : t.status === 'reverted' ? 'Bad take' : 'Bad take, refused';
    const price = good ? USD(impliedPrice(t.amountIn, t.received)) : null;
    let summary;
    if (good) summary = `Swapped ${ETH(t.amountIn)} ETH for ${USD(t.received)} USDG`;
    else if (t.status === 'reverted') summary = `Tried to swap ${ETH(t.amountIn)} ETH for at least ${USD(t.minOut)} USDG`;
    else summary = `Tried to swap ${ETH(t.amountIn)} ETH`;
    const rows = [
      row('Quote', `${USD(t.quoted)} USDG`),
      good ? row('Filled', `${USD(t.received)} USDG`, 'pos') : row('Minimum asked', `${USD(t.minOut)} USDG`),
      good ? row('Price', `1 ETH = ${price} USDG`) : '',
      t.status !== 'rejected' ? row('Gas', `${Number(t.gasUsed).toLocaleString('en-US')} units, ${ETH(t.fee, 8)} ETH`) : '',
      row('Practice ETH', `${ETH(t.practiceEthBefore, 6)} to ${ETH(t.practiceEthAfter, 6)}`, 'neg'),
      row('Block', BigInt(t.blockNumber).toLocaleString('en-US')),
      row('Broadcast', 'Never'),
    ].join('');
    sheet.innerHTML = `<div class="take-title"><h3>Take ${n}</h3><span class="chip${good ? '' : ' bad'}">${title}</span></div>
      <p class="take-summary">${summary}${good ? '' : `<span class="why">${escapeHtml(t.reason || 'reverted')}</span>`}</p>
      <dl class="rows">${rows}</dl>`;
  }

  let lastBad = false;
  async function roll(bad) {
    if (running) return;
    const input = validate();
    if (!input) {
      (eAmount.textContent ? amountIn : accountIn).focus();
      return;
    }
    lastBad = bad;
    running = true;
    rollBtn.disabled = true;
    badBtn.disabled = true;
    rollBtn.textContent = 'Rolling';
    renderLoading();
    markStep('block');
    try {
      const result = await runTake({
        account: input.account,
        practiceEth: ledger.eth,
        amountIn: input.amount,
        slippageBps: Number(slipIn.value),
        badTake: bad,
        onStep: markStep,
      });
      ledger.takes += 1;
      ledger.eth = result.practiceEthAfter;
      if (result.status === 'filled') ledger.usdg += result.received;
      showLedger();
      renderTake(result, ledger.takes);
      live.dataset.state = 'ok';
      liveText.textContent = `Block ${BigInt(result.blockNumber).toLocaleString('en-US')}`;
    } catch (err) {
      renderError(err);
    } finally {
      running = false;
      rollBtn.disabled = false;
      badBtn.disabled = false;
      rollBtn.textContent = 'Roll the take';
    }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    roll(false);
  });
  badBtn.addEventListener('click', () => roll(true));
  showLedger();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
