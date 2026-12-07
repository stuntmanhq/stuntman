// A minimal MCP server over streamable HTTP with JSON answers, for practice
// versions of apps' MCP servers (Robinhood Agentic Trading, Memoria payments).
import type { PartnerContext, PartnerResponse } from './partner.js';
import { VERSION } from './version.js';

export interface McpTool {
  name: string;
  description: string;
  inputSchema: object;
}

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export function mcpOverHttp(server: {
  name: string;
  title: string;
  instructions: string;
  tools: readonly McpTool[];
  call: (ctx: PartnerContext, name: string, args: Record<string, unknown>) => Promise<unknown>;
}): (ctx: PartnerContext, method: string, body: string | undefined) => Promise<PartnerResponse> {
  async function answer(ctx: PartnerContext, msg: RpcMessage): Promise<unknown | null> {
    const id = msg.id ?? null;
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    if (msg.id === undefined) return null; // a notification
    switch (msg.method) {
      case 'initialize': {
        const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18';
        return ok({ protocolVersion: asked, capabilities: { tools: { listChanged: false } }, serverInfo: { name: server.name, title: server.title, version: VERSION }, instructions: server.instructions });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: server.tools });
      case 'tools/call': {
        const name = String(msg.params?.name ?? '');
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        if (!server.tools.some((t) => t.name === name)) return ok({ content: [{ type: 'text', text: `Unknown tool ${name}.` }], isError: true });
        try {
          const result = await server.call(ctx, name, args);
          const structured = Array.isArray(result) ? { items: result } : (result as Record<string, unknown>);
          return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: structured, isError: false });
        } catch (e) {
          return ok({ content: [{ type: 'text', text: (e as Error).message }], isError: true });
        }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method ${msg.method} is not supported.` } };
    }
  }

  return async (ctx, method, body) => {
    if (method === 'DELETE') return { status: 200, body: {} };
    if (method !== 'POST') return { status: 405, body: { error: 'Use POST with JSON-RPC. This practice server answers with JSON and has no event stream.' } };
    let parsed: unknown;
    try {
      parsed = JSON.parse(body ?? '');
    } catch {
      return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } } };
    }
    if (Array.isArray(parsed)) {
      const out = (await Promise.all(parsed.map((m) => answer(ctx, m as RpcMessage)))).filter((x) => x !== null);
      return out.length ? { status: 200, body: out } : { status: 202, body: undefined };
    }
    const out = await answer(ctx, parsed as RpcMessage);
    return out === null ? { status: 202, body: undefined } : { status: 200, body: out };
  };
}
