// Route <-> URL fragment.
//
// Everything lives after the '#', which browsers never send to the server, so a link carries the
// whole route without anything being stored anywhere. The route is bit-packed into one code,
// written six bits to a character in the URL-safe base64 alphabet (A-Z a-z 0-9 - _):
//
//   version           3 bits (currently 1)
//   waypoint count    Exp-Golomb code, order 0
//   flags             4 bits: settings differ from the defaults · has a title · has names ·
//                     some segment follows paths
//   settings          only with that flag, as indexes into the lists below: units 1 · mode 2 ·
//                     router 1 · layer 3 · overlays 2 (one bit each); in run mode, 1 more bit and,
//                     if the running speed isn't the default, the speed in 9 bits (tenths of km/h)
//   first waypoint    latitude 25 bits, longitude 26 bits: zigzag integers of 1e-5° (about 1 m)
//   later waypoints   an Exp-Golomb order per axis (4 bits each), chosen to suit this route,
//                     then each waypoint's change from the previous one in that code
//   segments          only with that flag: one bit per segment, set if it follows OSM ways
//   title             text (below)
//   names             only with that flag: per waypoint, a has-a-name bit and then the name
//   checksum          CRC-6 of everything above, so a cut-off or mangled link is refused
//
// Text is a 2-bit kind and an Exp-Golomb length, then 6 bits a character when it only uses
// letters, digits, space and '-'; 7 bits for other printable ASCII; otherwise UTF-8 bytes.
//
// Exp-Golomb codes write small numbers in few bits and still allow any size. Zigzag folds signed
// numbers into unsigned ones that stay small near zero (0, -1, 1, -2 → 0, 1, 2, 3).
//
// The index lists may only ever be appended to: reordering them would change what existing links
// mean, and a missing setting always reads back as the default, whatever the viewer prefers.
// Links in the older readable format (r=…&n=…&t=…) still open; see parseLegacy.

import { DEFAULT_LAYER } from './layers.js';
import { DEFAULT_MODE, DEFAULT_RUN_KMH } from './pace.js';
import { DEFAULT_ENGINE } from './routing.js';

export const LINK_DEFAULTS = {
  units: 'metric',
  mode: DEFAULT_MODE, // walk
  runKmh: DEFAULT_RUN_KMH, // 10
  engine: DEFAULT_ENGINE, // osrm
  layer: DEFAULT_LAYER, // osm
};

const VERSION = 1;
const MODE_KEYS = ['walk', 'run', 'bike', 'car']; // index 0 must be the default
const ENGINE_KEYS = ['osrm', 'local'];
const LAYER_KEYS = ['osm', 'topo', 'cyclosm', 'hot', 'sat'];
const OVERLAY_KEYS = ['hiking', 'cycling'];
const TEXT6 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -';
const LAT_BITS = 25; // |lat| <= 9,000,000 at 1e-5°, zigzagged
const LNG_BITS = 26; // |lng| <= 18,000,000

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));
const SCALE = 1e5;

function encodeInt(v) {
  let n = v < 0 ? -v * 2 - 1 : v * 2; // zigzag: small magnitudes, either sign, stay short
  let out = '';
  while (n >= 32) {
    out += ALPHABET[32 | n % 32];
    n = Math.floor(n / 32);
  }
  return out + ALPHABET[n];
}

export function encodePoints(points) {
  let out = '';
  let lat = 0;
  let lng = 0;
  for (const p of points) {
    const la = Math.round(p.lat * SCALE);
    const ln = Math.round(p.lng * SCALE);
    out += encodeInt(la - lat) + encodeInt(ln - lng);
    lat = la;
    lng = ln;
  }
  return out;
}

export function decodePoints(str) {
  let i = 0;
  const readInt = () => {
    let n = 0;
    let factor = 1;
    let c;
    do {
      if (i >= str.length) throw new Error('Route data is cut short');
      c = INDEX.get(str[i++]);
      if (c === undefined) throw new Error('Route data has an invalid character');
      n += (c % 32) * factor;
      factor *= 32;
    } while (c >= 32);
    return n % 2 ? -(n + 1) / 2 : n / 2;
  };
  const points = [];
  let lat = 0;
  let lng = 0;
  while (i < str.length) {
    lat += readInt();
    lng += readInt();
    const p = { lat: lat / SCALE, lng: lng / SCALE };
    if (Math.abs(p.lat) > 90 || !Number.isFinite(p.lng)) throw new Error('Route data is out of range');
    points.push(p);
  }
  return points;
}

function unpackBits(str, count) {
  const bits = [];
  for (const c of str) {
    const v = INDEX.get(c) ?? 0;
    for (let j = 5; j >= 0; j--) bits.push(Boolean((v >> j) & 1));
  }
  return Array.from({ length: Math.max(0, count) }, (_, i) => bits[i] || false);
}


/* ---------- the packed format ---------- */

const zigzag = (v) => (v < 0 ? -v * 2 - 1 : v * 2);
const unzigzag = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);

function bitLength(x) {
  let n = 0;
  while (x >= 2 ** n) n++;
  return n;
}

// Arithmetic rather than bitwise operators, so values past 31 bits stay exact.
class BitWriter {
  constructor() {
    this.out = [];
  }
  bits(value, count) {
    for (let i = count - 1; i >= 0; i--) this.out.push(Math.floor(value / 2 ** i) % 2);
  }
  expGolomb(value, k) {
    const x = value + 2 ** k;
    const n = bitLength(x);
    this.bits(0, n - 1 - k);
    this.bits(x, n);
  }
}

class BitReader {
  constructor(bits) {
    this.data = bits;
    this.pos = 0;
  }
  bits(count) {
    if (this.pos + count > this.data.length) throw new Error('Route data is cut short');
    let v = 0;
    for (let i = 0; i < count; i++) v = v * 2 + this.data[this.pos++];
    return v;
  }
  expGolomb(k) {
    let zeros = 0;
    while (this.bits(1) === 0) if (++zeros > 40) throw new Error('Route data is damaged');
    return 2 ** (zeros + k) + this.bits(zeros + k) - 2 ** k;
  }
}

// The Exp-Golomb order that writes these values in the fewest bits.
function bestOrder(values) {
  let best = 0;
  let bestBits = Infinity;
  for (let k = 0; k < 16; k++) {
    let total = 0;
    for (const v of values) total += 2 * bitLength(v + 2 ** k) - 1 - k;
    if (total < bestBits) [best, bestBits] = [k, total];
  }
  return best;
}

// CRC-6 (x^6 + x + 1) over a list of bits.
function crc6(bits) {
  let crc = 0;
  for (const bit of bits) {
    const top = (crc >> 5) & 1;
    crc = (crc << 1) & 63;
    if (top ^ bit) crc ^= 0x03;
  }
  return crc;
}

function writeText(w, text) {
  if ([...text].every((c) => TEXT6.includes(c))) {
    w.bits(0, 2);
    w.expGolomb(text.length, 2);
    for (const c of text) w.bits(TEXT6.indexOf(c), 6);
  } else if (/^[\x20-\x7e]*$/.test(text)) {
    w.bits(1, 2);
    w.expGolomb(text.length, 2);
    for (const c of text) w.bits(c.charCodeAt(0) - 32, 7);
  } else {
    const bytes = new TextEncoder().encode(text);
    w.bits(2, 2);
    w.expGolomb(bytes.length, 2);
    for (const b of bytes) w.bits(b, 8);
  }
}

function readText(r) {
  const kind = r.bits(2);
  const length = r.expGolomb(2);
  if (length > 2000) throw new Error('Route data is damaged');
  if (kind === 0) return Array.from({ length }, () => TEXT6[r.bits(6)]).join('');
  if (kind === 1) return Array.from({ length }, () => String.fromCharCode(r.bits(7) + 32)).join('');
  if (kind === 2) return new TextDecoder().decode(Uint8Array.from({ length }, () => r.bits(8)));
  throw new Error('Route data is damaged');
}

// Longitude of the first waypoint into [-180°, 180°). The others are stored as changes from it,
// so the whole route moves by a multiple of 360°, which is the same place on the map.
const wrapLng = (v) => ((((v + 18e6) % 36e6) + 36e6) % 36e6) - 18e6;

/** The fragment (without '#') for a route, or '' when there is nothing to share. */
export function buildHash({ points, title, units, mode, runKmh, engine, layer, overlays }) {
  if (!points.length && !title) return '';
  const index = (list, key) => Math.max(0, list.indexOf(key));
  const settings = [
    units === 'imperial' ? 1 : 0,
    index(MODE_KEYS, mode),
    index(ENGINE_KEYS, engine),
    index(LAYER_KEYS, layer),
    OVERLAY_KEYS.reduce((mask, key, i) => mask + (overlays?.includes(key) ? 2 ** i : 0), 0),
  ];
  const speed = Math.min(511, Math.max(0, Math.round((runKmh || LINK_DEFAULTS.runKmh) * 10)));
  const follow = points.slice(1).map((p) => Boolean(p.follow));
  const named = points.some((p) => p.name);

  const w = new BitWriter();
  w.bits(VERSION, 3);
  w.expGolomb(points.length, 0);
  const custom = settings.some(Boolean);
  for (const flag of [custom, Boolean(title), named, follow.some(Boolean)]) w.bits(flag ? 1 : 0, 1);
  if (custom) {
    [1, 2, 1, 3, 2].forEach((width, i) => w.bits(settings[i], width));
    if (MODE_KEYS[settings[1]] === 'run') {
      const customSpeed = speed !== LINK_DEFAULTS.runKmh * 10;
      w.bits(customSpeed ? 1 : 0, 1);
      if (customSpeed) w.bits(speed, 9);
    }
  }
  if (points.length) {
    const lat = points.map((p) => Math.round(p.lat * SCALE));
    const lng = points.map((p) => Math.round(p.lng * SCALE));
    w.bits(zigzag(lat[0]), LAT_BITS);
    w.bits(zigzag(wrapLng(lng[0])), LNG_BITS);
    if (points.length > 1) {
      const dLat = lat.slice(1).map((v, i) => zigzag(v - lat[i]));
      const dLng = lng.slice(1).map((v, i) => zigzag(v - lng[i]));
      const kLat = bestOrder(dLat);
      const kLng = bestOrder(dLng);
      w.bits(kLat, 4);
      w.bits(kLng, 4);
      dLat.forEach((d, i) => {
        w.expGolomb(d, kLat);
        w.expGolomb(dLng[i], kLng);
      });
    }
  }
  if (follow.some(Boolean)) for (const f of follow) w.bits(f ? 1 : 0, 1);
  if (title) writeText(w, title);
  if (named) {
    for (const p of points) {
      w.bits(p.name ? 1 : 0, 1);
      if (p.name) writeText(w, p.name);
    }
  }
  w.bits(crc6(w.out), 6);

  let out = '';
  for (let i = 0; i < w.out.length; i += 6) {
    let v = 0;
    for (let j = 0; j < 6; j++) v = v * 2 + (w.out[i + j] || 0); // zero-padded at the end
    out += ALPHABET[v];
  }
  return out;
}

function parsePacked(code) {
  const bits = [];
  for (const c of code) {
    const v = INDEX.get(c);
    for (let j = 5; j >= 0; j--) bits.push((v >> j) & 1);
  }
  const r = new BitReader(bits);
  const version = r.bits(3);
  if (version !== VERSION) throw new Error(`Route data has an unknown format (${version})`);
  const n = r.expGolomb(0);
  if (n > 5000) throw new Error('Route data is damaged');
  const [custom, hasTitle, named, anyFollow] = [r.bits(1), r.bits(1), r.bits(1), r.bits(1)];

  const out = { ...LINK_DEFAULTS, overlays: [] };
  if (custom) {
    out.units = r.bits(1) ? 'imperial' : 'metric';
    out.mode = MODE_KEYS[r.bits(2)];
    out.engine = ENGINE_KEYS[r.bits(1)];
    out.layer = LAYER_KEYS[r.bits(3)] || LINK_DEFAULTS.layer;
    const mask = r.bits(2);
    out.overlays = OVERLAY_KEYS.filter((_, i) => Math.floor(mask / 2 ** i) % 2);
    if (out.mode === 'run' && r.bits(1)) out.runKmh = Math.max(1, r.bits(9)) / 10;
  }

  const points = [];
  if (n) {
    let lat = unzigzag(r.bits(LAT_BITS));
    let lng = unzigzag(r.bits(LNG_BITS));
    points.push({ lat: lat / SCALE, lng: lng / SCALE });
    if (n > 1) {
      const kLat = r.bits(4);
      const kLng = r.bits(4);
      for (let i = 1; i < n; i++) {
        lat += unzigzag(r.expGolomb(kLat));
        lng += unzigzag(r.expGolomb(kLng));
        points.push({ lat: lat / SCALE, lng: lng / SCALE });
      }
    }
  }
  if (points.some((p) => Math.abs(p.lat) > 90)) throw new Error('Route data is out of range');
  const follow = Array.from({ length: Math.max(0, n - 1) }, () => (anyFollow ? r.bits(1) === 1 : false));
  const title = hasTitle ? readText(r) : '';
  const names = named ? points.map(() => (r.bits(1) ? readText(r) : '')) : [];

  const checked = r.pos;
  if (r.bits(6) !== crc6(bits.slice(0, checked))) throw new Error('Route data is damaged');
  if (bits.length - r.pos >= 6 || bits.slice(r.pos).some(Boolean)) throw new Error('Route data is damaged');
  return { ...out, points, names, follow, title };
}

/**
 * Parses a fragment. Returns null when it holds no MapTracer route, otherwise
 * { points, names, follow, engine, title, units, mode, runKmh, layer, overlays }, where follow[i] is
 * whether the segment into point i + 1 follows OSM ways, and missing settings are their defaults.
 * Throws on a damaged route.
 */
/** The route in `hash` with its title replaced (for a saved copy under another name). */
export function retitleHash(hash, title) {
  const r = parseHash(hash);
  if (!r) return hash;
  const points = r.points.map((p, i) => ({ ...p, name: r.names[i] || '', follow: i > 0 && r.follow[i - 1] }));
  return buildHash({ ...r, points, title });
}

export function parseHash(hash) {
  const body = hash.replace(/^#/, '');
  if (!body) return null;
  if (body.includes('=')) return parseLegacy(body);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return null;
  try {
    return parsePacked(body);
  } catch (err) {
    if (body.length < 12) return null; // more likely an ordinary page anchor than a route
    throw err;
  }
}

/* ---------- the older readable format ---------- */

const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// The readable format links used before the packed one, as key=value pairs:
//   r  waypoints (encodePoints above) · n  names, percent-encoded, comma-separated · t  title
//   f  segments following paths, six bits a character · e  router · u  km | mi
//   m  mode · s  running speed, km/h · l  layer · o  overlays, comma-separated
// Missing settings read as the defaults.
function parseLegacy(body) {
  const raw = {};
  for (const part of body.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    raw[eq < 0 ? part : part.slice(0, eq)] = eq < 0 ? '' : part.slice(eq + 1);
  }
  if (raw.r == null && raw.t == null) return null;
  const points = raw.r ? decodePoints(raw.r) : [];
  return {
    points,
    names: raw.n ? raw.n.split(',').map(decode) : [],
    follow: unpackBits(raw.f || '', points.length - 1),
    engine: raw.e || LINK_DEFAULTS.engine,
    title: raw.t ? decode(raw.t) : '',
    units: raw.u === 'mi' ? 'imperial' : LINK_DEFAULTS.units,
    mode: raw.m || LINK_DEFAULTS.mode,
    runKmh: Number(raw.s) > 0 ? Number(raw.s) : LINK_DEFAULTS.runKmh,
    layer: raw.l || LINK_DEFAULTS.layer,
    overlays: raw.o ? raw.o.split(',').filter(Boolean) : [],
  };
}
