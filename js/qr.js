// QR codes for a route's link, with the MapTracer logo and name in the middle. qrcode-generator (vendored)
// encodes; this file picks the error correction and draws the code on a canvas.

import { qrcode } from '../vendor/qrcode-generator/qrcode.mjs';
import { FONT } from './profile.js';

export const BADGE_TEXT = 'MapTracer.app';

// The badge (the logo, with "MapTracer.app" under it, on white) hides the middle of the code, and
// error correction restores it: level H recovers up to 30% of the code, Q 25%. H makes the code
// bigger, so longer links use Q; links too long for Q use M or L, which leave no room for a badge.
// `badge` is the share of the code's width the badge covers: about the logo's width, with the text
// as small as it needs to be to fit under it, so a little taller than wide.
const LEVELS = [
  { ecl: 'H', badge: 0.28, maxSize: 61 },
  { ecl: 'Q', badge: 0.22 },
  { ecl: 'M', badge: 0 },
  { ecl: 'L', badge: 0 },
];

const odd = (v) => 2 * Math.round((v - 1) / 2) + 1;

/**
 * The QR code for `text`: { size, ecl, badge, dark(row, col) }, where `size` is its width in
 * modules and `badge` the { w, h } in modules of the rectangle kept clear in the middle (null for
 * none). Null if the text is too long.
 */
export function makeQr(text) {
  // Byte mode takes one character per byte, so encode as UTF-8 first.
  const data = Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join('');
  for (const { ecl, badge, maxSize = Infinity } of LEVELS) {
    const code = qrcode(0, ecl); // 0: the smallest version that fits
    try {
      code.addData(data, 'Byte');
      code.make();
    } catch {
      continue; // too long for this level
    }
    const size = code.getModuleCount();
    if (size > maxSize) continue;
    // Odd sides, like `size`, so the badge is centered on whole modules.
    const w = badge ? odd(size * badge) : 0;
    return { size, ecl, badge: w ? { w, h: odd(w * 1.15) } : null, dark: (r, c) => code.isDark(r, c) };
  }
  return null;
}

export function roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** The MapTracer logo, as in favicon.svg, in the square at (x, y) with side `size`. */
export function drawLogo(ctx, x, y, size) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / 32, size / 32);
  roundedRect(ctx, 0, 0, 32, 32, 8);
  ctx.fillStyle = '#d6246e';
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(7, 24);
  ctx.lineTo(12, 13);
  ctx.lineTo(19, 18);
  ctx.lineTo(25, 8);
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2.4;
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.fillStyle = '#fff';
  for (const [cx, cy, r] of [[7, 24, 2.8], [12, 13, 2.2], [19, 18, 2.2], [25, 8, 2.8]]) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

// The logo with "MapTracer.app" under it, black on white, filling the box (x0, y0)–(x1, y1).
function drawBadge(ctx, x0, y0, x1, y1, module) {
  const w = x1 - x0;
  const h = y1 - y0;
  const pad = Math.max(1, 0.45 * module);
  const side = Math.max(1, 0.6 * module); // a little more room beside the text than above and below
  const gap = Math.max(1, 0.3 * module);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x0, y0, w, h);
  ctx.font = `700 100px ${FONT}`;
  const font = Math.min(((w - 2 * side) * 100) / ctx.measureText(BADGE_TEXT).width, h / 4);
  const logo = Math.min(w - 2 * pad, h - 2 * pad - gap - font);
  const top = y0 + (h - (logo + gap + font)) / 2;
  drawLogo(ctx, x0 + (w - logo) / 2, top, logo);
  ctx.font = `700 ${font}px ${FONT}`;
  ctx.fillStyle = '#000000';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(BADGE_TEXT, x0 + w / 2, top + logo + gap + font * 0.78);
}

/**
 * Draws `qr` in the square at (x, y) with side `side` pixels, including a light border `quiet`
 * modules wide (the standard asks for 4). With `light` null, only the dark modules (and the
 * badge, on its own white) are drawn.
 */
export function drawQr(ctx, qr, x, y, side, { quiet = 4, dark = '#111418', light = '#ffffff' } = {}) {
  x = Math.round(x);
  y = Math.round(y);
  const n = qr.size + 2 * quiet;
  const edge = (i) => Math.round(((i + quiet) / n) * side); // module boundaries on whole pixels: no seams
  const { w = 0, h = 0 } = qr.badge || {};
  const [c0, c1] = [(qr.size - w) / 2, (qr.size + w) / 2];
  const [r0, r1] = [(qr.size - h) / 2, (qr.size + h) / 2];
  const clear = (r, c) => !qr.dark(r, c) || (r >= r0 && r < r1 && c >= c0 && c < c1);
  ctx.save();
  if (light) {
    ctx.fillStyle = light;
    ctx.fillRect(x, y, side, side);
  }
  ctx.fillStyle = dark;
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (clear(r, c)) continue;
      let end = c + 1;
      while (end < qr.size && !clear(r, end)) end++;
      ctx.fillRect(x + edge(c), y + edge(r), edge(end) - edge(c), edge(r + 1) - edge(r));
      c = end;
    }
  }
  if (qr.badge) drawBadge(ctx, x + edge(c0), y + edge(r0), x + edge(c1), y + edge(r1), side / n);
  ctx.restore();
}
