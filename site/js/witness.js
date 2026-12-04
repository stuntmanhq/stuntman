// Witness page: sign up with a wallet, top up an agent's credit, find a record.
import {
  SEL,
  api,
  call,
  connect,
  encAddress,
  encUint,
  formatUnits,
  isAddress,
  parseUnits,
  readUint,
  sendTx,
  signMessage,
  tokenInfo,
  waitForReceipt,
  walletError,
  when,
} from './wallet.js';

const $ = (s) => document.querySelector(s);
let config = null;
let account = null;
let token = null;

const status = (sel, text, bad = false) => {
  const el = $(sel);
  el.textContent = text;
  el.classList.toggle('bad', bad);
};

// ---------- 1. sign up with a wallet ----------

$('[data-register]').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  status('[data-register-status]', 'Waiting for your wallet...');
  try {
    const who = await connect();
    const issued = new Date().toISOString();
    const message = `Stuntman witness\nAccount: ${checksumless(who)}\nIssued: ${issued}`;
    const signature = await signMessage(who, message);
    status('[data-register-status]', 'Setting up your endpoint...');
    const out = await api('/api/witness/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: checksumless(who), issued, signature }),
    });
    $('[data-endpoint]').textContent = out.endpoint;
    $('[data-register-out] .copy').dataset.copy = out.endpoint;
    $('[data-record-link]').href = `/a/${out.account}`;
    $('[data-register-out]').hidden = false;
    status('[data-register-status]', 'Done. This endpoint is shown only once.');
  } catch (err) {
    status('[data-register-status]', walletError(err), true);
  } finally {
    btn.disabled = false;
  }
});

// The signed message must name the address exactly as sent.
function checksumless(a) {
  return a.toLowerCase();
}

// ---------- 2. credit ----------

async function refreshCredit() {
  if (!config?.billing || !token) return;
  const agent = $('#agent').value.trim();
  const rows = $('[data-credit-rows]');
  if (!account && !isAddress(agent)) {
    rows.hidden = true;
    return;
  }
  try {
    const [wallet, credit, pending, at] = await Promise.all([
      account ? readUint(config.token, call(SEL.balanceOf, encAddress(account))) : Promise.resolve(null),
      isAddress(agent) ? readUint(config.credits, call(SEL.credits, encAddress(agent))) : Promise.resolve(null),
      isAddress(agent) ? readUint(config.credits, call(SEL.withdrawAmount, encAddress(agent))) : Promise.resolve(null),
      isAddress(agent) ? readUint(config.credits, call(SEL.withdrawAt, encAddress(agent))) : Promise.resolve(null),
    ]);
    const fmt = (v) => (v === null ? 'Connect a wallet' : `${formatUnits(v, token.decimals)} ${token.symbol}`);
    $('[data-c="wallet"]').textContent = fmt(wallet);
    $('[data-c="credit"]').textContent = credit === null ? 'Enter an address' : fmt(credit);
    $('[data-c="pending"]').textContent =
      pending ? `${fmt(pending)}, ready ${when(new Date(Number(at) * 1000).toISOString())}` : 'None';
    rows.hidden = false;
  } catch {
    rows.hidden = true;
  }
}

$('[data-connect]').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  status('[data-credit-status]', 'Waiting for your wallet...');
  try {
    account = await connect();
    if (!$('#agent').value.trim()) $('#agent').value = account;
    btn.hidden = true;
    $('[data-deposit]').hidden = false;
    $('[data-withdraw]').hidden = false;
    status('[data-credit-status]', '');
    await refreshCredit();
  } catch (err) {
    status('[data-credit-status]', walletError(err), true);
  } finally {
    btn.disabled = false;
  }
});

$('#agent').addEventListener('change', refreshCredit);

$('[data-credit-form]').addEventListener('submit', async (e) => {
  e.preventDefault();
  const agent = $('#agent').value.trim();
  if (!isAddress(agent)) return status('[data-credit-status]', 'Enter the agent address: 0x followed by 40 characters.', true);
  let amount;
  try {
    amount = parseUnits($('#amount').value, token.decimals);
    if (amount === 0n) throw new Error('Enter an amount above zero.');
  } catch (err) {
    return status('[data-credit-status]', err.message, true);
  }
  const btn = $('[data-deposit]');
  btn.disabled = true;
  try {
    const have = await readUint(config.token, call(SEL.balanceOf, encAddress(account)));
    if (have < amount) throw new Error(`Your wallet holds ${formatUnits(have, token.decimals)} ${token.symbol}.`);
    const allowed = await readUint(config.token, call(SEL.allowance, encAddress(account), encAddress(config.credits)));
    if (allowed < amount) {
      status('[data-credit-status]', `Step 1 of 2: approve ${token.symbol} in your wallet...`);
      const h = await sendTx(account, { to: config.token, data: call(SEL.approve, encAddress(config.credits), encUint(amount)) });
      status('[data-credit-status]', 'Step 1 of 2: waiting for the approval to confirm...');
      await waitForReceipt(h);
    }
    status('[data-credit-status]', `${allowed < amount ? 'Step 2 of 2: ' : ''}confirm the top-up in your wallet...`);
    const h = await sendTx(account, { to: config.credits, data: call(SEL.deposit, encAddress(agent), encUint(amount)) });
    status('[data-credit-status]', 'Waiting for the top-up to confirm...');
    await waitForReceipt(h);
    status('[data-credit-status]', `Topped up ${formatUnits(amount, token.decimals)} ${token.symbol}.`);
    $('#amount').value = '';
    await refreshCredit();
  } catch (err) {
    status('[data-credit-status]', walletError(err), true);
  } finally {
    btn.disabled = false;
  }
});

$('[data-request]').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const amount = parseUnits($('#amount').value, token.decimals);
    if (amount === 0n) throw new Error('Enter the amount to withdraw above.');
    status('[data-credit-status]', 'Confirm the request in your wallet...');
    const h = await sendTx(account, { to: config.credits, data: call(SEL.requestWithdraw, encUint(amount)) });
    await waitForReceipt(h);
    status('[data-credit-status]', 'Requested. Collect it in two days.');
    $('#agent').value = account;
    await refreshCredit();
  } catch (err) {
    status('[data-credit-status]', walletError(err), true);
  } finally {
    btn.disabled = false;
  }
});

$('[data-collect]').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const at = await readUint(config.credits, call(SEL.withdrawAt, encAddress(account)));
    if (at === 0n) throw new Error('There is no withdrawal waiting for this wallet.');
    if (BigInt(Math.floor(Date.now() / 1000)) < at) throw new Error(`Not yet: it is ready ${when(new Date(Number(at) * 1000).toISOString())}.`);
    status('[data-credit-status]', 'Confirm in your wallet...');
    const h = await sendTx(account, { to: config.credits, data: call(SEL.withdraw) });
    await waitForReceipt(h);
    status('[data-credit-status]', 'Withdrawn to your wallet.');
    await refreshCredit();
  } catch (err) {
    status('[data-credit-status]', walletError(err), true);
  } finally {
    btn.disabled = false;
  }
});

// ---------- 3. find a record ----------

$('[data-find]').addEventListener('submit', (e) => {
  e.preventDefault();
  const a = $('#find-address').value.trim();
  const errEl = $('[data-find-error]');
  if (!isAddress(a)) {
    errEl.textContent = 'Enter an address: 0x followed by 40 characters.';
    errEl.hidden = false;
    return;
  }
  errEl.hidden = true;
  location.href = `/a/${a}`;
});

// ---------- settings ----------

(async () => {
  try {
    config = await api('/api/witness/config');
    for (const el of document.querySelectorAll('[data-free]')) el.textContent = String(config.freeTakes);
    if (config.billing) {
      token = await tokenInfo(config.token);
      for (const el of document.querySelectorAll('[data-symbol]')) el.textContent = token.symbol;
      $('[data-credit-form]').hidden = false;
    } else {
      $('[data-prelaunch]').hidden = false;
    }
  } catch {
    $('[data-prelaunch]').textContent = 'The witness server is not reachable right now. Try again in a minute.';
    $('[data-prelaunch]').hidden = false;
  }
})();
