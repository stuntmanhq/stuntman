// Shapes the Robinhood Chain (Arbitrum Nitro) node really returns, captured
// from eth_simulateV1 on mainnet: a revert has empty returnData and the reason
// only in error.message.
import { it } from 'node:test';
import assert from 'node:assert/strict';

const { simulateV1 } = await import('../dist/simulate.js');
const { cleanError } = await import('../dist/engine.js');
const { revertReason } = await import('../dist/chain.js');

const fakeRpc = (calls) => ({ request: async () => [{ calls }] });
const from = '0x5354554e544d414e00000000000000000000beef';

it('reads a Nitro revert reason from error.message', async () => {
  const [out] = await simulateV1(
    fakeRpc([{ status: '0x0', gasUsed: '0x2aa5f', returnData: '0x', logs: [], error: { code: -32000, message: 'execution reverted: Too little received' } }]),
    [{ from, to: from, data: '0x', value: 0n }],
    {},
  );
  assert.equal(out.success, false);
  assert.equal(revertReason(out.returnData), undefined);
  assert.equal(cleanError(out.error), 'Too little received');
});

it('prefers revert data from error.data when returnData is empty', async () => {
  const data = '0x08c379a0000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000044e6f706500000000000000000000000000000000000000000000000000000000';
  const [out] = await simulateV1(fakeRpc([{ status: '0x0', gasUsed: '0x5208', returnData: '0x', error: { message: 'execution reverted', data } }]), [{ from, to: from, data: '0x', value: 0n }], {});
  assert.equal(revertReason(out.returnData), 'Nope');
});

it('cleans node error prefixes', () => {
  assert.equal(cleanError('execution reverted: nope'), 'nope');
  assert.equal(cleanError('execution reverted'), 'execution reverted');
  assert.equal(cleanError('out of gas'), 'out of gas');
  assert.equal(cleanError(undefined), undefined);
});
