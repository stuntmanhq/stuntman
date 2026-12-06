// Runs the Stuntman worker's functions directly: no GAME key needed.
import { stuntmanWorker } from 'stuntman/game';

const endpoint = process.env.STUNTMAN_ENDPOINT ?? 'http://127.0.0.1:8545';
const worker = await stuntmanWorker({ endpoint });
const run = async (name, args = {}) => (await worker.functions.find((f) => f.name === name).executable(args, () => {})).feedback;

console.log(await run('practice_status'));
console.log(await run('practice_balances'));
console.log(await run('send_practice_transaction', { to: '0x000000000000000000000000000000000000dEaD', value: '10000000000000000' }));
