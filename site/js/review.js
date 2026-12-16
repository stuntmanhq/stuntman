// Community reviews: pick a rating, say what you saw, sign it with any wallet.
// The fee comes from the wallet's Stuntman credit; the review is countersigned and anchored.
import { short, walletError } from './wallet.js';
import { el, isCancelled, toHex, walletSignIn } from './connect.js';

const box = document.getElementById('community');
if (box) {
  const project = box.dataset.project;
  const fee = Number(box.dataset.fee || 0);
  const start = box.querySelector('[data-review-start]');
  const panel = box.querySelector('.review-panel');
  const DRAFT = `stuntman-review:${project}`;
  const MIN = 20;
  const MAX = 600;

  const draft = () => {
    try {
      return JSON.parse(localStorage.getItem(DRAFT) ?? 'null') ?? {};
    } catch {
      return {};
    }
  };
  const keep = (v) => {
    try {
      v ? localStorage.setItem(DRAFT, JSON.stringify(v)) : localStorage.removeItem(DRAFT);
    } catch {
      /* private mode: the draft lasts for this visit */
    }
  };

  const post = async (body) => {
    const res = await fetch('/api/witness/community-review', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project, ...body }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(out.error ?? `Something went wrong (HTTP ${res.status}).`), { status: res.status });
    return out;
  };

  // The form, built once and kept, so going back never loses what was typed.
  const form = el('form', 'review-form');
  form.noValidate = true;
  const saved = draft();
  let rating = Number(saved.rating) || 0;

  const pickLabel = el('p', 'review-label', 'Your rating');
  pickLabel.id = `${project}-rating-label`;
  const pick = el('div', 'rating-pick');
  pick.setAttribute('role', 'radiogroup');
  pick.setAttribute('aria-labelledby', pickLabel.id);
  const starBtns = [1, 2, 3, 4, 5].map((i) => {
    const b = el('button', 'rating-star');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-label', `${i} of 5`);
    b.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 1.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8L10 14.9l-5.2 2.7 1-5.8L1.6 7.7l5.8-.8z"/></svg>';
    b.addEventListener('click', () => {
      rating = i;
      paint();
      save();
    });
    b.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      rating = Math.min(5, Math.max(1, (rating || i) + d));
      paint();
      save();
      starBtns[rating - 1].focus();
    });
    pick.append(b);
    return b;
  });
  const paint = () =>
    starBtns.forEach((b, i) => {
      b.classList.toggle('on', i < rating);
      b.setAttribute('aria-checked', String(i + 1 === rating));
      b.tabIndex = (rating ? i + 1 === rating : i === 0) ? 0 : -1;
    });

  const textLabel = el('label', 'review-label', 'What did you see?');
  const text = el('textarea', 'review-text');
  text.id = `${project}-review-text`;
  textLabel.htmlFor = text.id;
  text.rows = 4;
  text.maxLength = MAX;
  text.placeholder = 'What worked, what broke, what you would tell another builder.';
  text.value = saved.text ?? '';
  const count = el('span', 'hint review-count');
  const counted = () => (count.textContent = `${text.value.trim().length}/${MAX}`);
  const save = () => keep({ rating, text: text.value });
  text.addEventListener('input', () => {
    counted();
    save();
  });

  const feeNote = el('p', 'hint', fee > 0 ? `Posting costs $${fee.toFixed(2)} in $STUNT from your Stuntman credit. All of it is burned.` : 'Posting is free for now.');
  const send = el('button', 'btn primary', 'Sign and post');
  send.type = 'submit';
  const cancel = el('button', 'btn', 'Cancel');
  cancel.type = 'button';
  const actions = el('div', 'claim-actions');
  actions.append(send, cancel);
  const walletBox = el('div', 'review-wallet');
  walletBox.hidden = true;
  const status = el('p', 'claim-status');
  status.setAttribute('role', 'status');
  const say = (msg, bad = false, link = null) => {
    status.replaceChildren(msg);
    if (link) {
      const a = el('a', '', link.text);
      a.href = link.href;
      status.append(' ', a);
    }
    status.classList.toggle('bad', bad);
  };
  form.append(pickLabel, pick, textLabel, text, count, feeNote, actions, walletBox, status);
  paint();
  counted();

  const lock = (on) => {
    for (const n of [send, cancel, text, ...starBtns]) n.disabled = on;
  };
  const back = () => {
    wallet.cancel();
    walletBox.hidden = true;
    walletBox.replaceChildren();
    lock(false);
    say('');
  };
  const wallet = walletSignIn({ panel: walletBox, back, reopen: { search: '?review=1', hash: 'community' } });

  const open = () => {
    start.hidden = true;
    panel.hidden = false;
    panel.replaceChildren(form);
    (rating ? starBtns[rating - 1] : starBtns[0]).focus();
  };
  const close = () => {
    back();
    panel.hidden = true;
    start.hidden = false;
  };
  cancel.addEventListener('click', close);
  start.addEventListener('click', open);

  const shown = (err) => {
    if (err.status === 402) say(err.message.replace(/ Add credit at \S+, then post again\./, ''), true, { text: 'Add credit, then post again.', href: '/witness#credit-title' });
    else say(err.status ? err.message : walletError(err), true);
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = text.value.trim();
    if (!rating) return say('Pick a rating first.', true);
    if (body.length < MIN) return say(`Say a little more: at least ${MIN} characters.`, true);
    lock(true);
    say('');
    walletBox.hidden = false;
    let w = null;
    try {
      w = await wallet.connect();
      const started = await post({ step: 'start', address: w.address, rating, text: body });
      const sign = async () => {
        const signature = await w.request({ method: 'personal_sign', params: [toHex(started.message), w.address] });
        say('Posting...');
        await post({ step: 'post', nonce: started.nonce, signature });
        await w.done();
        keep(null);
        say('Posted. Updating the page...');
        location.replace(`${location.pathname}?reviewed=${Date.now()}#community`);
      };
      if (!w.tap) {
        walletBox.replaceChildren(el('p', 'hint', `Signed in as ${short(w.address)}. Approve the review in your wallet.`));
        await sign();
        return;
      }
      // Phones only open the wallet from a tap, so the signature gets its own button.
      const go = el('button', 'btn primary', 'Sign review');
      go.type = 'button';
      go.addEventListener('click', async () => {
        go.disabled = true;
        say('Approve the review in your wallet, then come back here.');
        try {
          await sign();
        } catch (err) {
          go.disabled = false;
          shown(err);
        }
      });
      const row = el('div', 'claim-actions');
      row.append(go, wallet.backRow());
      walletBox.replaceChildren(el('p', 'hint', `Connected as ${short(w.address)}. One more step: sign the review.`), row);
    } catch (err) {
      if (isCancelled(err)) return;
      w?.done();
      walletBox.hidden = true;
      walletBox.replaceChildren();
      lock(false);
      shown(err);
    }
  });

  wallet.warm(box, start);
  if (new URLSearchParams(location.search).get('review') === '1') {
    box.scrollIntoView({ block: 'start' });
    open();
  }
}
