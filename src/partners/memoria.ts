// Memoria credit payments, practiced. Memoria (memoriaagent.site) sells credits for
// $MEMORIA on Robinhood Chain: link a wallet (wallet_challenge, link_wallet), send
// $MEMORIA to the treasury, then claim_payment with the transaction hash. This MCP
// server rehearses that flow with practice money and practice takes, with the same
// checks and messages as Memoria's own billing. Nothing reaches Memoria.
import { getAddress, isAddress, verifyMessage } from 'viem';
import { DEFAULT_PORT } from '../config.js';
import { mcpOverHttp, type McpTool } from '../mcp-http.js';
import type { PartnerAdapter, PartnerContext } from '../partner.js';
import type { Take } from '../store.js';

export const MEMORIA_TOKEN = '0xc84b411cae3b86eec20e9699256be7c43b17bd35';
export const MEMORIA_TREASURY = '0x7d61bd6d005b464c9022e1b2fadd0f16c93e935c';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TOKENS_PER_CREDIT = 10_000n;
const ACTIONS_PER_CREDIT = 2n;
const STARTER_ACTIONS = 20n;
const DECIMALS = 18n;
const CHALLENGE_MINUTES = 10;
const UNIT = TOKENS_PER_CREDIT * 10n ** DECIMALS;

interface Book {
  actions: string;
  leftover: string;
  wallets: string[];
  challenges: { nonce: string; message: string; expires_at: string; used: boolean }[];
  claimed: string[];
}

const empty = (): Book => ({ actions: STARTER_ACTIONS.toString(), leftover: '0', wallets: [], challenges: [], claimed: [] });

class BillingError extends Error {}

const tokens = (units: bigint) => {
  const whole = units / 10n ** DECIMALS;
  const frac = (units % 10n ** DECIMALS).toString().padStart(18, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
};

function balanceOf(book: Book) {
  const actions = BigInt(book.actions);
  return {
    billing: 'practice',
    actions: Number(actions),
    credits: Number(actions) / Number(ACTIONS_PER_CREDIT),
    wallets: book.wallets,
    price: { tokens_per_credit: Number(TOKENS_PER_CREDIT), actions_per_credit: Number(ACTIONS_PER_CREDIT) },
    treasury: MEMORIA_TREASURY,
    leftover_tokens: tokens(BigInt(book.leftover)),
    note: 'Practice balance on Stuntman. Real credits come from Memoria (memoriaagent.site).',
  };
}

const TOOLS: McpTool[] = [
  { name: 'wallet_challenge', description: 'Start linking a wallet, so you can pay with $MEMORIA. Returns a one-time message (valid 10 minutes) to sign with personal_sign. Practice.', inputSchema: { type: 'object', properties: {} } },
  { name: 'link_wallet', description: "Link a wallet with its signature of the latest wallet_challenge. Practice.", inputSchema: { type: 'object', properties: { address: { type: 'string' }, signature: { type: 'string' } }, required: ['address', 'signature'] } },
  { name: 'claim_payment', description: 'Add practice credits for a practice $MEMORIA payment from a linked wallet to the Memoria treasury, by its transaction hash. Each payment can be claimed once.', inputSchema: { type: 'object', properties: { tx_hash: { type: 'string' } }, required: ['tx_hash'] } },
  { name: 'get_balance', description: 'Practice actions and credits left, linked wallets and the price.', inputSchema: { type: 'object', properties: {} } },
];

async function callTool(ctx: PartnerContext, name: string, args: Record<string, unknown>): Promise<unknown> {
  if (!ctx.call || !ctx.state) throw new Error('This Stuntman server cannot run Memoria practice. Update Stuntman.');
  const state = ctx.state('memoria');
  const book = await state.load<Book>(empty());
  const save = async <T>(v: T) => {
    await state.save(book);
    return v;
  };
  const agent = (await ctx.call<{ account: string }>('stuntman_status')).account;
  switch (name) {
    case 'get_balance':
      return balanceOf(book);
    case 'wallet_challenge': {
      const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
      const expires = new Date(Date.now() + CHALLENGE_MINUTES * 60_000).toISOString().replace(/\.\d{3}Z$/, '+00:00');
      const message = `Link this wallet to Memoria.\n\nAccount: practice\nAgent: ${agent}\nNonce: ${nonce}\nExpires: ${expires}\n\nSigning this is free. It does not send any tokens or give access to them.`;
      book.challenges = [...book.challenges.filter((c) => !c.used && Date.parse(c.expires_at) > Date.now() - 86_400_000).slice(-9), { nonce, message, expires_at: expires, used: false }];
      return save({ message, nonce, expires_at: expires, next: 'Sign this exact message with the wallet (personal_sign), then call link_wallet with the wallet address and the signature.' });
    }
    case 'link_wallet': {
      const address = String(args.address ?? '').trim();
      const signature = String(args.signature ?? '').trim();
      if (!isAddress(address)) throw new BillingError("That isn't a wallet address (0x and 40 hex characters).");
      if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new BillingError("That isn't a wallet signature (65 bytes, 130 hex characters).");
      const challenge = [...book.challenges].reverse().find((c) => !c.used);
      if (!challenge) throw new BillingError("There's no wallet challenge waiting (each one works once). Call wallet_challenge first, then sign its message.");
      challenge.used = true;
      await state.save(book);
      if (Date.parse(challenge.expires_at) <= Date.now()) throw new BillingError(`That challenge expired (they last ${CHALLENGE_MINUTES} minutes). Call wallet_challenge again.`);
      const valid = await verifyMessage({ address: getAddress(address), message: challenge.message, signature: signature as `0x${string}` }).catch(() => false);
      if (!valid) throw new BillingError(`That signature wasn't made by ${address} for the latest challenge, so the wallet wasn't linked. Call wallet_challenge again and sign its exact message with that wallet.`);
      if (!book.wallets.includes(address.toLowerCase())) book.wallets.push(address.toLowerCase());
      return save({ linked: address.toLowerCase(), wallets: book.wallets });
    }
    case 'claim_payment': {
      const tx = String(args.tx_hash ?? '').trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(tx)) throw new BillingError("That isn't a transaction hash (0x and 64 hex characters).");
      const take = (await ctx.call<Take[]>('stuntman_takes', [500])).find((t) => t.txHash.toLowerCase() === tx);
      if (!take) throw new BillingError("That transaction wasn't found yet. If you just sent it, wait a minute and claim again; otherwise check the hash. (Practice: claim the hash of a practice take.)");
      if (take.status !== 'filled') throw new BillingError('That transaction failed on chain, so nothing was paid.');
      const transfers = (take.logs ?? [])
        .map((log, i) => ({ log, i }))
        .filter(({ log }) => log.topics?.length === 3 && log.topics[0].toLowerCase() === TRANSFER_TOPIC)
        .map(({ log, i }) => ({ index: i, token: log.address.toLowerCase(), from: `0x${log.topics[1].slice(-40)}`.toLowerCase(), to: `0x${log.topics[2].slice(-40)}`.toLowerCase(), amount: BigInt(log.data && log.data !== '0x' ? log.data : '0x0') }));
      const ofToken = transfers.filter((t) => t.token === MEMORIA_TOKEN);
      const toTreasury = ofToken.filter((t) => t.to === MEMORIA_TREASURY);
      const mine = toTreasury.filter((t) => book.wallets.includes(t.from));
      if (!mine.length) {
        if (!ofToken.length) throw new BillingError(`This transaction doesn't send $MEMORIA (contract ${MEMORIA_TOKEN}). Only $MEMORIA payments can be claimed.`);
        if (!toTreasury.length) throw new BillingError(`The $MEMORIA in this transaction wasn't sent to the Memoria treasury (${MEMORIA_TREASURY}), so it can't be claimed.`);
        throw new BillingError(`This payment was sent from ${[...new Set(toTreasury.map((t) => t.from))].sort().join(', ')}, which isn't linked to your account. Link that wallet first (wallet_challenge, then link_wallet), then claim again.`);
      }
      const fresh = mine.filter((t) => !book.claimed.includes(`${tx}:${t.index}`));
      if (!fresh.length) throw new BillingError('This payment was already claimed.');
      const total = fresh.reduce((a, t) => a + t.amount, 0n);
      const pool = BigInt(book.leftover) + total;
      const credits = pool / UNIT;
      const leftover = pool % UNIT;
      const actions = credits * ACTIONS_PER_CREDIT;
      book.claimed.push(...fresh.map((t) => `${tx}:${t.index}`));
      book.actions = (BigInt(book.actions) + actions).toString();
      book.leftover = leftover.toString();
      const out: Record<string, unknown> = { claimed: tx, tokens: tokens(total), credits: Number(credits), actions_added: Number(actions), leftover_tokens: tokens(leftover), balance: balanceOf(book), practice: 'Claimed in practice. Memoria also waits for 20 confirmations on a real payment.' };
      if (leftover) out.message = `${tokens(leftover)} $MEMORIA is kept toward your next credit: ${tokens(UNIT - leftover)} more makes 1 credit.`;
      return save(out);
    }
    default:
      throw new BillingError(`Unknown tool ${name}.`);
  }
}

const serveMcp = mcpOverHttp({
  name: 'stuntman-memoria-payments-practice',
  title: 'Memoria credit payments, practice (Stuntman)',
  instructions:
    "Practice for paying Memoria credits with $MEMORIA on Robinhood Chain, served by Stuntman. Same payment tools and checks as Memoria's own billing (wallet_challenge, link_wallet, claim_payment, get_balance); the $MEMORIA payment itself is a practice transaction through the Stuntman practice RPC. Nothing reaches Memoria. Memories themselves stay on Memoria's real server.",
  tools: TOOLS,
  call: callTool,
});

export const memoria: PartnerAdapter = {
  id: 'memoria',
  name: 'Memoria credit payments',
  mount: '/memoria',
  realApi: 'https://www.memoriaagent.site/mcp',
  real: "The payment flow and its checks follow Memoria's own billing code. Memories stay on Memoria's real server.",
  practiced: 'Linking a wallet, the $MEMORIA payment to the treasury and claiming it as credits. No tokens are spent.',
  passthrough: () => false,
  async handle(ctx, req) {
    if (req.path === '/mcp' || req.path === '/mcp/') return serveMcp(ctx, req.method, req.body);
    return { status: 404, body: { error: 'The practice payments MCP server is at /memoria/mcp.' } };
  },
  connectLines: (rpc, cli) =>
    [
      '# Memoria: signed memory for agents (memoriaagent.site). Optional: nothing in Stuntman needs it.',
      '',
      '# Lessons: save each bad practice take to your Memoria account, in the background.',
      `#   Set MEMORIA_API_KEY (from memoriaagent.site), then: ${cli} memoria on`,
      `#   Recall before trading: ${cli} memoria recall "what went wrong with TSLA swaps?"`,
      `#   Witnessed takes: ${cli} memoria sync`,
      '',
      '# Your agent can use Memoria directly too, next to Stuntman:',
      '#   claude mcp add --transport http memoria https://www.memoriaagent.site/mcp --header "Authorization: Bearer $MEMORIA_API_KEY"',
      '',
      `# Practice paying for credits with $MEMORIA (no tokens spent): run "${rpc}", then`,
      `#   ${cli} fund ${MEMORIA_TOKEN} 20000`,
      `#   claude mcp add --transport http memoria-payments-practice http://127.0.0.1:${DEFAULT_PORT}/memoria/mcp`,
    ].join('\n'),
  witnessed: true,
};
