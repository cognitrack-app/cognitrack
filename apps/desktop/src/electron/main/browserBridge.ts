import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { parseBrowserObservation, parseBrowserPair, type BrowserFamily, type BrowserSignal } from './browserProtocol';

const PAIR_TTL_MS = 120_000;
const MAX_BODY_BYTES = 512;
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const secret = () => randomBytes(32).toString('hex');
function matches(candidate: string, expected: string): boolean {
  return /^[a-f0-9]{64}$/.test(candidate) && timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(expected, 'hex'));
}
interface Client { id: string; browser: BrowserFamily; origin: string; token: string; lastSeq: number; busy: boolean }

/** A capability-only, per-account, loopback ingestion endpoint. No reads of
 * account data, no desktop IPC bridge, no persistent credentials or tab IDs. */
export class BrowserBridge {
  private server: Server | null = null;
  private port = 0;
  private closed = false;
  private pairing: { key: string; expires: number } | null = null;
  private clients = new Map<BrowserFamily, Client>();

  constructor(
    private readonly ownerIsCurrent: () => boolean,
    private readonly observe: (event: BrowserSignal, authorized: () => boolean) => Promise<void>,
    private readonly resetObservation: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  isReady(): boolean { return !this.closed && this.port !== 0 && this.ownerIsCurrent(); }

  async start(): Promise<void> {
    if (this.closed || this.server || !this.ownerIsCurrent()) return;
    const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5_000, headersTimeout: 5_000, keepAliveTimeout: 1_000 }, (req, res) => {
      void this.handle(req, res).catch(() => { if (!res.headersSent) this.reply(res, 400); else res.end(); });
    });
    this.server = server;
    server.maxConnections = 32;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        server.on('error', () => this.close());
        const address = server.address();
        if (typeof address === 'object' && address && !this.closed && this.ownerIsCurrent()) this.port = address.port;
        else server.close();
        resolve();
      });
    });
  }

  createPairingCode(): string | null {
    if (!this.isReady()) return null;
    this.pairing = { key: secret(), expires: this.now() + PAIR_TTL_MS };
    return `ct1:${this.port}:${this.pairing.key}`;
  }

  disconnectAll(): void {
    this.pairing = null;
    this.clients.clear();
    this.resetObservation();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.port = 0;
    this.disconnectAll();
    this.server?.close();
    this.server?.closeAllConnections();
  }

  private reply(res: ServerResponse, status: number, body?: { token: string }): void {
    res.statusCode = status;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (body) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body));
    } else res.end();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    if (!this.isReady() || req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== `127.0.0.1:${this.port}` ||
        typeof origin !== 'string' || !EXTENSION_ORIGIN.test(origin)) { this.reply(res, 403); return; }
    if (req.url !== '/v1/pair' && req.url !== '/v1/observe' && req.url !== '/v1/disconnect') { this.reply(res, 404); return; }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
      this.reply(res, 204); return;
    }
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json') { this.reply(res, 400); return; }
    const authorization = req.headers.authorization;
    const token = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const pair = req.url === '/v1/pair';
    const matchingClient = [...this.clients.values()].find(c => c.origin === origin && matches(token, c.token));
    if (pair ? !this.pairing || this.now() > this.pairing.expires || !matches(token, this.pairing.key) : !matchingClient) {
      this.reply(res, 401); return;
    }
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) { res.setHeader('Connection','close');this.reply(res, 413);return; }
    const parts: Buffer[] = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { res.setHeader('Connection','close');this.reply(res, 413);return; }
      parts.push(chunk);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
    catch { this.reply(res, 400);return; }
    // Revalidate after an asynchronous request-body read (logout, code rotation,
    // or a competing one-use pairing may have occurred).
    if (!this.isReady()) { this.reply(res, 403);return; }
    if (pair) {
      const browser = parseBrowserPair(body);
      if (!browser) { this.reply(res, 400);return; }
      if (!this.pairing || this.now() > this.pairing.expires || !matches(token, this.pairing.key)) { this.reply(res, 401);return; }
      this.pairing = null;
      const client: Client = { id: randomUUID(), browser, origin, token: secret(), lastSeq: 0, busy: false };
      this.clients.set(browser, client);
      this.resetObservation();
      this.reply(res, 200, { token: client.token });return;
    }
    const client = matchingClient!;
    const authorized = () => this.isReady() && this.clients.get(client.browser) === client;
    if (!authorized()) { this.reply(res, 401);return; }
    if (req.url === '/v1/disconnect') {
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) { this.reply(res,400);return; }
      this.clients.delete(client.browser);this.resetObservation();this.reply(res,204);return;
    }
    const observation = parseBrowserObservation(body, this.now());
    if (!observation) { this.reply(res,400);return; }
    if (observation.seq <= client.lastSeq) { this.reply(res,204);return; }
    if (client.busy) { this.reply(res,409);return; }
    const continuous = client.lastSeq > 0 && observation.seq === client.lastSeq + 1;
    client.lastSeq = observation.seq;
    client.busy = true;
    try { await this.observe({ browser: client.browser, connectionId: client.id, continuous, observation }, authorized); }
    finally { client.busy = false; }
    this.reply(res,204);
  }
}
