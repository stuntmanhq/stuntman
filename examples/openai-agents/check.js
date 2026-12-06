// Calls the Stuntman tools the agent would get: no model, no key.
import { stuntmanTools } from 'stuntman/openai';

const endpoint = process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';
const tools = Object.fromEntries((await stuntmanTools({ endpoint })).map((t) => [t.name, t]));
const call = (name, args = {}) => tools[name].invoke({}, JSON.stringify(args));

console.log(await call('stuntman_practice_status'));
console.log(await call('stuntman_practice_balances'));
console.log(await call('stuntman_send_practice_transaction', { to: '0x000000000000000000000000000000000000dEaD', value: '10000000000000000', data: null }));
