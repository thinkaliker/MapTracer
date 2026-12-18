// MapTracer's proxy for services that allow one request a second from all of an app's users
// together (see SERVICES in core.js). A Worker checks each request and hands it to that
// service's Durable Object, the one place that sees every request for it: it answers repeats
// from its cache and queues the rest. Answers come back as the service sent them.
//
//   GET /v1/osrm/routed-foot/route/v1/driving/<lng,lat;lng,lat…>?overview=false&steps=true&geometries=polyline6
//   GET /v1/nominatim/search?format=jsonv2&limit=6&accept-language=en&q=<text>
//   GET /v1/status

import { DurableObject } from 'cloudflare:workers';
import { Queue, SERVICES, USER_AGENT, parseRequest, refererFor } from './core.js';

const MAX_CACHED_BYTES = 1_500_000; // under a Durable Object's 2 MB row limit
const MAX_CACHED_ROWS = 5000;

export class ServiceQueue extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, status INTEGER, type TEXT, body TEXT, expires INTEGER)');
    this.queue = null;
    this.stored = 0;
  }

  /** One request: { service, key, upstreamUrl, referer, client } → { status, type, body, via, retryAfter? }. */
  async request({ service, key, upstreamUrl, referer, client }) {
    const spec = SERVICES[service];
    this.queue ??= new Queue({ intervalMs: spec.intervalMs, perMinute: spec.perMinute });
    const hit = this.sql.exec('SELECT status, type, body FROM cache WHERE key = ? AND expires > ?', key, Date.now()).toArray()[0];
    if (hit) return { ...hit, via: 'cache' };
    const answer = await this.queue.submit({ key, client, run: () => this.fetchUpstream(upstreamUrl, referer, key, spec.cacheSec) });
    if (answer.error) return { status: answer.status, type: 'application/json', body: JSON.stringify({ error: answer.error }), via: 'proxy', retryAfter: answer.retryAfter };
    return { ...answer, via: 'upstream' };
  }

  /** Requests waiting or running. */
  load() {
    return this.queue?.load ?? 0;
  }

  async fetchUpstream(url, referer, key, cacheSec) {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Referer: referer, Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
    const answer = { status: res.status, type: res.headers.get('Content-Type') || 'application/json', body: await res.text() };
    if (res.status === 200 && answer.body.length < MAX_CACHED_BYTES) this.store(key, answer, cacheSec);
    return answer;
  }

  store(key, { status, type, body }, cacheSec) {
    const now = Date.now();
    this.sql.exec('INSERT OR REPLACE INTO cache VALUES (?, ?, ?, ?, ?)', key, status, type, body, now + cacheSec * 1000);
    if (++this.stored % 100) return;
    this.sql.exec('DELETE FROM cache WHERE expires <= ?', now);
    this.sql.exec(
      'DELETE FROM cache WHERE key IN (SELECT key FROM cache ORDER BY expires LIMIT max(0, (SELECT count(*) FROM cache) - ?))',
      MAX_CACHED_ROWS,
    );
  }
}

const json = (status, data, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });

const queueFor = (env, service) => env.QUEUE.get(env.QUEUE.idFromName(service));

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // For a quick look in a browser or with curl: no site check, and nothing private in it.
    if (url.pathname === '/v1/status') {
      const services = {};
      for (const service of Object.keys(SERVICES)) services[service] = { waiting: await queueFor(env, service).load() };
      return json(200, { ok: true, services });
    }

    // Only MapTracer's pages: other sites get no CORS headers, so browsers won't let them read
    // the answer, and requests without an Origin (not from a web page) are refused outright.
    const origin = request.headers.get('Origin');
    const referer = refererFor(origin, env.DEV_ORIGINS);
    if (!referer) return json(403, { error: 'This proxy only serves MapTracer.' });
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Expose-Headers': 'X-MapTracer-Proxy, Retry-After',
      Vary: 'Origin',
    };
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' } });
    }
    if (request.method !== 'GET') return json(405, { error: 'Only GET' }, { ...cors, 'X-MapTracer-Proxy': 'proxy' });

    const parsed = parseRequest(url, { osrm: env.UPSTREAM_OSRM, nominatim: env.UPSTREAM_NOMINATIM });
    if (parsed.error) return json(parsed.status, { error: parsed.error }, { ...cors, 'X-MapTracer-Proxy': 'proxy' });

    const answer = await queueFor(env, parsed.service).request({
      service: parsed.service,
      key: parsed.key,
      upstreamUrl: parsed.upstreamUrl,
      referer,
      client: request.headers.get('CF-Connecting-IP') || 'local',
    });
    const headers = {
      ...cors,
      'Content-Type': answer.type,
      'X-MapTracer-Proxy': answer.via,
      // Answers worth keeping are kept by the browser for an hour too; refusals and errors aren't.
      'Cache-Control': answer.status === 200 ? 'private, max-age=3600' : 'no-store',
    };
    if (answer.retryAfter) headers['Retry-After'] = String(answer.retryAfter);
    return new Response(answer.body, { status: answer.status, headers });
  },
};
