// Route <-> URL fragment.
//
// Everything lives after the '#', which browsers never send to the server, so a link
// carries the whole route without anything being stored anywhere.
//
//   r  waypoints: Google's encoded-polyline algorithm at 1e-5° (about 1 m), written
//      with the URL-safe base64 alphabet instead of ASCII 63-126 so that no character
//      needs percent-escaping when the link is copied or pasted
//   n  waypoint names, each percent-encoded, comma-separated, trailing blanks dropped
//   t  route title, percent-encoded
//   u  units: km | mi
//   l  base layer key
//   o  overlay keys, comma-separated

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

const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The fragment (without '#') for a route, or '' when there is nothing to share. */
export function buildHash({ points, title, units, layer, overlays }) {
  if (!points.length && !title) return '';
  const parts = [];
  if (points.length) parts.push('r=' + encodePoints(points));
  let last = points.length - 1;
  while (last >= 0 && !points[last].name) last--;
  if (last >= 0) {
    parts.push('n=' + points.slice(0, last + 1).map((p) => encodeURIComponent(p.name || '')).join(','));
  }
  if (title) parts.push('t=' + encodeURIComponent(title));
  parts.push('u=' + (units === 'imperial' ? 'mi' : 'km'));
  if (layer) parts.push('l=' + layer);
  if (overlays?.length) parts.push('o=' + overlays.join(','));
  return parts.join('&');
}

/**
 * Parses a fragment. Returns null when it holds no MapTracer route, otherwise
 * { points, names, title, units, layer, overlays }. Throws on a damaged route.
 */
export function parseHash(hash) {
  const raw = {};
  for (const part of hash.replace(/^#/, '').split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    raw[eq < 0 ? part : part.slice(0, eq)] = eq < 0 ? '' : part.slice(eq + 1);
  }
  if (raw.r == null && raw.t == null) return null;
  return {
    points: raw.r ? decodePoints(raw.r) : [],
    names: raw.n ? raw.n.split(',').map(decode) : [],
    title: raw.t ? decode(raw.t) : '',
    units: raw.u === 'mi' ? 'imperial' : raw.u === 'km' ? 'metric' : null,
    layer: raw.l || null,
    overlays: raw.o ? raw.o.split(',').filter(Boolean) : [],
  };
}
