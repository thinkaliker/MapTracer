// The parts of MapTracer's proxy that don't depend on Cloudflare: which sites may use it, which
// requests it passes on, and the queue that sends them. Plain JavaScript, tested by
// tools/test.mjs.

export const USER_AGENT = 'MapTracer (+https://maptracer.app)';

/** Sites that may use the proxy, each with the referrer sent upstream on its behalf. */
export const ORIGINS = {
  'https://maptracer.app': 'https://maptracer.app/',
  'https://thinkaliker.github.io': 'https://thinkaliker.github.io/MapTracer/',
};

/**
 * The services behind the proxy. Both allow one request a second from all of an app's users
 * together, so each gets one queue for everyone:
 * - FOSSGIS's OSRM: "Maximum one request per second", and scripts (this proxy) get one connection.
 *   https://www.fossgis.de/arbeitsgruppen/osm-server/nutzungsbedingungen/
 * - OSMF's Nominatim: "an absolute maximum of 1 request per second", the sum over all users;
 *   results must be cached. https://operations.osmfoundation.org/policies/nominatim/
 */
export const SERVICES = {
  osrm: {
    upstream: 'https://routing.openstreetmap.de',
    intervalMs: 1100,
    cacheSec: 86400,
    perMinute: 30,
    check(path) {
      const m = path.match(/^\/routed-(foot|bike|car)\/route\/v1\/driving\/([^/]+)$/);
      if (!m) return 'Unknown OSRM request';
      const pairs = m[2].split(';');
      if (pairs.length < 2 || pairs.length > 25) return 'Send 2 to 25 waypoints';
      const ok = pairs.every((pair) => {
        const [lng, lat, extra] = pair.split(',');
        return extra === undefined && /^-?\d+(\.\d+)?$/.test(lng) && /^-?\d+(\.\d+)?$/.test(lat) && Math.abs(lng) <= 540 && Math.abs(lat) <= 90;
      });
      return ok ? null : 'Waypoints must be lng,lat pairs';
    },
    params: { overview: /^(false|simplified|full)$/, steps: /^(true|false)$/, geometries: /^(polyline|polyline6|geojson)$/ },
  },
  nominatim: {
    upstream: 'https://nominatim.openstreetmap.org',
    intervalMs: 1100,
    cacheSec: 7 * 86400,
    perMinute: 20,
    check: (path) => (path === '/search' ? null : 'Unknown Nominatim request'),
    params: { q: /^[^]{1,200}$/, format: /^jsonv2$/, limit: /^([1-9]|10)$/, 'accept-language': /^[\w,;=.* -]{1,100}$/ },
    required: ['q'],
  },
};

/** The referrer to send for a request from `origin`, or null if that site may not use the proxy. */
export function refererFor(origin, devOrigins = '') {
  if (!origin) return null;
  if (Object.hasOwn(ORIGINS, origin)) return ORIGINS[origin];
  const dev = devOrigins
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  return dev.includes(origin) ? `${origin}/` : null;
}

/**
 * Reads a proxy URL (/v1/<service>/<the service's own path>?<its query>). Returns
 * { service, upstreamUrl, key } with the query in a fixed order (so the same request is cached
 * once), or { status, error }. `upstreams` can point services elsewhere, for local testing.
 */
export function parseRequest(url, upstreams = {}) {
  const m = url.pathname.match(/^\/v1\/([a-z]+)(\/.*)$/);
  const service = m && Object.hasOwn(SERVICES, m[1]) ? m[1] : null;
  if (!service) return { status: 404, error: 'Not found' };
  const spec = SERVICES[service];
  const path = m[2];
  const problem = spec.check(path);
  if (problem) return { status: 400, error: problem };
  const query = [];
  for (const [k, v] of url.searchParams) {
    if (!Object.hasOwn(spec.params, k)) return { status: 400, error: `Unknown parameter: ${k}` };
    if (!spec.params[k].test(v)) return { status: 400, error: `Bad value for ${k}` };
    if (query.some(([q]) => q === k)) return { status: 400, error: `Repeated parameter: ${k}` };
    query.push([k, v]);
  }
  for (const k of spec.required || []) if (!query.some(([q]) => q === k)) return { status: 400, error: `Missing parameter: ${k}` };
  query.sort(([a], [b]) => (a < b ? -1 : 1));
  const search = query.length ? `?${new URLSearchParams(query)}` : '';
  const key = `${service}${path}${search}`;
  return { service, upstreamUrl: `${upstreams[service] || spec.upstream}${path}${search}`, key };
}

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One service's queue, for every client: first come, first served, one request at a time, and
 * each starting at least `intervalMs` after the one before. A request that would wait longer than
 * `maxWaitMs` is turned away at once rather than left to time out. Identical requests waiting or
 * running share one answer. Each client may have `perClient` requests waiting, and send
 * `perMinute` a minute. Kept in memory: it relies on running in a single Durable Object.
 *
 * `run()` answers { status, type, body }; submit() answers the same, or a refusal
 * { status: 429 | 503, error, retryAfter }.
 */
export class Queue {
  constructor({ intervalMs, maxWaitMs = 8000, perClient = 4, perMinute = 30, pauseMs = 5000, now = Date.now, sleep = sleepFor }) {
    Object.assign(this, { intervalMs, maxWaitMs, perClient, perMinute, pauseMs, now, sleep });
    this.jobs = [];
    this.running = false;
    this.nextAt = 0;
    this.shared = new Map(); // key -> promise of the answer, while waiting or running
    this.clients = new Map(); // client -> { waiting, minute, count }
  }

  /** Requests waiting or running. */
  get load() {
    return this.jobs.length + (this.running ? 1 : 0);
  }

  submit({ key, client = 'anon', run }) {
    const same = this.shared.get(key);
    if (same) return same;

    const now = this.now();
    const minute = Math.floor(now / 60000);
    const c = this.clients.get(client) || { waiting: 0, minute, count: 0 };
    if (c.minute !== minute) Object.assign(c, { minute, count: 0 });
    if (c.count >= this.perMinute) return Promise.resolve(refusal(429, 'Too many requests from this device', Math.ceil((60000 - (now % 60000)) / 1000)));
    if (c.waiting >= this.perClient) return Promise.resolve(refusal(429, 'Too many requests from this device at once', 2));
    const wait = Math.max(0, this.nextAt - now) + this.load * this.intervalMs;
    if (wait > this.maxWaitMs) return Promise.resolve(refusal(503, 'Busy; try again in a moment', Math.ceil(wait / 1000)));

    c.waiting++;
    c.count++;
    this.clients.set(client, c);
    if (this.clients.size > 2000) for (const [k, v] of this.clients) if (!v.waiting && v.minute < minute) this.clients.delete(k);

    const answer = new Promise((resolve) => this.jobs.push({ run, resolve }));
    this.shared.set(key, answer);
    answer.then(() => {
      this.shared.delete(key);
      c.waiting--;
    });
    this.pump();
    return answer;
  }

  async pump() {
    if (this.running) return;
    this.running = true;
    while (this.jobs.length) {
      const job = this.jobs.shift();
      const wait = this.nextAt - this.now();
      if (wait > 0) await this.sleep(wait);
      this.nextAt = this.now() + this.intervalMs;
      let answer;
      try {
        answer = await job.run();
      } catch (err) {
        answer = { status: 502, error: `The service couldn’t be reached (${err?.message || err})` };
      }
      // Told to slow down: leave a longer gap before the next request.
      if (answer.status === 429) this.nextAt = this.now() + this.pauseMs;
      job.resolve(answer);
    }
    this.running = false;
  }
}

const refusal = (status, error, retryAfter) => ({ status, error, retryAfter, refused: true });
