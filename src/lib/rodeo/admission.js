// src/lib/rodeo/admission.js
//
// Holmdale Pro Rodeo tickets sold at the Holm Graphics counter, printed two ways:
//
//   buildAdmissionReceipt(order, opts)  ESC/POS bytes for the Epson receipt printer
//   renderGiftCardPng(order)            a CR80 card image for the Seaory S25
//   printGiftCard(order, copies)        sends that image to the Holm Card Bridge
//
// `order` is what the rodeo server returns for the sale:
//   { confirmationCode, qrUrl, buyerName, totalCents, hstCents, lines, tickets }
// The QR is the order's own QR, so it scans at the gate like a web order.

import qrcode from 'qrcode-generator';
import { Receipt } from '$lib/pos/escpos.js';
import { rodeoLogoBytes } from './rodeoLogo.js';

const GS = 0x1d, ESC = 0x1b;
const CENTER = [ESC, 0x61, 0x01];
const LEFT = [ESC, 0x61, 0x00];
export const EVENT_DATES = 'July 30 - August 1, 2027';
const money = (c) => `$${((c || 0) / 100).toFixed(2)}`;

// Epson's own QR command (GS ( k): model 2, error level M, `dot` dots a module.
function qr(r, data, dot) {
  const d = Array.from(String(data), (c) => c.charCodeAt(0) & 0x7f);
  const len = d.length + 3;
  r.raw(CENTER);
  r.raw([GS, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0]);
  r.raw([GS, 0x28, 0x6b, 3, 0, 0x31, 0x43, dot]);
  r.raw([GS, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x31]);
  r.raw([GS, 0x28, 0x6b, len & 0xff, len >> 8, 0x31, 0x50, 0x30]).raw(d);
  r.raw([GS, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30]);
  return r.raw(LEFT);
}

function ticketLine(t) {
  return `${t.name}${t.is19 ? ' (19+)' : ''}`;
}

/**
 * order: rodeo server order. opts: { width, method: 'card'|'cash'|'cheque',
 * card: { brand, last4 }, kickDrawer }
 */
export function buildAdmissionReceipt(order, { width = 42, method = 'card', card = null, kickDrawer = false } = {}) {
  const r = new Receipt(width);
  try { r.raw(CENTER).raw(Array.from(rodeoLogoBytes())).raw(LEFT); }
  catch { /* logo is decoration */ }
  r.big('HOLMDALE PRO RODEO');
  r.center(`2027 TICKETS - ${EVENT_DATES}`);
  r.feed(1);
  qr(r, order.qrUrl, width >= 42 ? 7 : 6);
  r.center('Show this QR code at the gate');
  r.raw([ESC, 0x45, 1]).center(order.confirmationCode).raw([ESC, 0x45, 0]);
  r.rule();

  // Who and what: one line per person, grouped under their ticket.
  const groups = [];
  for (const t of order.tickets || []) {
    const key = `${t.label}|${t.dayLabel || ''}`;
    let g = groups.find((x) => x.key === key);
    if (!g) groups.push(g = { key, title: t.dayLabel && t.dayLabel !== 'Weekend pass' ? `${t.label} - ${t.dayLabel}` : t.label, people: [] });
    g.people.push(ticketLine(t));
  }
  for (const g of groups) {
    r.bold(g.title);
    for (const p of g.people) r.wrap(p, 2);
  }
  r.rule();

  for (const l of order.lines || []) r.pair(l.label + (l.day ? ` (${l.day})` : ''), money(l.priceCents));
  r.pair('Before HST', money((order.totalCents || 0) - (order.hstCents || 0)));
  r.pair('HST', money(order.hstCents));
  r.pair('TOTAL', money(order.totalCents), { bold: true });
  const how = method === 'card'
    ? `Card${card?.brand ? ` ${String(card.brand).toUpperCase()}` : ''}${card?.last4 ? ` ****${card.last4}` : ''}`
    : method === 'cheque' ? 'Cheque' : 'Cash';
  r.pair('Paid', how);
  r.rule();
  r.wrap(`Buyer: ${order.buyerName || ''}`);
  r.wrap('Sold at Holm Graphics for Holmdale Pro Rodeo. Names can be changed with the link in the ticket email, or at the gate.');
  r.center('holmdalerodeo.ca');
  r.cut();
  if (kickDrawer) r.kickDrawer();
  return r.toBytes();
}

// ─── Gift card (Seaory S25, CR80) ────────────────────────────────────────────
// 3.375 x 2.125 in at 300 ppi. No full bleed: the S25 breaks ribbons printing
// to the edge, so the art sits inside a 1/16 in white edge with rounded corners
// (same rule as the staff nametags).

const PPI = 300;
const W = Math.round(3.375 * PPI), H = Math.round(2.125 * PPI);
const EDGE = Math.round(PPI / 16);
const DARK = '#1c1917', GOLD = '#facc15', CREAM = '#fafaf9';

function logoBits() {
  const b = rodeoLogoBytes();
  const wBytes = b[4] | (b[5] << 8);
  return { w: wBytes * 8, h: b[6] | (b[7] << 8), wBytes, data: b.subarray(8) };
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function fitText(ctx, text, maxW, size, weight = 'bold', family = 'Arial, Helvetica, sans-serif') {
  let s = size;
  do { ctx.font = `${weight} ${s}px ${family}`; s -= 1; } while (ctx.measureText(text).width > maxW && s > 12);
  return text;
}

/** Card image as a PNG data URL. */
export function renderGiftCardPng(order) {
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);

  // Dark print area inside the white edge.
  roundRect(ctx, EDGE, EDGE, W - 2 * EDGE, H - 2 * EDGE, Math.round(PPI / 8) - EDGE);
  ctx.fillStyle = DARK; ctx.fill();

  // QR on a cream tile, left side, big enough to scan from a phone screen distance.
  const tile = H - 2 * EDGE - 70;
  const tx = EDGE + 35, ty = EDGE + 35;
  roundRect(ctx, tx, ty, tile, tile, 18);
  ctx.fillStyle = CREAM; ctx.fill();
  const q = qrcode(0, 'M');
  q.addData(order.qrUrl);
  q.make();
  const n = q.getModuleCount();
  const cell = Math.floor((tile - 36) / n);
  const qs = cell * n;
  const qx = tx + Math.floor((tile - qs) / 2), qy = ty + Math.floor((tile - qs) / 2);
  ctx.fillStyle = '#000';
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) if (q.isDark(row, col)) ctx.fillRect(qx + col * cell, qy + row * cell, cell, cell);
  }

  // Right side: logo, title, what it's for, code.
  const rx = tx + tile + 34;
  const rw = W - EDGE - 30 - rx;
  let y = EDGE + 30;
  try {
    const logo = logoBits();
    const lh = 150, ls = lh / logo.h, lw = Math.round(logo.w * ls);
    const lx = rx + Math.round((rw - lw) / 2);
    ctx.fillStyle = GOLD;
    for (let yy = 0; yy < lh; yy++) {
      const sy = Math.min(logo.h - 1, Math.floor(yy / ls));
      for (let xx = 0; xx < lw; xx++) {
        const sx = Math.min(logo.w - 1, Math.floor(xx / ls));
        if (logo.data[sy * logo.wBytes + (sx >> 3)] & (0x80 >> (sx & 7))) ctx.fillRect(lx + xx, y + yy, 1, 1);
      }
    }
    y += lh + 18;
  } catch { y += 10; }

  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
  const cx = rx + rw / 2;
  ctx.fillStyle = GOLD;
  fitText(ctx, 'HOLMDALE PRO RODEO', rw, 44, '900');
  ctx.fillText('HOLMDALE PRO RODEO', cx, y + 34); y += 50;
  ctx.fillStyle = CREAM;
  fitText(ctx, 'GIFT TICKETS 2027', rw, 36);
  ctx.fillText('GIFT TICKETS 2027', cx, y + 30); y += 46;
  ctx.fillStyle = '#d6d3d1';
  fitText(ctx, EVENT_DATES, rw, 26, 'normal');
  ctx.fillText(EVENT_DATES, cx, y + 22); y += 40;

  // What the card holds, e.g. "2 x Weekend Pass".
  const counts = {};
  for (const l of order.lines || []) {
    const k = l.label + (l.day ? ` (${l.day[0].toUpperCase()}${l.day.slice(1)})` : '');
    counts[k] = (counts[k] || 0) + 1;
  }
  const what = Object.entries(counts).map(([k, v]) => `${v} x ${k}`);
  ctx.fillStyle = CREAM;
  for (const w of what.slice(0, 2)) {
    fitText(ctx, w, rw, 28);
    ctx.fillText(w, cx, y + 24); y += 34;
  }
  if (what.length > 2) { ctx.font = 'normal 22px Arial'; ctx.fillText(`+ ${what.length - 2} more`, cx, y + 20); }

  ctx.fillStyle = GOLD;
  ctx.font = 'bold 26px Consolas, Menlo, monospace';
  ctx.fillText(order.confirmationCode, cx, H - EDGE - 30);
  return c.toDataURL('image/png');
}

// Holm Card Bridge on the PC the S25 is plugged into (RODEOOPS2). Same setting
// as the nametag printer: localStorage 'hg_card_bridge' points a PC elsewhere.
const DEFAULT_BRIDGE = 'http://10.10.1.137:7780';
const LOCAL = { targetAddressSpace: 'local' };
export function cardBridgeUrl() {
  try { return (localStorage.getItem('hg_card_bridge') || DEFAULT_BRIDGE).replace(/\/+$/, ''); }
  catch { return DEFAULT_BRIDGE; }
}

export async function printGiftCard(order, copies = 1) {
  const base = cardBridgeUrl();
  try {
    const h = await fetch(`${base}/health`, { ...LOCAL, cache: 'no-store' });
    if (!h.ok) throw new Error();
  } catch {
    throw new Error(`Can't reach the card printer at ${base}. Check the "Holm Card Bridge" window is open on RODEOOPS2, ` +
      'and that Chrome is allowed to use the local network for this site (padlock > Site settings).');
  }
  const png = renderGiftCardPng(order);
  for (let i = 0; i < copies; i++) {
    const r = await fetch(`${base}/print`, {
      ...LOCAL, method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pngBase64: png, badgeId: `${order.confirmationCode}-${i + 1}`, name: `Rodeo gift ${order.confirmationCode}` }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(`Card ${i + 1} did not print: ${j.error || r.status}`);
  }
}
