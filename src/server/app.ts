import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { promises as fs, createReadStream } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { Library, LibraryError } from './library.js';
import { Room, type Clock, type Conn, type PersistedRoom } from './room.js';
import { LICENSE_PUBLIC_KEY_PEM, verifyLicense } from './license.js';
import { isLoopback, lanAddresses } from './net.js';
import { PROTOCOL_VERSION } from '../shared/protocol.js';

export interface AppOptions {
  port: number;
  host?: string;
  dataDir: string;
  publicDir: string;
  ipOverride?: string;
  /** File with one LAN IPv4 per line, rewritten by the Android app (libuv can't list interfaces there). */
  ipFile?: string;
  licenseKey?: string;
  /** Override the license verification key (used by tests; not exposed on the command line). */
  licensePublicKeyPem?: string;
  adEndpoint?: string;
  log?: (msg: string) => void;
}

export interface RunningApp {
  server: http.Server;
  room: Room;
  library: Library;
  hostToken: string;
  port: number;
  joinUrls: string[];
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const realClock: Clock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new LibraryError(413, 'Request too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function startApp(o: AppOptions): Promise<RunningApp> {
  const log = o.log ?? (() => undefined);
  const licensePem = o.licensePublicKeyPem ?? LICENSE_PUBLIC_KEY_PEM;
  await fs.mkdir(o.dataDir, { recursive: true });
  const library = new Library(o.dataDir);
  await library.init();

  // Host key: persisted so a host page reload keeps working.
  const tokenFile = path.join(o.dataDir, 'host-key');
  let hostToken = (await fs.readFile(tokenFile, 'utf8').catch(() => '')).trim();
  if (!/^[a-f0-9]{32}$/.test(hostToken)) {
    hostToken = randomBytes(16).toString('hex');
    await fs.writeFile(tokenFile, hostToken, { mode: 0o600 });
  }

  const stateFile = path.join(o.dataDir, 'room.json');
  const persisted: Partial<PersistedRoom> = (await readJson<PersistedRoom>(stateFile)) ?? {};
  if (o.licenseKey) persisted.licenseKey = o.licenseKey;

  let saveTimer: NodeJS.Timeout | null = null;
  let pendingState: PersistedRoom | null = null;
  const flushState = async () => {
    if (!pendingState) return;
    const s = pendingState;
    pendingState = null;
    const tmp = stateFile + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(s, null, 1)).then(() => fs.rename(tmp, stateFile)).catch((e) => log(`could not save state: ${e.message}`));
  };

  let joinUrls: string[] = [];
  const room = new Room({
    clock: realClock,
    library,
    hostToken,
    tierFor: (key) => (key && verifyLicense(key, Date.now(), licensePem).ok ? 'premium' : 'free'),
    persisted,
    joinUrls: () => joinUrls,
    log,
    onPersist: (s) => {
      pendingState = s;
      if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; void flushState(); }, 300);
    },
  });

  const isHostReq = (req: IncomingMessage) => req.headers['x-host-token'] === hostToken;

  const serveStatic = async (req: IncomingMessage, res: ServerResponse, pathname: string) => {
    let rel = decodeURIComponent(pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.normalize(path.join(o.publicDir, rel));
    if (!file.startsWith(path.normalize(o.publicDir))) return json(res, 403, { error: 'Forbidden' });
    let target = file;
    let stat = await fs.stat(target).catch(() => null);
    if (!stat || !stat.isFile()) {
      if (path.extname(rel)) return json(res, 404, { error: 'Not found' });
      target = path.join(o.publicDir, 'index.html'); // SPA fallback
      stat = await fs.stat(target).catch(() => null);
      if (!stat) return json(res, 500, { error: 'Client build missing. Run npm run build.' });
    }
    const ext = path.extname(target);
    const noCache = ext === '.html' || target.endsWith('sw.js') || ext === '.webmanifest';
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': noCache ? 'no-cache' : 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') return void res.end();
    createReadStream(target).pipe(res);
  };

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    try {
      if (p === '/api/info' && req.method === 'GET') {
        const s = room.getSettings();
        return json(res, 200, {
          app: 'echolink', protocol: PROTOCOL_VERSION, roomId: room.roomId, name: s.name, tier: room.getTier(),
          pinRequired: !!s.pin, locked: s.locked, adEndpoint: o.adEndpoint ?? '', joinUrls,
        });
      }
      if (p === '/api/host/session' && req.method === 'GET') {
        if (!isLoopback(req.socket.remoteAddress)) return json(res, 403, { error: 'Open the host screen on the phone running EchoLink (http://localhost).' });
        return json(res, 200, { hostToken });
      }
      if (p === '/api/tracks' && req.method === 'POST') {
        if (!isHostReq(req)) return json(res, 401, { error: 'Only the host can add music' });
        const track = await library.addFromRequest(req);
        room.trackAdded(track.id);
        log(`added track "${track.title}" (${(track.size / 1048576).toFixed(1)} MB)`);
        return json(res, 201, { track });
      }
      const tm = /^\/api\/tracks\/([a-f0-9]{16})$/.exec(p);
      if (tm && (req.method === 'GET' || req.method === 'HEAD')) return library.serve(tm[1], req, res);
      if (p === '/api/license' && req.method === 'POST') {
        if (!isHostReq(req)) return json(res, 401, { error: 'Only the host can change the license' });
        const { key } = JSON.parse((await readBody(req)) || '{}') as { key?: string };
        if (typeof key !== 'string') return json(res, 400, { error: 'Missing key' });
        if (key.trim() === '') return json(res, 200, { tier: room.setLicense('') });
        const result = verifyLicense(key, Date.now(), licensePem);
        if (!result.ok) {
          const why = { malformed: 'That doesn’t look like an EchoLink license key.', 'bad-signature': 'This license key is not valid.', expired: 'This license key has expired.' }[result.reason];
          return json(res, 400, { error: why });
        }
        return json(res, 200, { tier: room.setLicense(key), holder: result.payload.holder });
      }
      if (p.startsWith('/api/')) return json(res, 404, { error: 'Unknown endpoint' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
      return await serveStatic(req, res, p);
    } catch (err) {
      const status = err instanceof LibraryError ? err.status : 500;
      if (status === 500) log(`error on ${req.method} ${p}: ${(err as Error).stack}`);
      if (!res.headersSent) json(res, status, { error: status === 500 ? 'Something went wrong on the host.' : (err as Error).message });
      else res.destroy();
    }
  };

  const server = http.createServer((req, res) => void handler(req, res));
  server.keepAliveTimeout = 65000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  let connSeq = 0;
  const sockets = new Set<WebSocket>();
  const alive = new WeakMap<WebSocket, boolean>();

  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== '/ws') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const id = `c${++connSeq}`;
      sockets.add(ws);
      alive.set(ws, true);
      const conn: Conn = {
        id,
        remoteAddress: (req.socket.remoteAddress ?? '').replace('::ffff:', ''),
        send: (d) => ws.readyState === 1 && ws.send(d),
        sendBinary: (d) => ws.readyState === 1 && ws.send(d),
        close: (code, reason) => {
          try {
            ws.close(code, reason);
          } catch {
            ws.terminate();
          }
        },
        bufferedAmount: () => ws.bufferedAmount,
      };
      room.register(conn);
      ws.on('pong', () => alive.set(ws, true));
      ws.on('message', (data: RawData, isBinary: boolean) => {
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (isBinary) room.handleBinary(id, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
        else room.handleText(id, buf.toString('utf8'));
      });
      ws.on('close', () => {
        sockets.delete(ws);
        room.unregister(id);
      });
      ws.on('error', () => ws.terminate());
    });
  });

  // Detect dead sockets (phone left Wi-Fi without closing).
  const heartbeat = setInterval(() => {
    for (const ws of sockets) {
      if (!alive.get(ws)) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }, 10000);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, o.host ?? '0.0.0.0', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : o.port;
  const refreshUrls = async () => {
    let ips: string[] = [];
    if (o.ipFile) {
      const raw = await fs.readFile(o.ipFile, 'utf8').catch(() => '');
      ips = raw.split(/\s+/).filter((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip));
    }
    if (!ips.length) ips = await lanAddresses(o.ipOverride);
    const next = ips.map((ip) => `http://${ip}:${port}/?room=${room.roomId}`);
    if (next.join() !== joinUrls.join()) {
      joinUrls = next;
      room.broadcast({ t: 'snapshot', snapshot: room.snapshot() });
    }
  };
  await refreshUrls();
  // Hotspots can come up after the app; keep the join address fresh.
  const urlTimer = setInterval(() => void refreshUrls(), o.ipFile ? 4000 : 15000);

  return {
    server, room, library, hostToken, port,
    get joinUrls() {
      return joinUrls;
    },
    async close() {
      clearInterval(heartbeat);
      clearInterval(urlTimer);
      room.dispose(); // first: disconnects below must not restart playback timers
      for (const ws of sockets) ws.terminate();
      wss.close();
      const closed = new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections();
      await closed;
      if (saveTimer) clearTimeout(saveTimer);
      await flushState();
    },
  };
}
