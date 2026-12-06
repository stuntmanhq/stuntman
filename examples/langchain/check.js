// Calls the Stuntman LangChain tools directly: no model, no key.
import { stuntmanTools } from 'stuntman/langchain';

const endpoint = process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';
const tools = Object.fromEntries((await stuntmanTools({ endpoint })).map((t) => [t.name, t]));

console.log(await tools.stuntman_practice_status.invoke({}));
console.log(await tools.stuntman_practice_balances.invoke({}));
console.log(await tools.stuntman_send_practice_transaction.invoke({ to: '0x000000000000000000000000000000000000dEaD', value: '10000000000000000' }));
