// Elevation profile chart, drawn on a canvas. Shared by the on-screen panel and the image export.

import { UNITS, clamp, elevationAt, numberFormat } from './geo.js';

export const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

/** A "nice" tick step (1, 2 or 5 × 10^k) splitting `span` into about `count` parts. */
export function niceStep(span, count) {
  const raw = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const norm = raw / mag;
  return (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
}

const decimalsFor = (step) => Math.max(0, -Math.floor(Math.log10(step) + 1e-9));

// The next step up in the 1, 2, 5 × 10^k series.
function nextNice(step) {
  const mag = 10 ** Math.floor(Math.log10(step) + 1e-9);
  const n = Math.round(step / mag);
  return (n < 2 ? 2 : n < 5 ? 5 : 10) * mag;
}

/**
 * Draws the profile into the box (x, y, w, h) and returns its geometry for hit-testing,
 * or null when there is nothing to draw.
 *
 * samples: [{d, e}] in metres; marks: waypoint distances; hoverD: distance to highlight.
 * colors: { line, fillTop, fillBottom, grid, text, mark, hover, bg }.
 */
export function drawProfile(ctx, o) {
  const { x, y, w, h, samples, units, colors, marks = [], hoverD = null, scale = 1, dim = false } = o;
  const u = UNITS[units];
  const total = samples.length ? samples[samples.length - 1].d : 0;
  if (!(total > 0)) return null;

  let lo = Infinity;
  let hi = -Infinity;
  for (const s of samples) {
    if (s.e == null) continue;
    const v = s.e * u.elevPerM;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo)) return null;
  // Keep flat routes looking flat rather than stretching a few metres of noise to full height.
  const minSpan = units === 'imperial' ? 100 : 30;
  if (hi - lo < minSpan) {
    const mid = (hi + lo) / 2;
    lo = mid - minSpan / 2;
    hi = mid + minSpan / 2;
  }

  const fs = 11 * scale;
  ctx.save();
  ctx.font = `${fs}px ${FONT}`;

  // A little headroom above and below the data; gridlines at round values inside that range.
  const yMin = lo - (hi - lo) * 0.06;
  const yMax = hi + (hi - lo) * 0.1;
  const yStep = niceStep(yMax - yMin, clamp(Math.floor(h / (34 * scale)), 2, 5));
  const yTicks = [];
  for (let v = Math.ceil(yMin / yStep) * yStep; v <= yMax; v += yStep) yTicks.push(Math.round(v / yStep) * yStep || 0); // || 0 turns -0 into 0
  const yFmt = numberFormat(0);
  const yLabels = yTicks.map((v) => `${yFmt.format(v)} ${u.elev}`);
  const labelW = Math.max(...yLabels.map((l) => ctx.measureText(l).width));

  const padL = Math.ceil(labelW + 10 * scale);
  const padR = 10 * scale;
  const padT = 8 * scale;
  const padB = fs + 10 * scale;
  const px = x + padL;
  const py = y + padT;
  const pw = Math.max(10, w - padL - padR);
  const ph = Math.max(10, h - padT - padB);
  const dToX = (d) => px + (d / total) * pw;
  const vToY = (v) => py + ph - ((v - yMin) / (yMax - yMin)) * ph;
  const hair = Math.max(1, scale);

  // Grid and elevation labels.
  ctx.lineWidth = hair;
  ctx.strokeStyle = colors.grid;
  ctx.fillStyle = colors.text;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  yTicks.forEach((v, i) => {
    const yy = Math.round(vToY(v)) + (hair === 1 ? 0.5 : 0);
    ctx.beginPath();
    ctx.moveTo(px, yy);
    ctx.lineTo(px + pw, yy);
    ctx.stroke();
    ctx.fillText(yLabels[i], px - 6 * scale, yy);
  });

  // Distance labels, spaced so they never touch.
  const totalU = total * u.distPerM;
  let xStep = niceStep(totalU, clamp(Math.floor(pw / (90 * scale)), 2, 10));
  const labelWidth = (step) => ctx.measureText(`${numberFormat(decimalsFor(step)).format(totalU)} ${u.dist}`).width;
  while ((xStep / totalU) * pw < labelWidth(xStep) + 16 * scale) xStep = nextNice(xStep);
  const xFmt = numberFormat(decimalsFor(xStep));
  ctx.textBaseline = 'top';
  for (let i = 0; i * xStep <= totalU + 1e-9; i++) {
    const xx = dToX((i * xStep) / u.distPerM);
    const label = `${xFmt.format(i * xStep)} ${u.dist}`;
    const half = ctx.measureText(label).width / 2;
    ctx.textAlign = xx + half > x + w ? 'right' : i === 0 ? 'left' : 'center';
    ctx.fillText(label, i === 0 ? px : xx, py + ph + 5 * scale);
  }

  // Area and line.
  const line = new Path2D();
  let firstX = null;
  let lastX = null;
  for (const s of samples) {
    if (s.e == null) continue;
    const X = dToX(s.d);
    const Y = vToY(s.e * u.elevPerM);
    if (firstX == null) {
      line.moveTo(X, Y);
      firstX = X;
    } else line.lineTo(X, Y);
    lastX = X;
  }
  const area = new Path2D(line);
  area.lineTo(lastX, py + ph);
  area.lineTo(firstX, py + ph);
  area.closePath();
  ctx.globalAlpha = dim ? 0.4 : 1;
  const grad = ctx.createLinearGradient(0, py, 0, py + ph);
  grad.addColorStop(0, colors.fillTop);
  grad.addColorStop(1, colors.fillBottom);
  ctx.fillStyle = grad;
  ctx.fill(area);
  ctx.strokeStyle = colors.line;
  ctx.lineWidth = 2 * scale;
  ctx.lineJoin = 'round';
  ctx.stroke(line);
  ctx.globalAlpha = 1;

  // Waypoint ticks along the baseline.
  ctx.fillStyle = colors.mark;
  const tickW = 2 * scale;
  const tickH = 6 * scale;
  for (const d of marks) ctx.fillRect(Math.round(dToX(d) - tickW / 2), py + ph - tickH, tickW, tickH);

  // Hover cursor.
  if (hoverD != null) {
    const X = dToX(clamp(hoverD, 0, total));
    ctx.strokeStyle = colors.hover;
    ctx.lineWidth = hair;
    ctx.setLineDash([3 * scale, 3 * scale]);
    ctx.beginPath();
    ctx.moveTo(Math.round(X) + 0.5, py);
    ctx.lineTo(Math.round(X) + 0.5, py + ph);
    ctx.stroke();
    ctx.setLineDash([]);
    const e = elevationAt(samples, hoverD);
    if (e != null) {
      ctx.beginPath();
      ctx.arc(X, vToY(e * u.elevPerM), 4.5 * scale, 0, Math.PI * 2);
      ctx.fillStyle = colors.line;
      ctx.fill();
      ctx.lineWidth = 2 * scale;
      ctx.strokeStyle = colors.bg;
      ctx.stroke();
    }
  }

  ctx.restore();
  return {
    px,
    pw,
    total,
    dToX,
    xToD: (X) => clamp((X - px) / pw, 0, 1) * total,
  };
}
