// The link preview for a record: 1200x630, drawn as SVG and rendered to PNG on
// the server (social sites don't show SVG previews). It shows what makes a
// shared link look like proof: takes, fill rate, bad-take rate, P&L, verdict.

import type { Scorecard } from './scorecard.js';

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const usd = (v: number) => `${v < 0 ? '-' : v > 0 ? '+' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function recordPreviewSvg(account: string | null, s: Scorecard | null): string {
  const short = account ? `${account.slice(0, 6)}…${account.slice(-4)}` : 'No record';
  const ready = !!s?.ready;
  const verdict = !s ? 'NO RECORD YET' : ready ? 'READY TO GO LIVE' : 'NOT READY YET';
  const vColor = !s ? '#7c7c76' : ready ? '#5fbf77' : '#e8735a';
  const fill = s && s.takes ? `${Math.round((s.filled / s.takes) * 100)}%` : '-';
  const bad = s ? `${(s.badRate * 100).toFixed(1)}%` : '-';
  const pnl = s?.pnlUsd === null || s?.pnlUsd === undefined ? '-' : usd(s.pnlUsd);
  const dd = s?.maxDrawdownUsd === null || s?.maxDrawdownUsd === undefined ? '-' : `$${s.maxDrawdownUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const stat = (x: number, label: string, value: string, color = '#EDEBE6') =>
    `<text x="${x}" y="430" font-family="IBM Plex Sans" font-size="26" fill="#a9a8a1">${esc(label)}</text><text x="${x}" y="490" font-family="IBM Plex Mono Medium" font-size="52" fill="${color}">${esc(value)}</text>`;
  const vw = verdict.length * 19 + 48;
  // Equity line, when there is one.
  let line = '';
  if (s && s.pnlUsd !== null && s.curve.length > 2 && Math.max(...s.curve) !== Math.min(...s.curve)) {
    const min = Math.min(...s.curve);
    const max = Math.max(...s.curve);
    const span = max - min || 1;
    const pts = s.curve.map((v, i) => `${(700 + (i / (s.curve.length - 1)) * 420).toFixed(1)},${(300 - ((v - min) / span) * 120).toFixed(1)}`).join(' ');
    line = `<polyline fill="none" stroke="${s.curve[s.curve.length - 1] >= s.curve[0] ? '#5fbf77' : '#e8735a'}" stroke-width="5" stroke-linejoin="round" points="${pts}"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <rect width="1200" height="630" fill="#121314"/>
  <rect x="0" y="0" width="1200" height="10" fill="#F2C230"/>
  <g transform="translate(80 70)">
    <path d="M0 22 44 14l1.4 7-44.6 8Z" fill="#F2C230"/>
    <rect x="1" y="30" width="43" height="26" rx="4" fill="#EDEBE6"/>
    <text x="64" y="48" font-family="Archivo SemiBold" font-size="34" fill="#EDEBE6">Stuntman</text>
  </g>
  <text x="80" y="200" font-family="IBM Plex Sans" font-size="30" fill="#a9a8a1">Witnessed practice record</text>
  <text x="80" y="270" font-family="IBM Plex Mono Medium" font-size="64" fill="#EDEBE6">${esc(short)}</text>
  <rect x="80" y="305" width="${vw}" height="56" rx="6" fill="none" stroke="${vColor}" stroke-width="3"/>
  <text x="104" y="343" font-family="IBM Plex Mono Medium" font-size="28" fill="${vColor}">${esc(verdict)}</text>
  ${line}
  ${stat(80, 'Takes', s ? s.takes.toLocaleString('en-US') : '-')}
  ${stat(330, 'Filled', fill)}
  ${stat(560, 'Bad takes', bad, s && s.badRate > 0 ? '#e8735a' : '#EDEBE6')}
  ${stat(820, 'P&L', pnl, s?.pnlUsd ? (s.pnlUsd < 0 ? '#e8735a' : '#5fbf77') : '#EDEBE6')}
  <text x="80" y="560" font-family="IBM Plex Sans" font-size="24" fill="#7c7c76">Simulated at the latest block on Robinhood Chain, signed by the witness.</text>
  <text x="80" y="596" font-family="IBM Plex Sans" font-size="24" fill="#7c7c76">${dd === '-' ? 'Never broadcast.' : `Worst drawdown ${esc(dd)}. Never broadcast.`}</text>
  <text x="1120" y="80" text-anchor="end" font-family="IBM Plex Mono" font-size="24" fill="#F2C230">stuntmanhq.xyz</text>
</svg>`;
}
