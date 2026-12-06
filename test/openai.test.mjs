// Stuntman tools in a real OpenAI Agents SDK run, with a scripted model
// standing in for the LLM, against a witness endpoint on a local chain.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { startAnvil, deployFixtures, chain, freePort } from './helpers.mjs';

const W = await import('../dist/witness.js');
const { memoryKV } = await import('../dist/kv.js');
const { LAUNCH } = await import('../dist/launch.js');
const { Agent, run, Usage, setTracingDisabled } = await import('@openai/agents');
const { stuntmanTools, PRACTICE_INSTRUCTIONS } = await import('stuntman/openai');
setTracingDisabled(true);

// Calls the given tools in order, then answers with the last tool output.
function scriptedModel(calls) {
  let turn = 0;
  return {
    async getResponse(request) {
      const step = calls[turn++];
      if (step) return { usage: new Usage(), output: [{ type: 'function_call', callId: `call_${turn}`, name: step[0], arguments: JSON.stringify(step[1]), status: 'completed' }] };
      const outputs = request.input.filter((i) => i.type === 'function_call_result');
      const last = outputs.at(-1)?.output;
      const text = typeof last === 'string' ? last : last?.text ?? JSON.stringify(last);
      return { usage: new Usage(), output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }] };
    },
    async *getStreamedResponse() {},
  };
}

describe('OpenAI Agents SDK', () => {
  let anvil, env, server, endpoint, agentKey, account;
  before(async () => {
    anvil = await startAnvil();
    await deployFixtures(anvil.url);
    env = { kv: memoryKV(), witnessKey: generatePrivateKey(), rpcUrl: anvil.url, chainId: chain.id, launch: { ...LAUNCH, token: null, credits: null }, baseUrl: '', priceUsd: async () => null, fetcher: async () => new Response('{}') };
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const out = await W.witnessRpc(env, req.url.split('/').pop(), JSON.parse(Buffer.concat(chunks).toString()));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      });
    });
    const port = await freePort();
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
    agentKey = generatePrivateKey();
    account = privateKeyToAccount(agentKey).address;
    const issued = new Date().toISOString();
    const signature = await privateKeyToAccount(agentKey).signMessage({ message: W.registerMessage(account, issued) });
    const { endpoint: remote } = await W.register(env, { account, issued, signature });
    endpoint = `http://127.0.0.1:${port}/w/${remote.split('/').pop()}`;
  });

  after(() => {
    server?.close();
    anvil?.stop();
  });

  const chainNonce = async () => (await (await fetch(anvil.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionCount', params: [account, 'latest'] }) })).json()).result;

  it('gives the agent the practice tools with strict schemas', async () => {
    const tools = await stuntmanTools({ endpoint });
    assert.deepEqual(tools.map((t) => t.name), ['stuntman_practice_status', 'stuntman_practice_balances', 'stuntman_practice_scorecard', 'stuntman_practice_takes', 'stuntman_send_practice_transaction', 'stuntman_practice_swap', 'stuntman_add_practice_money']);
    for (const t of tools) assert.equal(t.parameters.additionalProperties, false);
    assert.match(PRACTICE_INSTRUCTIONS, /never broadcast/);
  });

  it('runs an agent that funds and practices a transfer, kept on the record', async () => {
    const agent = new Agent({
      name: 'Trader',
      instructions: PRACTICE_INSTRUCTIONS,
      tools: await stuntmanTools({ endpoint }),
      model: scriptedModel([
        ['stuntman_add_practice_money', { asset: 'ETH', amount: '1' }],
        ['stuntman_send_practice_transaction', { to: '0x000000000000000000000000000000000000bEEF', value: '10000000000000000', data: null }],
      ]),
    });
    const result = await run(agent, 'Practice sending 0.01 ETH to 0xbeef.');
    assert.match(String(result.finalOutput), /Take 1: filled/);
    assert.match(String(result.finalOutput), /Nothing was broadcast/);
    assert.equal((await W.agentRecord(env, account)).counts.simulated, 1);
    assert.equal(await chainNonce(), '0x0');
  });

  it('reports a bad address back to the agent instead of throwing', async () => {
    const send = (await stuntmanTools({ endpoint })).find((t) => t.name === 'stuntman_send_practice_transaction');
    assert.match(await send.invoke({}, JSON.stringify({ to: '0x123', data: null, value: null })), /Failed: to must be/);
  });
});
