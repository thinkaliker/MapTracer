// Requests to services that allow one request a second from all of MapTracer's users together
// (FOSSGIS's OSRM, OSMF's Nominatim) go through MapTracer's proxy (proxy/ in this repo), which
// queues them for everyone. Where the proxy can't be reached (a network that blocks it, or before
// it's set up), this browser asks the services itself, more slowly.

/** The proxy's address, without a trailing slash; null to always ask the services directly. */
export const PROXY_URL = 'https://maptracer-proxy.thinkaliker.workers.dev';

const DIRECT = {
  osrm: 'https://routing.openstreetmap.de',
  nominatim: 'https://nominatim.openstreetmap.org',
};
// Asking directly, one request every 2 s from this browser, across its tabs: half the limit.
const DIRECT_GAP_MS = 2000;
// After the proxy can't be reached, ask directly for a while before trying it again.
const PROXY_RETRY_MS = 10 * 60 * 1000;

/** The proxy (or a service) is too busy right now; `retryAfter` is in seconds. */
export class BusyError extends Error {
  constructor(retryAfter) {
    super('Busy');
    this.retryAfter = retryAfter;
  }
}

/** A request given up before its turn, because nothing needs its answer any more. */
export class CancelledError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const store = {
  get(key) {
    try {
      return Number(localStorage.getItem(`maptracer.${key}`)) || 0;
    } catch {
      return 0;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`maptracer.${key}`, String(value));
    } catch {
      /* storage unavailable: this tab still keeps its own pace */
    }
  },
};

// One request at a time per service in this tab, in order.
const lines = new Map();
function inTurn(name, fn) {
  const turn = (lines.get(name) || Promise.resolve()).then(fn);
  lines.set(name, turn.catch(() => {}));
  return turn;
}

// Asking directly: one at a time across this browser's tabs (a Web Lock where there is one), each
// at least DIRECT_GAP_MS after the last, whichever tab sent it.
function paced(service, fn) {
  const go = async () => {
    const wait = store.get(`direct.${service}`) + DIRECT_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    store.set(`direct.${service}`, Date.now());
    return fn();
  };
  return navigator.locks?.request ? navigator.locks.request(`maptracer-${service}`, go) : inTurn(`direct.${service}`, go);
}

const proxyUsable = () => PROXY_URL && Date.now() > store.get('proxyDown');

/**
 * GET `path` (with its query) from `service`, through the proxy when it can be reached. Resolves
 * with the service's response. Throws BusyError when the proxy turns the request away,
 * CancelledError when `isWanted()` says no by the request's turn, and TypeError when the service
 * itself can't be reached.
 */
export async function upstream(service, path, { isWanted = () => true } = {}) {
  const check = () => {
    if (!isWanted()) throw new CancelledError();
  };
  if (proxyUsable()) {
    try {
      const res = await inTurn(service, () => {
        check();
        return fetch(`${PROXY_URL}/v1/${service}${path}`);
      });
      const via = res.headers.get('X-MapTracer-Proxy');
      if (via === 'proxy' && (res.status === 429 || res.status === 503)) throw new BusyError(Number(res.headers.get('Retry-After')) || 2);
      if (via) return res;
      // Not our proxy's answer (something in between answered): treat it as unreachable.
    } catch (err) {
      if (err instanceof BusyError || err instanceof CancelledError) throw err;
    }
    store.set('proxyDown', Date.now() + PROXY_RETRY_MS);
  }
  return paced(service, () => {
    check();
    return fetch(`${DIRECT[service]}${path}`);
  });
}
