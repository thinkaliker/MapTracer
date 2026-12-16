// Names to suggest for an untitled route when it's saved, made only from what the page already
// has: the city or street names along its routed paths, and the place last searched for. No
// lookups of their own.

export const ACTIVITY_NOUNS = { walk: 'Walk', run: 'Run', bike: 'Ride', car: 'Drive' };

// The share of the route a street or trail must cover to name it on its own.
const STREET_SHARE = 0.5;

const longest = (byName) => Object.entries(byName || {}).sort((a, b) => b[1] - a[1])[0] || null;

/** Whether most of the waypoints lie in the bounding box [south, north, west, east], padded 10%. */
export function mostlyInside(points, [s, n, w, e]) {
  if (!points.length) return false;
  const padLat = (n - s) * 0.1;
  const padLng = (e - w) * 0.1;
  const inside = points.filter((p) => p.lat >= s - padLat && p.lat <= n + padLat && p.lng >= w - padLng && p.lng <= e + padLng);
  return inside.length * 2 >= points.length;
}

/**
 * Names for a route, best first, each "<place> <activity>" ("North Park Run"), ending with the
 * date ("Run on Dec 16"). In order: a city named in the paths' data, the place last searched for
 * if the route lies in it, and the street or trail covering at least half the route.
 *
 * names: { streets, cities }, meters along the route by name; place: { name, bbox } or null.
 */
export function suggestNames({ mode, points, total, names = {}, place = null, date = new Date(), locale }) {
  const noun = ACTIVITY_NOUNS[mode] || 'Route';
  const out = [];
  const add = (where) => {
    const name = `${where} ${noun}`;
    if (where && !out.includes(name)) out.push(name);
  };
  const city = longest(names.cities);
  if (city) add(city[0]);
  if (place?.name && place.bbox && mostlyInside(points, place.bbox)) add(place.name);
  const street = longest(names.streets);
  if (street && street[1] >= total * STREET_SHARE) add(street[0]);
  out.push(`${noun} on ${date.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}`);
  // The longest street even when it covers less: offered, never the default.
  if (street && !out.includes(`${street[0]} ${noun}`)) out.push(`${street[0]} ${noun}`);
  return out;
}

/** `name`, or with " 2", " 3"… added if a saved route already has that name. */
export function uniqueName(name, taken) {
  const set = new Set(taken.map((t) => t.toLowerCase()));
  if (!set.has(name.toLowerCase())) return name;
  for (let k = 2; ; k++) if (!set.has(`${name} ${k}`.toLowerCase())) return `${name} ${k}`;
}
