// Site behaviour: mobile menu, copy buttons, the year, docs contents, and the live take.

import { runTake, randomAddress, impliedPrice, ETH, USD, TakeError } from './take.js';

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

// Show the install line for the visitor's system.
if (/Windows/i.test(navigator.userAgent)) document.getElementById('os-win')?.click();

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
// One small, real example: a Uniswap quote and a simulated swap on the latest
// Robinhood Chain block, with practice ETH in a fresh address. No polling: the
// chain is only asked when someone presses the button.
const demo = $('#demo');
if (demo) setupDemo();

function setupDemo() {
  const PRACTICE_ETH = 10n ** 18n;
  const AMOUNT = 5n * 10n ** 16n; // 0.05 ETH
  const SLIPPAGE_BPS = 50;
  const sheet = $('#sheet');
  const live = $('#live');
  const liveText = $('#live-text');
  const rollBtn = $('#roll');
  const badBtn = $('#roll-bad');
  let takeNo = 0;
  let running = false;

  const STEPS = [
    ['block', 'Reading the latest block'],
    ['quote', 'Getting a Uniswap quote'],
    ['simulate', 'Playing it out with practice ETH'],
  ];

  function renderLoading() {
    sheet.setAttribute('aria-busy', 'true');
    sheet.innerHTML = `<ol class="steps">${STEPS.map(([k, t]) => `<li data-step="${k}" data-state="todo">${t}</li>`).join('')}</ol>
      <div class="skeleton" aria-hidden="true"><span></span><span></span><span></span><span></span></div>`;
  }

  function markStep(step) {
    const order = STEPS.map(([k]) => k);
    const at = step === 'done' ? order.length : order.indexOf(step);
    sheet.querySelectorAll('.steps li').forEach((li, i) => {
      li.dataset.state = i < at ? 'done' : i === at ? 'active' : 'todo';
    });
  }

  function renderError(err, bad) {
    sheet.removeAttribute('aria-busy');
    const msg = err instanceof TakeError ? err.message : 'Something went wrong while reaching Robinhood Chain.';
    sheet.innerHTML = `<div class="alert" role="alert"><p>${escapeHtml(msg)}</p><button class="btn small" type="button" id="retry">Try again</button></div>`;
    $('#retry', sheet).addEventListener('click', () => roll(bad));
    live.dataset.state = 'error';
    liveText.textContent = 'Not reached';
  }

  const row = (label, value, cls = '') => `<dt>${label}</dt><dd${cls ? ` class="${cls}"` : ''}>${value}</dd>`;

  function renderTake(t, n) {
    sheet.removeAttribute('aria-busy');
    const good = t.status === 'filled';
    const summary = good
      ? `Swapped ${ETH(t.amountIn)} ETH for ${USD(t.received)} USDG`
      : `Asked for at least ${USD(t.minOut)} USDG for ${ETH(t.amountIn)} ETH`;
    const rows = [
      row('Quote', `${USD(t.quoted)} USDG`),
      good ? row('Price', `1 ETH = ${USD(impliedPrice(t.amountIn, t.received))} USDG`) : row('Why', escapeHtml(t.reason || 'reverted'), 'bad'),
      row('Gas', `${Number(t.gasUsed).toLocaleString('en-US')} units, ${ETH(t.fee, 8)} ETH`),
      row('Block', BigInt(t.blockNumber).toLocaleString('en-US')),
      row('Broadcast', 'Never'),
    ].join('');
    sheet.innerHTML = `<div class="take-title"><h3>Take ${n}</h3><span class="chip${good ? '' : ' bad'}">${good ? 'Filled' : 'Bad take'}</span></div>
      <p class="take-summary">${summary}</p>
      <dl class="rows">${rows}</dl>`;
  }

  async function roll(bad) {
    if (running) return;
    running = true;
    rollBtn.disabled = true;
    badBtn.disabled = true;
    live.dataset.state = 'loading';
    liveText.textContent = 'Running';
    renderLoading();
    markStep('block');
    try {
      const take = await runTake({
        account: randomAddress(),
        practiceEth: PRACTICE_ETH,
        amountIn: AMOUNT,
        slippageBps: SLIPPAGE_BPS,
        badTake: bad,
        onStep: markStep,
      });
      takeNo += 1;
      renderTake(take, takeNo);
      live.dataset.state = 'ok';
      liveText.textContent = `Live, block ${BigInt(take.blockNumber).toLocaleString('en-US')}`;
    } catch (err) {
      renderError(err, bad);
    } finally {
      running = false;
      rollBtn.disabled = false;
      badBtn.disabled = false;
    }
  }

  rollBtn.addEventListener('click', () => roll(false));
  badBtn.addEventListener('click', () => roll(true));
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
