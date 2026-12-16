// Renders the route as a shareable picture: map tiles, the route, and a panel with the title,
// stats and elevation profile. Everything is drawn on a canvas in the browser.

import { DARK_TILES, LAYERS, OVERLAYS, darkable, tileUrl } from './layers.js';
import {
  arrowSpots,
  clamp,
  cumulative,
  distanceAt,
  distanceParts,
  distanceRuns,
  elevationAt,
  heightRuns,
  UNITS,
  numberFormat,
} from './geo.js';
import { durationParts } from './pace.js';
import { FONT, drawProfile, heightColor } from './profile.js';
import { BADGE_TEXT, drawLogo, drawQr, makeQr, roundedRect } from './qr.js';

export const EXPORT_SIZES = {
  landscape: { w: 1600, h: 1000, label: 'Landscape' },
  square: { w: 1200, h: 1200, label: 'Square' },
  portrait: { w: 1080, h: 1350, label: 'Portrait' },
  story: { w: 1080, h: 1920, label: 'Story' },
};

// Text size: Large and Larger enlarge the panel, watermark and QR code (`ui`) and the map with its
// route and markers (`map`: tiles from a zoom level further out, drawn larger), for images seen
// small on a phone.
export const TEXT_SIZES = {
  normal: { label: 'Normal', ui: 1, map: 1 },
  large: { label: 'Large', ui: 1.3, map: 1.25 },
  larger: { label: 'Larger', ui: 1.6, map: 1.5 },
};

// Route and marker colors, the same on light and dark tiles.
const C = {
  route: '#d6246e',
  start: '#1f9d55',
  end: '#1c2127',
  ink: '#1c2127',
};

// The panel, credits and watermark follow the tiles (the export's own choice, not the page's).
const THEMES = {
  light: {
    ink: '#1c2127',
    muted: '#6b7178',
    panel: '#ffffff',
    rule: '#e6e1d6',
    mapBg: '#e9e6df',
    soften: 'rgba(255, 255, 255, 0.35)',
    creditBg: 'rgba(255, 255, 255, 0.82)',
    creditInk: '#41464c',
    markBg: 'rgba(255, 255, 255, 0.72)',
    profile: {
      line: C.route,
      fillTop: 'rgba(214, 36, 110, 0.28)',
      fillBottom: 'rgba(214, 36, 110, 0.04)',
      grid: '#ece8df',
      text: '#7a8087',
      mark: '#9aa0a6',
      hover: '#1c2127',
      bg: '#ffffff',
    },
  },
  dark: {
    ink: '#f1f2f4',
    muted: '#9aa0a6',
    panel: '#131518',
    rule: '#2a2d33',
    mapBg: '#191b1f',
    soften: 'rgba(19, 21, 24, 0.35)',
    creditBg: 'rgba(19, 21, 24, 0.72)',
    creditInk: '#c9cdd2',
    markBg: 'rgba(19, 21, 24, 0.6)',
    profile: {
      line: '#e8558f',
      fillTop: 'rgba(232, 85, 143, 0.3)',
      fillBottom: 'rgba(232, 85, 143, 0.05)',
      grid: '#2a2d33',
      text: '#9aa0a6',
      mark: '#7a8087',
      hover: '#f1f2f4',
      bg: '#131518',
    },
  },
};

const mod = (a, n) => ((a % n) + n) % n;

// Web Mercator at zoom 0, in 256-pixel world units.
function project(lat, lng) {
  const s = Math.sin((clamp(lat, -85.0511, 85.0511) * Math.PI) / 180);
  return [((lng + 180) / 360) * 256, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256];
}

// How much map to show around the route, as a border on every side: at least `min` meters, or a
// share of the route's larger extent, whichever is more. "tight" is the closest: a 100 ft border.
export const FRAMINGS = {
  tight: { label: 'Tight', min: 30.48, share: 0 },
  close: { label: 'Close', min: 60, share: 0.06 },
  balanced: { label: 'Balanced', min: 150, share: 0.15 },
  wide: { label: 'Wide', min: 400, share: 0.4 },
};
const MAX_EXPORT_ZOOM = 19;

function fitView(points, W, H, framing, inset) {
  const pr = points.map((p) => project(p.lat, p.lng));
  const xs = pr.map((p) => p[0]);
  const ys = pr.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  // Meters per world unit (256 to the globe at zoom 0) at the route's middle latitude.
  const midLat = points.reduce((sum, p) => sum + p.lat, 0) / points.length;
  const metersPerUnit = (40075016.686 * Math.cos((midLat * Math.PI) / 180)) / 256;
  const span = Math.max(maxX - minX, maxY - minY) * metersPerUnit;
  const f = FRAMINGS[framing] || FRAMINGS.close;
  const border = Math.max(f.min, span * f.share) / metersPerUnit;
  // The border is in map distance; `inset` keeps markers clear of the image edge on top of it.
  const z = clamp(
    Math.log2(Math.min((W - 2 * inset) / (maxX - minX + 2 * border), (H - 2 * inset) / (maxY - minY + 2 * border))),
    1,
    MAX_EXPORT_ZOOM,
  );
  const k = 2 ** z;
  return { z, k, left: ((minX + maxX) / 2) * k - W / 2, top: ((minY + maxY) / 2) * k - H / 2 };
}

function toCanvas(view, p) {
  const [x, y] = project(p.lat, p.lng);
  return [x * view.k - view.left, y * view.k - view.top];
}

function loadImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    const timer = setTimeout(() => resolve(null), 20000);
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(null); // a missing tile leaves a gap rather than failing the export
    };
    img.src = url;
  });
}

// Tiles at the integer zoom nearest the view's fractional zoom, scaled by at most √2 to fit.
function loadTiles(def, view, W, H) {
  const tz = clamp(Math.round(view.z), 0, def.maxNativeZoom);
  const n = 2 ** tz;
  const size = (256 * view.k) / n; // view.k is 2^z, unless the tiles are drawn larger than their zoom
  const jobs = [];
  for (let ty = Math.floor(view.top / size); ty * size < view.top + H; ty++) {
    if (ty < 0 || ty >= n) continue;
    for (let tx = Math.floor(view.left / size); tx * size < view.left + W; tx++) {
      // Rounded edges so neighboring tiles meet without hairline seams.
      const x0 = Math.round(tx * size - view.left);
      const y0 = Math.round(ty * size - view.top);
      const x1 = Math.round((tx + 1) * size - view.left);
      const y1 = Math.round((ty + 1) * size - view.top);
      jobs.push(loadImage(tileUrl(def, tz, mod(tx, n), ty)).then((img) => ({ img, x0, y0, w: x1 - x0, h: y1 - y0 })));
    }
  }
  return Promise.all(jobs);
}

// A direction arrow: a notched arrowhead about 10 units long, centered on the origin, pointing
// along +x. Shared with the map, which draws it as SVG.
export const ARROW_PATH = 'M-4.5 -5 L5 0 L-4.5 5 L-2 0 Z';
export const ARROW_SPACING = 90; // screen pixels between arrows

function pathOf(view, line) {
  const path = new Path2D();
  line.forEach((p, i) => {
    const [x, y] = toCanvas(view, p);
    if (i) path.lineTo(x, y);
    else path.moveTo(x, y);
  });
  return path;
}

// `line` is the full route (including any path it follows); `points` are the waypoints. `runs`,
// if given, color the line (see heightRuns and distanceRuns); `arrowColor(d)`, if given, adds
// direction arrows, colored by their distance d along the route. `stops` are the waypoints'
// indexes in the line.
function drawRoute(ctx, line, points, stops, view, s, numbers, runs, arrowColor) {
  const px = points.map((p) => toCanvas(view, p));
  const lw = Math.max(4, Math.round(6 * s));
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (line.length > 1) {
    const path = pathOf(view, line);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.lineWidth = lw + 6 * s;
    ctx.stroke(path);
    ctx.strokeStyle = C.route;
    ctx.lineWidth = lw;
    ctx.stroke(path);
    for (const { t, points: run } of runs || []) {
      ctx.strokeStyle = heightColor(t);
      ctx.stroke(pathOf(view, run));
    }
  }

  if (arrowColor && line.length > 1) {
    const cum = cumulative(line);
    const shape = new Path2D(ARROW_PATH);
    const k = 1.75 * s;
    for (const a of arrowSpots(line.map((p) => toCanvas(view, p)), stops, ARROW_SPACING * 1.3 * s, 24 * s)) {
      ctx.save();
      ctx.translate(a.x, a.y);
      ctx.rotate(a.angle);
      ctx.scale(k, k);
      ctx.lineJoin = 'round';
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke(shape);
      ctx.fillStyle = arrowColor(distanceAt(cum, a.at));
      ctx.fill(shape);
      ctx.restore();
    }
  }

  const n = px.length;
  const marker = (i) => {
    const kind = i === 0 ? 'start' : i === n - 1 ? 'end' : 'mid';
    const [x, y] = px[i];
    const big = numbers || kind !== 'mid';
    const r = (big ? (numbers ? 14 : 10) : 6) * s;
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.3)';
    ctx.shadowBlur = 4 * s;
    ctx.shadowOffsetY = 1 * s;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = kind === 'start' ? C.start : kind === 'end' ? C.end : '#ffffff';
    ctx.fill();
    ctx.restore();
    ctx.lineWidth = 3 * s;
    ctx.strokeStyle = kind === 'mid' ? C.route : '#ffffff';
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
    if (numbers) {
      const label = String(i + 1);
      ctx.fillStyle = kind === 'mid' ? C.ink : '#ffffff';
      ctx.font = `700 ${(label.length > 2 ? 10.5 : 13) * s}px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x, y + 0.5 * s);
    }
  };
  for (let i = 1; i < n - 1; i++) marker(i);
  if (n > 1) marker(n - 1);
  if (n) marker(0); // start on top, so a loop shows where it begins
}

// Where the QR card covers none of the route, or the least of it (a waypoint counts for much more
// than a stretch of line): top right, bottom left, or bottom right above the credits, in that order
// of preference (the watermark has the top left). `reach` allows for the markers' size.
function cardCorner({ side, margin: m }, line, points, view, W, H, s) {
  const reach = 16 * s;
  const samples = [];
  let prev = null;
  for (const p of line) {
    const cur = toCanvas(view, p);
    if (prev) {
      const n = Math.ceil(Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) / 8);
      for (let k = 1; k <= n; k++) samples.push([prev[0] + ((cur[0] - prev[0]) * k) / n, prev[1] + ((cur[1] - prev[1]) * k) / n]);
    } else samples.push(cur);
    prev = cur;
  }
  const marks = points.map((p) => toCanvas(view, p));
  const corners = [[W - m - side, m], [m, H - m - side], [W - m - side, H - m - side - Math.round(26 * s)]];
  let best = null;
  for (const [x, y] of corners) {
    const inside = ([sx, sy]) => sx > x - reach && sx < x + side + reach && sy > y - reach && sy < y + side + reach;
    const hits = samples.filter(inside).length + 1000 * marks.filter(inside).length;
    if (!best || hits < best.hits) best = { x, y, hits };
    if (!hits) break;
  }
  return { x: best.x, y: best.y };
}

function fitText(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1);
  return t + '…';
}

// Dark tiles: the page's CSS filter where the canvas supports filters, or the same arithmetic on
// the pixels (invert, turn the hue back round, then soften) where it doesn't.
function darkenPixels(ctx, W, H) {
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = 255 - d[i];
    const g = 255 - d[i + 1];
    const b = 255 - d[i + 2];
    const rot = [-0.574 * r + 1.43 * g + 0.144 * b, 0.426 * r + 0.43 * g + 0.144 * b, 0.426 * r + 1.43 * g - 0.856 * b];
    for (let k = 0; k < 3; k++) d[i + k] = ((rot[k] * 0.95) / 255 - 0.5) * 0.9 * 255 + 127.5;
  }
  ctx.putImageData(img, 0, 0);
}

// The logo and "MapTracer.app" on a translucent tab in the top left corner of the map.
function drawWatermark(ctx, s, theme) {
  const m = Math.round(18 * s);
  const padX = 10 * s;
  const padY = 8 * s;
  const logo = 26 * s;
  const gap = 8 * s;
  ctx.font = `600 ${17 * s}px ${FONT}`;
  const tw = ctx.measureText(BADGE_TEXT).width;
  const w = padX + logo + gap + tw + padX;
  const h = padY + logo + padY;
  roundedRect(ctx, m, m, w, h, 10 * s);
  ctx.fillStyle = theme.markBg;
  ctx.fill();
  drawLogo(ctx, m + padX, m + padY, logo);
  ctx.fillStyle = theme.ink;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(BADGE_TEXT, m + padX + logo + gap, m + h / 2 + 0.5 * s);
}

function drawCredits(ctx, credits, W, mapH, s, theme) {
  let size = 12 * s;
  ctx.font = `${size}px ${FONT}`;
  while (ctx.measureText(credits).width > W - 24 * s && size > 8) ctx.font = `${(size -= 0.5)}px ${FONT}`;
  const tw = ctx.measureText(credits).width;
  const padX = 7 * s;
  const boxH = size + 8 * s;
  ctx.fillStyle = theme.creditBg;
  ctx.fillRect(W - tw - 2 * padX, mapH - boxH, tw + 2 * padX, boxH);
  ctx.fillStyle = theme.creditInk;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText(credits, W - padX, mapH - boxH / 2);
}

// Title, subtitle, then the stats in `box.cols` columns (one row, or two rows of two).
function drawStats(ctx, box, s, info, theme) {
  const { title, count, activity, stats } = info;
  let y = box.y;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.fillStyle = theme.ink;
  let ts = 36 * s; // a long title shrinks a little before it's cut short
  ctx.font = `700 ${ts}px ${FONT}`;
  while (ctx.measureText(title).width > box.w && ts > 27 * s) ctx.font = `700 ${(ts -= 1)}px ${FONT}`;
  ctx.fillText(fitText(ctx, title, box.w), box.x, y);
  y += 46 * s;
  ctx.fillStyle = theme.muted;
  ctx.font = `${15 * s}px ${FONT}`;
  ctx.fillText(`${count} waypoint${count === 1 ? '' : 's'} · ${activity}`, box.x, y);
  y += 38 * s;

  const colW = box.w / box.cols;
  const top = y;
  stats.forEach(({ label, value, unit }, i) => {
    const x = box.x + (i % box.cols) * colW;
    y = top + Math.floor(i / box.cols) * STATS_ROW * s;
    ctx.fillStyle = theme.muted;
    let ls = 12.5 * s;
    ctx.font = `600 ${ls}px ${FONT}`;
    while (ctx.measureText(label.toUpperCase()).width > colW - 10 * s && ls > 8 * s) ctx.font = `600 ${(ls -= 0.5)}px ${FONT}`;
    ctx.fillText(label.toUpperCase(), x, y);
    let vs = 30 * s;
    const us = 16 * s;
    const measure = () => {
      ctx.font = `700 ${vs}px ${FONT}`;
      const vw = ctx.measureText(value).width;
      ctx.font = `600 ${us}px ${FONT}`;
      return vw + 4 * s + ctx.measureText(unit).width;
    };
    while (measure() > colW - 12 * s && vs > 14 * s) vs -= 1;
    ctx.fillStyle = theme.ink;
    ctx.font = `700 ${vs}px ${FONT}`;
    ctx.textBaseline = 'alphabetic';
    const base = y + 20 * s + vs;
    ctx.fillText(value, x, base);
    const vw = ctx.measureText(value).width;
    ctx.fillStyle = theme.muted;
    ctx.font = `600 ${us}px ${FONT}`;
    ctx.fillText(unit, x + vw + 4 * s, base);
    ctx.textBaseline = 'top';
  });
}

const STATS_HEAD = 84; // height of the title and subtitle, at s = 1
const STATS_ROW = 66; // and of each row of stats

/**
 * Draws the export into `canvas`. `line` is the full route and `points` its waypoints;
 * `distance` (m) and `seconds` (moving time) are precomputed; `elevation` is the profile, or null;
 * `stops` are the waypoints' indexes in `line`; `credits` lists any routing services used; `link` is
 * the route's address, for the QR code.
 * options: { size, framing, tiles ('light' or 'dark'), text (a TEXT_SIZES key), stats, profile,
 * numbers, soften, color ('', 'elevation' or 'distance'), arrows, qr }
 */
export async function renderRouteImage(canvas, opts) {
  const { line, points, stops, distance, seconds, activity, title, units, layer, overlays, elevation, credits = [], link, options } = opts;
  const { w: W, h: H } = EXPORT_SIZES[options.size] || EXPORT_SIZES.landscape;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  // `s` sizes the panel, watermark, credits and QR code; `sm` the route and markers (see TEXT_SIZES).
  const { ui, map: mapScale } = TEXT_SIZES[options.text] || TEXT_SIZES.normal;
  const base = Math.min(W, H) / 1000;
  const s = base * ui;
  const sm = base * mapScale;
  const pad = Math.round(40 * base * Math.sqrt(ui)); // margins grow more slowly than the text
  const dark = options.tiles === 'dark';
  const theme = THEMES[dark ? 'dark' : 'light'];

  const stats = [
    { label: 'Distance', ...distanceParts(distance, units) },
    { label: 'Moving time', ...durationParts(seconds) },
  ];
  if (elevation?.max != null) {
    const u = UNITS[units];
    const elev = (m) => ({ value: numberFormat(0).format(m * u.elevPerM), unit: u.elev });
    stats.push({ label: 'Ascent', ...elev(elevation.up) }, { label: 'Descent', ...elev(elevation.down) });
  }
  const statsH = (rows) => (STATS_HEAD + STATS_ROW * rows) * s;
  const qr = options.qr && link ? makeQr(link) : null;

  const hasProfile = options.profile && elevation?.samples?.some((x) => x.e != null);
  const wide = W / H > 1.3;
  let bandH = 0;
  let statsBox = null;
  let profileBox = null;
  if (options.stats && hasProfile && wide) {
    // Title and stats on the left: one row of four, or two rows of two when a row would leave the
    // profile (beside them, with the QR code as wide as the panel is tall) under 30% of the width.
    const colW = 152 * s;
    const room = (cols) => {
      const qrW = qr ? statsH(Math.ceil(stats.length / cols)) + pad : 0;
      return W - 3 * pad - cols * colW - qrW;
    };
    const cols = Math.min(stats.length, room(4) >= 0.3 * W ? 4 : 2);
    const rows = Math.ceil(stats.length / cols);
    bandH = Math.round(statsH(rows) + 2 * pad);
    statsBox = { x: pad, w: Math.round(cols * colW), cols, rows };
    profileBox = { x: statsBox.x + statsBox.w + pad, w: W - statsBox.w - 3 * pad, h: bandH - 2 * pad + 8 * s };
  } else if (options.stats && hasProfile) {
    const profH = Math.round(H * 0.15 * (1 + (ui - 1) / 2));
    bandH = Math.round(statsH(1) + profH + 2.6 * pad);
    statsBox = { x: pad, w: W - 2 * pad, cols: stats.length, rows: 1 };
    profileBox = { x: pad, w: W - 2 * pad, h: profH, below: true };
  } else if (options.stats) {
    bandH = Math.round(statsH(1) + 2 * pad);
    statsBox = { x: pad, w: W - 2 * pad, cols: stats.length, rows: 1 };
  } else if (hasProfile) {
    bandH = Math.round(H * (wide ? 0.2 : 0.17) + 2 * pad);
    profileBox = { x: pad, w: W - 2 * pad, h: bandH - 2 * pad };
  }

  // The QR code goes at the right of the panel, as tall as it (in a tall image, beside the profile
  // and as tall as that, so the title and stats keep the full width), or on the map when there's
  // no panel. Whole pixels per module keep it sharp (and readable by more scanners); 3 or more reads
  // well off a screen, so a dense code makes the panel taller. Except on the white panel, it sits on
  // a white card with its own quiet zone (3 modules: the card's edge adds the rest).
  let qrBox = null;
  if (qr) {
    const card = dark || !bandH;
    const quiet = card ? 3 : 0;
    const cells = qr.size + 2 * quiet;
    const least = Math.max(2, Math.round(3.4 * base));
    const besideProfile = profileBox?.below;
    const module = !bandH
      ? Math.max(2, Math.round(clamp((210 * s) / qr.size, 3.4 * s, (0.3 * Math.min(W, H)) / qr.size)))
      : Math.max(least, Math.floor((besideProfile ? profileBox.h : bandH - 1.2 * pad) / cells));
    const side = module * cells;
    if (besideProfile) {
      bandH += Math.max(0, side - profileBox.h);
      profileBox.w -= side + pad;
      qrBox = { x: W - pad - side, y: H - bandH + pad + statsH(1) + 0.6 * pad, side, quiet, card };
    } else if (bandH) {
      bandH = Math.max(bandH, Math.round(side + 1.2 * pad));
      const room = side + pad;
      if (profileBox && !profileBox.below && statsBox) profileBox.h = bandH - 2 * pad + 8 * s;
      else if (profileBox && !statsBox) profileBox.h = bandH - 2 * pad;
      if (profileBox) profileBox.w -= room;
      else statsBox.w -= room;
      qrBox = { x: W - pad - side, y: H - bandH + Math.round((bandH - side) / 2), side, quiet, card };
    } else {
      // In a corner of the map chosen once the route's place on it is known.
      qrBox = { side, margin: Math.round(20 * s), quiet, card, onMap: true };
    }
  }
  const drawQrBox = () => {
    if (qrBox.card) {
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.25)';
      ctx.shadowBlur = 10 * s;
      ctx.shadowOffsetY = 2 * s;
      roundedRect(ctx, qrBox.x, qrBox.y, qrBox.side, qrBox.side, 10 * s);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.restore();
    }
    drawQr(ctx, qr, qrBox.x, qrBox.y, qrBox.side, { quiet: qrBox.quiet, light: null });
  };
  const mapH = H - bandH;

  // Map: the base layer (darkened for dark tiles, unless it's imagery), then any trail overlays.
  ctx.fillStyle = theme.mapBg;
  ctx.fillRect(0, 0, W, mapH);
  const view = fitView(line, W, mapH, options.framing, Math.round(22 * sm));
  if (qrBox?.onMap) Object.assign(qrBox, cardCorner(qrBox, line, points, view, W, mapH, s));
  const defs = [LAYERS[layer], ...overlays.map((k) => OVERLAYS[k])].filter(Boolean);
  const tileView = { ...view, z: view.z - Math.log2(mapScale) };
  const tileSets = await Promise.all(defs.map((def) => loadTiles(def, tileView, W, mapH)));
  const darken = dark && darkable(layer);
  const canFilter = typeof ctx.filter === 'string';
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, mapH);
  ctx.clip();
  ctx.imageSmoothingQuality = 'high';
  tileSets.forEach((tiles, i) => {
    if (i === 0 && darken && canFilter) ctx.filter = DARK_TILES;
    for (const t of tiles) if (t.img) ctx.drawImage(t.img, t.x0, t.y0, t.w, t.h);
    ctx.filter = 'none';
    if (i === 0 && darken && !canFilter) darkenPixels(ctx, W, mapH);
  });
  if (options.soften) {
    ctx.fillStyle = theme.soften;
    ctx.fillRect(0, 0, W, mapH);
  }
  const byElevation = options.color === 'elevation' && elevation?.samples?.length > 1 && elevation.max != null;
  const total = cumulative(line).at(-1) || 0;
  const runs = byElevation
    ? heightRuns(elevation.points, elevation.cum, elevation.samples)
    : options.color === 'distance'
      ? distanceRuns(line, cumulative(line))
      : null;
  const arrowColor = !options.arrows
    ? null
    : byElevation
      ? (d) => {
          const e = elevationAt(elevation.samples, d);
          const span = elevation.max - elevation.min;
          return e == null ? C.route : heightColor(span > 0 ? (e - elevation.min) / span : 0.5);
        }
      : options.color === 'distance'
        ? (d) => heightColor(total > 0 ? d / total : 0)
        : () => C.route;
  drawRoute(ctx, line, points, stops, view, sm, options.numbers, runs, arrowColor);
  drawWatermark(ctx, s, theme);
  ctx.restore();
  const showsElevation = hasProfile || byElevation || (options.stats && elevation?.max != null);
  const elevationCredit = showsElevation ? ['Elevation: Terrain Tiles (Mapzen)'] : [];
  drawCredits(ctx, [...new Set([...defs.map((d) => d.credit), ...credits, ...elevationCredit])].join(' · '), W, mapH, s, theme);
  if (qrBox?.onMap) drawQrBox();

  if (!bandH) return canvas;

  // Panel.
  ctx.fillStyle = theme.panel;
  ctx.fillRect(0, mapH, W, bandH);
  ctx.fillStyle = theme.rule;
  ctx.fillRect(0, mapH, W, Math.max(1, s));

  if (statsBox) {
    drawStats(ctx, { ...statsBox, y: mapH + pad }, s, { title: title || 'Untitled route', count: points.length, activity, stats }, theme);
  }
  if (profileBox) {
    const y = profileBox.below ? mapH + pad + statsH(1) + 0.6 * pad : mapH + pad - 4 * s;
    drawProfile(ctx, {
      x: profileBox.x,
      y,
      w: profileBox.w,
      h: profileBox.h,
      samples: elevation.samples,
      marks: elevation.marks,
      units,
      colors: theme.profile,
      scale: 1.3 * s,
      colorBy: options.color || null,
    });
  }
  if (qrBox && !qrBox.onMap) drawQrBox();
  return canvas;
}
