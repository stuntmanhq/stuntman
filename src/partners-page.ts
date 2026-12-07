// /partners and /embed/<partner>, rendered on the server from the adapter registry.
import { fillTemplate } from './record-page.js';
import type { EmbedFlow, PartnerAdapter } from './partner.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function renderPartnersPage(template: string, base: string, adapters: PartnerAdapter[]): { status: number; html: string } {
  const title = 'Real apps, practiced: Stuntman';
  const description = 'Practice versions of real apps on Robinhood Chain. Reads and quotes stay real; anything that spends money or changes state is practiced.';
  const cards = adapters
    .map(
      (a) => `<article class="partner-card" id="${esc(a.id)}">
      <h2>${esc(a.name)}</h2>
      ${a.collaboration ? `<p class="partner-note">${esc(a.collaboration)}</p>` : ''}
      <dl class="rows">
        <dt>Real</dt><dd>${esc(a.real)}</dd>
        <dt>Practiced</dt><dd>${esc(a.practiced)}</dd>
        <dt>Connect</dt><dd><code>npx stuntman connect ${esc(a.id)}</code></dd>
      </dl>
      ${a.embed ? `<p class="partner-embed"><a href="/embed/${esc(a.id)}">Try it in your browser</a>. Embed it: <code>&lt;iframe src="${esc(base)}/embed/${esc(a.id)}" width="100%" height="420"&gt;&lt;/iframe&gt;</code></p>` : ''}
    </article>`,
    )
    .join('\n    ');
  const main = `<main id="main">
  <div class="wrap page-head">
    <p class="kicker">Apps</p>
    <h1>Real apps, practiced.</h1>
    <p class="lede">Your agent talks to these apps the way it will live. Reads and quotes come from the real API; anything that spends money or changes state stays on the practice ledger. Your keys never reach the app.</p>
  </div>
  <div class="wrap partners">
    ${cards}
    <section class="partner-card add-api" aria-labelledby="add-api">
      <h2 id="add-api">Add your API</h2>
      <p>Nothing needed on your side. <a href="https://github.com/stuntmanhq/stuntman/issues/new" rel="noopener">Open an issue</a> with your API docs.</p>
      <p class="partner-note">Being listed here is not an endorsement by the app.</p>
    </section>
  </div>
</main>`;
  const html = fillTemplate(template, { title, description, url: `${base}/partners`, status: 200 }, main).replace(/<meta name="robots" content="noindex">\n?/, '');
  return { status: 200, html };
}

const page = (theme: string, body: string) => `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Practice mode by Stuntman</title>
<link rel="stylesheet" href="/css/site.css">
<link rel="stylesheet" href="/css/embed.css">
<script type="module" src="/js/embed.js"></script>
</head>
<body class="embed">
${body}
<footer class="embed-foot"><a href="https://stuntmanhq.xyz" target="_blank" rel="noopener">Practice mode by Stuntman</a></footer>
</body>
</html>`;

/** The hosted Simulate embed: the flow's steps, simulated in the visitor's browser by /js/embed.js. */
export function renderEmbed(adapter: PartnerAdapter | undefined, flow: EmbedFlow | null, theme: string): { status: number; html: string } {
  const t = theme === 'light' ? 'light' : 'dark';
  if (!adapter || !adapter.embed) return { status: 404, html: page(t, '<main class="embed-main"><p class="hint">No practice demo for this app yet.</p></main>') };
  if (!flow) return { status: 503, html: page(t, `<main class="embed-main"><h1>${esc(adapter.name)}</h1><p class="hint">The demo could not load right now. Try again in a minute.</p></main>`) };
  // A data block, not a script: the page's CSP runs only /js/embed.js.
  const data = JSON.stringify(flow).replace(/</g, '\\u003c');
  return {
    status: 200,
    html: page(
      t,
      `<main class="embed-main">
<h1>${esc(adapter.name)} <span class="embed-kicker">practice</span></h1>
<p class="embed-intro">${esc(flow.intro)}</p>
<button class="btn primary small" type="button" id="embed-run">Run it</button>
<ol class="embed-takes" id="embed-takes" aria-live="polite"></ol>
<script type="application/json" id="embed-flow">${data}</script>
</main>`,
    ),
  };
}
