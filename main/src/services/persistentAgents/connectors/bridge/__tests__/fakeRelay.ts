/**
 * In-process behavioural model of the two protocol-1 routes the desktop still calls (as described by the vendored
 * relayProtocol.ts and its observable HTTP behaviour): POST /bridge/v1/connections (create) and the revoke of a
 * connection. Exposes a `fetch` that routes by method + path; every request is recorded.
 */
import type { RelayTransport } from '../../../../../../../shared/types/relayProtocol';
import type { FetchLike } from '../../../../cloud/fetchLike';

export interface FakeRelayOptions {
  origin?: string;
  vendorOrigin?: string;
  token?: string;
  deviceId?: string;
  accountId?: string;
  now?: () => number;
}

export type FakeFault =
  | { kind: 'http'; status: number; error: string; details?: unknown; retryAfterSec?: number; headers?: Record<string, string> }
  /** Throw TypeError before the request is applied. */
  | { kind: 'network' }
  /** Apply the request, then throw TypeError (lost response). */
  | { kind: 'drop_response' }
  | { kind: 'non_json' }
  /** A raw response body with the given status. */
  | { kind: 'raw'; status: number; body: string; headers?: Record<string, string> }
  /** Never answers; rejects only when the request's signal aborts. */
  | { kind: 'hang' }
  /** Throws a DOMException named TimeoutError. */
  | { kind: 'timeout' };

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  status: number | 'fault';
}

interface FaultEntry { method?: string; path?: RegExp; fault: FakeFault; times: number }

interface Conn {
  id: string;
  accountId: string;
  transport: RelayTransport;
  label: string | null;
  state: 'active' | 'revoked';
  createdAt: number;
  pairingCode: string;
  revokePending: number;
}

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const WORDS_A = ['AMBER', 'BRAVE', 'CEDAR', 'DELTA', 'EMBER', 'FROST', 'GLADE', 'HAVEN'];
const WORDS_B = ['RIVER', 'STONE', 'TIGER', 'OCEAN', 'MAPLE', 'COMET', 'PRISM', 'LUNAR'];
const TOKEN_RE = /^cbd_[A-Za-z0-9_-]{43}$/;

class HttpReply {
  constructor(
    readonly status: number,
    readonly body: unknown,
    readonly headers: Record<string, string> = {},
  ) {}
}

function abortError(): Error {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

export class FakeRelay {
  readonly origin: string;
  readonly vendorOrigin: string;
  token: string;
  deviceId: string;
  accountId: string;
  entitled = true;
  revokedDevice = false;
  protocolRange = { min: 1, max: 1 };
  disabled = false;
  accountsDown = false;
  readonly requests: RecordedRequest[] = [];
  readonly fetch: FetchLike;
  private readonly now: () => number;
  private readonly conns = new Map<string, Conn>();
  private readonly faults: FaultEntry[] = [];
  private counter = 0;

  constructor(opts: FakeRelayOptions = {}) {
    this.origin = opts.origin ?? 'https://cloud.test';
    this.vendorOrigin = opts.vendorOrigin ?? 'https://bridge.test';
    this.token = opts.token ?? `cbd_${'a'.repeat(43)}`;
    this.deviceId = opts.deviceId ?? 'dev_1';
    this.accountId = opts.accountId ?? 'acct_1';
    this.now = opts.now ?? Date.now;
    this.fetch = ((input: string | URL | Request, init?: RequestInit) => this.handle(input, init)) as FetchLike;
  }

  injectOnce(match: { method?: string; path?: RegExp }, fault: FakeFault): void {
    this.faults.push({ ...match, fault, times: 1 });
  }

  injectAlways(match: { method?: string; path?: RegExp }, fault: FakeFault): void {
    this.faults.push({ ...match, fault, times: Number.POSITIVE_INFINITY });
  }

  clearFaults(): void {
    this.faults.length = 0;
  }

  // ---- controls ---------------------------------------------------------------------------------

  revokePendingTimes(relayId: string, n: number): void {
    this.conn(relayId).revokePending = n;
  }

  connectionCount(): number {
    return [...this.conns.values()].filter((c) => c.state === 'active').length;
  }

  pairingCodeOf(relayId: string): string {
    return this.conn(relayId).pairingCode;
  }

  /** Requests to a path matching `re` (method optional). */
  count(re: RegExp, method?: string): number {
    return this.requests.filter((r) => re.test(r.path) && (method === undefined || r.method === method)).length;
  }

  // ---- internals ---------------------------------------------------------------------------------

  private conn(relayId: string): Conn {
    const c = this.conns.get(relayId);
    if (!c) throw new Error(`fake relay: unknown connection ${relayId}`);
    return c;
  }

  private newId(): string {
    const n = this.counter++;
    let s = '';
    let x = n;
    for (let i = 0; i < 26; i += 1) {
      s += ID_ALPHABET[(x % 32 + i * 7) % 32];
      x = Math.floor(x / 32);
    }
    return `c_${s}`;
  }

  private newPairingCode(): string {
    const n = this.counter++;
    return `${WORDS_A[n % WORDS_A.length]}-${WORDS_B[(n >> 3) % WORDS_B.length]}-${String(1000 + (n % 9000))}`;
  }

  private newHttpToken(): string {
    const n = this.counter++;
    return `cbh_${String(n).padStart(6, '0')}${'h'.repeat(37)}`;
  }

  private async handle(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    const rawHeaders = init?.headers;
    if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders) && !(rawHeaders instanceof Headers)) {
      for (const [k, v] of Object.entries(rawHeaders as Record<string, string>)) headers[k.toLowerCase()] = v;
    }
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body) as unknown;
      } catch {
        body = init.body;
      }
    }
    const path = url.pathname.startsWith('/bridge/v1') ? url.pathname.slice('/bridge/v1'.length) : url.pathname;
    const rec: RecordedRequest = { method, url: url.toString(), path: `${path}${url.search}`, headers, body, status: 'fault' };
    this.requests.push(rec);
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw abortError();

    const faultIdx = this.faults.findIndex((f) =>
      (f.method === undefined || f.method === method) && (f.path === undefined || f.path.test(path)));
    if (faultIdx !== -1) {
      const entry = this.faults[faultIdx];
      entry.times -= 1;
      if (entry.times <= 0) this.faults.splice(faultIdx, 1);
      const f = entry.fault;
      switch (f.kind) {
        case 'network':
          throw new TypeError('fetch failed');
        case 'timeout': {
          const e = new Error('The operation timed out');
          e.name = 'TimeoutError';
          throw e;
        }
        case 'hang':
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(abortError()), { once: true });
          });
        case 'non_json':
          rec.status = 200;
          return new Response('<html>not json</html>', { status: 200, headers: this.rangeHeaders() });
        case 'raw':
          rec.status = f.status;
          return new Response(f.body, { status: f.status, headers: { ...this.rangeHeaders(), ...(f.headers ?? {}) } });
        case 'http': {
          rec.status = f.status;
          const h: Record<string, string> = { ...this.rangeHeaders(), ...(f.headers ?? {}) };
          if (f.retryAfterSec !== undefined) h['Retry-After'] = String(f.retryAfterSec);
          return new Response(JSON.stringify({ error: f.error, message: f.error, ...(f.details !== undefined ? { details: f.details } : {}) }), {
            status: f.status, headers: { ...h, 'content-type': 'application/json' },
          });
        }
        case 'drop_response': {
          this.route(method, path, body, url, headers);
          throw new TypeError('fetch failed');
        }
        default:
          break;
      }
    }

    const reply = this.route(method, path, body, url, headers);
    rec.status = reply.status;
    return new Response(reply.body === undefined ? '' : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { ...this.rangeHeaders(), 'content-type': 'application/json', ...reply.headers },
    });
  }

  private rangeHeaders(): Record<string, string> {
    return {
      'Cyboflow-Relay-Protocol-Min': String(this.protocolRange.min),
      'Cyboflow-Relay-Protocol-Max': String(this.protocolRange.max),
    };
  }

  private err(status: number, error: string, details?: unknown, headers?: Record<string, string>): HttpReply {
    return new HttpReply(status, { error, message: error, ...(details !== undefined ? { details } : {}) }, headers);
  }

  private route(
    method: string,
    path: string,
    body: unknown,
    url: URL,
    headers: Record<string, string>,
  ): HttpReply {
    if (this.disabled) return this.err(503, 'relay_disabled');
    if (url.host !== new URL(this.origin).host) return this.err(404, 'not_found');
    const proto = Number(headers['cyboflow-relay-protocol']);
    if (!Number.isInteger(proto) || proto < this.protocolRange.min || proto > this.protocolRange.max) {
      return this.err(426, 'unsupported_protocol', { min: this.protocolRange.min, max: this.protocolRange.max });
    }
    const auth = headers.authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!TOKEN_RE.test(bearer) || bearer !== this.token) return this.err(401, 'unauthorized');
    if (this.revokedDevice) return this.err(401, 'device_revoked');
    if (this.accountsDown) return this.err(503, 'accounts_unavailable', undefined, { 'Retry-After': '5' });
    if (!this.entitled) return this.err(403, 'not_entitled', { required: 'bridge' });

    if (path === '/connections' && method === 'POST') return this.create(body);
    const m = /^\/connections\/([^/]+)\/revoke$/.exec(path);
    if (!m || method !== 'POST') return this.err(404, 'not_found');
    const c = this.conns.get(decodeURIComponent(m[1]));
    if (!c || c.accountId !== this.accountId) return this.err(404, 'not_found');
    c.state = 'revoked';
    if (c.revokePending > 0) {
      c.revokePending -= 1;
      return this.err(503, 'revoke_pending', undefined, { 'Retry-After': '5' });
    }
    return new HttpReply(200, { revoked: true });
  }

  private create(body: unknown): HttpReply {
    const b = (body ?? {}) as { transport?: unknown; label?: unknown };
    if (b.transport !== 'relay-mcp' && b.transport !== 'relay-http') {
      return this.err(400, 'invalid_request', { field: 'transport' });
    }
    if (b.label !== undefined) {
      // eslint-disable-next-line no-control-regex
      if (typeof b.label !== 'string' || b.label.length > 100 || /[\u0000-\u001f\u007f]/.test(b.label)) {
        return this.err(400, 'invalid_request', { field: 'label' });
      }
    }
    const active = [...this.conns.values()].filter((c) => c.accountId === this.accountId && c.state === 'active');
    if (active.length >= 20) return this.err(409, 'connection_limit', { max: 20 });
    const id = this.newId();
    const c: Conn = {
      id, accountId: this.accountId, transport: b.transport, label: typeof b.label === 'string' ? b.label : null,
      state: 'active', createdAt: this.now(), pairingCode: this.newPairingCode(), revokePending: 0,
    };
    this.conns.set(id, c);
    const token = c.transport === 'relay-http' ? this.newHttpToken() : undefined;
    return new HttpReply(201, {
      connectionId: id,
      pairingCode: c.pairingCode,
      mcpUrl: `${this.vendorOrigin}/mcp/${id}`,
      httpBase: `${this.vendorOrigin}/c/${id}`,
      ...(token ? { token } : {}),
    }, { 'Cache-Control': 'no-store' });
  }
}
