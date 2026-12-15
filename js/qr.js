// QR codes for a route's link, with the MapTracer logo in the middle. qrcode-generator (vendored)
// encodes; this file picks the error correction and draws the code on a canvas.

import { qrcode } from '../vendor/qrcode-generator/qrcode.mjs';

// The logo hides the middle of the code, and error correction restores it: level H recovers up to
// 30% of the code, Q 25%. H makes the code bigger, so longer links use Q; links too long for Q use M
// or L, which leave no room for a logo. `logo` is the share of the code's width the logo covers.
const LEVELS = [
  { ecl: 'H', logo: 0.24, maxSize: 61 },
  { ecl: 'Q', logo: 0.2 },
  { ecl: 'M', logo: 0 },
  { ecl: 'L', logo: 0 },
];

/**
 * The QR code for `text`: { size, ecl, logo, dark(row, col) }, where `size` is its width in modules
 * and `logo` the width of the square kept clear for the logo (0 for none). Null if it's too long.
 */
export function makeQr(text) {
  // Byte mode takes one character per byte, so encode as UTF-8 first.
  const data = Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join('');
  for (const { ecl, logo, maxSize = Infinity } of LEVELS) {
    const code = qrcode(0, ecl); // 0: the smallest version that fits
    try {
      code.addData(data, 'Byte');
      code.make();
    } catch {
      continue; // too long for this level
    }
    const size = code.getModuleCount();
    if (size > maxSize) continue;
    // Odd, like `size`, so the logo is centered on whole modules.
    let l = Math.round(size * logo);
    if (l && l % 2 === 0) l--;
    return { size, ecl, logo: l, dark: (r, c) => code.isDark(r, c) };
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

/**
 * Draws `qr` in the square at (x, y) with side `side` pixels, including a light border `quiet`
 * modules wide (the standard asks for 4). With `light` null, only the dark modules are drawn.
 */
export function drawQr(ctx, qr, x, y, side, { quiet = 4, dark = '#111418', light = '#ffffff' } = {}) {
  x = Math.round(x);
  y = Math.round(y);
  const n = qr.size + 2 * quiet;
  const edge = (i) => Math.round(((i + quiet) / n) * side); // module boundaries on whole pixels: no seams
  const lo = (qr.size - qr.logo) / 2;
  const hi = lo + qr.logo;
  const clear = (r, c) => !qr.dark(r, c) || (r >= lo && r < hi && c >= lo && c < hi);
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
  if (qr.logo) {
    const inset = Math.max(1, (0.6 * side) / n); // a little light margin between logo and code
    drawLogo(ctx, x + edge(lo) + inset, y + edge(lo) + inset, edge(hi) - edge(lo) - 2 * inset);
  }
  ctx.restore();
}
