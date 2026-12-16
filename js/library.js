// Routes saved in this browser ("My routes"). Each is kept as its link's code (the part after #),
// with its name and a few figures for the list, in localStorage: nothing leaves the browser.

const KEY = 'maptracer.routes';
const FILE_FORMAT = 'maptracer-routes';

/**
 * The saved routes in `storage` (localStorage, or a stand-in for tests). Entries are
 * { id, title, hash, mode, distance, count, created, updated }; times are milliseconds.
 */
export function createLibrary(storage) {
  const read = () => {
    try {
      const list = JSON.parse(storage.getItem(KEY));
      return Array.isArray(list) ? list.filter((r) => r && typeof r.id === 'string' && typeof r.hash === 'string') : [];
    } catch {
      return [];
    }
  };
  // False when the browser refuses (storage full or blocked).
  const write = (list) => {
    try {
      storage.setItem(KEY, JSON.stringify(list));
      return true;
    } catch {
      return false;
    }
  };
  const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

  return {
    KEY,
    /** Most recently changed first. */
    list: () => read().sort((a, b) => b.updated - a.updated),
    get: (id) => read().find((r) => r.id === id) || null,
    findByHash: (hash) => read().find((r) => r.hash === hash) || null,
    /** Saves a new route; returns it, or null if the browser refused. */
    add(fields) {
      const now = Date.now();
      const entry = { id: newId(), created: now, updated: now, ...fields };
      return write([...read(), entry]) ? entry : null;
    },
    /** Changes a saved route; returns false if it's gone or the browser refused. */
    update(id, fields) {
      const list = read();
      const r = list.find((x) => x.id === id);
      if (!r) return false;
      Object.assign(r, fields);
      return write(list);
    },
    remove(id) {
      return write(read().filter((r) => r.id !== id));
    },
    /** Adds routes from an export, skipping any already saved. Returns how many were added. */
    addMany(entries) {
      const list = read();
      const have = new Set(list.map((r) => r.hash));
      const fresh = entries.filter((e) => !have.has(e.hash) && have.add(e.hash));
      if (!fresh.length) return 0;
      return write([...list, ...fresh.map((e) => ({ ...e, id: newId() }))]) ? fresh.length : -1;
    },
  };
}

/** The file "Export all" saves: each route with a link that opens it, readable without MapTracer. */
export function exportRoutes(routes, base) {
  return JSON.stringify(
    {
      format: FILE_FORMAT,
      version: 1,
      exported: new Date().toISOString(),
      routes: routes.map(({ title, hash, mode, distance, count, created, updated }) => ({
        title,
        link: `${base}#${hash}`,
        mode,
        distance: Math.round(distance || 0),
        count,
        created: new Date(created).toISOString(),
        updated: new Date(updated).toISOString(),
      })),
    },
    null,
    1,
  );
}

/**
 * The routes in an exported file, as entries ready to add (without ids). Throws if the file isn't
 * one. `isRoute(hash)` checks each link's route can be read; routes that can't are left out.
 */
export function parseExport(text, isRoute) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('This file isn’t a MapTracer routes file.');
  }
  if (data?.format !== FILE_FORMAT || !Array.isArray(data.routes)) throw new Error('This file isn’t a MapTracer routes file.');
  const time = (s) => (Number.isFinite(Date.parse(s)) ? Date.parse(s) : Date.now());
  return data.routes
    .map((r) => ({ ...r, hash: String(r.link || '').split('#')[1] || '' }))
    .filter((r) => r.hash && isRoute(r.hash))
    .map((r) => ({
      title: String(r.title || ''),
      hash: r.hash,
      mode: r.mode,
      distance: Number(r.distance) || 0,
      count: Number(r.count) || 0,
      created: time(r.created),
      updated: time(r.updated),
    }));
}
