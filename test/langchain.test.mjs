// Stuntman tools in a real LangChain agent (createAgent, LangGraph under the
// hood), with a scripted chat model standing in for the LLM.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { startAnvil, deployFixtures, chain, freePort } from './helpers.mjs';

const W = await import('../dist/witness.js');
const { memoryKV } = await import('../dist/kv.js');
const { LAUNCH } = await import('../dist/launch.js');
const { createAgent } = await import('langchain');
const { BaseChatModel } = await import('@langchain/core/language_models/chat_models');
const { AIMessage } = await import('@langchain/core/messages');
const { stuntmanTools, PRACTICE_INSTRUCTIONS } = await import('stuntman/langchain');

// Calls the given tools in order, then answers with the last tool output.
class ScriptedChatModel extends BaseChatModel {
  constructor(calls) {
    super({});
    this.calls = calls;
    this.turn = 0;
  }
  _llmType() {
    return 'scripted';
  }
  bindTools() {
    return this;
  }
  async _generate(messages) {
    const step = this.calls[this.turn++];
    const message = step
      ? new AIMessage({ content: '', tool_calls: [{ id: `call_${this.turn}`, name: step[0], args: step[1], type: 'tool_call' }] })
      : new AIMessage(String(messages.at(-1).content));
    return { generations: [{ message, text: String(message.content) }] };
  }
}

describe('LangChain', () => {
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

  it('makes standard LangChain tools', async () => {
    const tools = await stuntmanTools({ endpoint });
    assert.equal(tools.length, 5);
    assert.match(await tools.find((t) => t.name === 'stuntman_practice_status').invoke({}), /Practicing as/);
  });

  it('runs a createAgent agent that funds and practices a transfer, kept on the record', async () => {
    const agent = createAgent({
      model: new ScriptedChatModel([
        ['stuntman_add_practice_money', { asset: 'ETH', amount: '1' }],
        ['stuntman_send_practice_transaction', { to: '0x000000000000000000000000000000000000bEEF', value: '10000000000000000' }],
        ['stuntman_practice_takes', { limit: 5 }],
      ]),
      systemPrompt: PRACTICE_INSTRUCTIONS,
      tools: await stuntmanTools({ endpoint }),
    });
    const out = await agent.invoke({ messages: [{ role: 'user', content: 'Practice sending 0.01 ETH to 0xbeef.' }] });
    const final = String(out.messages.at(-1).content);
    assert.match(final, /Take 1: filled/);
    assert.equal((await W.agentRecord(env, account)).counts.simulated, 1);
    assert.equal(await chainNonce(), '0x0');
  });
});
