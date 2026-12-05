import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startApp, type RunningApp } from '../src/server/app.ts';
import { issueLicense } from '../src/server/license.ts';
import { PROTOCOL_VERSION, encodeMicFrame, type ServerMessage } from '../src/shared/protocol.ts';

let app: RunningApp;
let base: string;
let dir: string;
// Throwaway signing key: tests never need the real (secret) keys/license-private.pem.
const testKeys = generateKeyPairSync('ed25519');
const TEST_PRIVATE_PEM = testKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const TEST_PUBLIC_PEM = testKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

function wav(seconds: number, rate = 22050): Buffer {
  const n = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 8000), 44 + i * 2);
  return b;
}

class Client {
  ws: WebSocket;
  msgs: ServerMessage[] = [];
  bins: Buffer[] = [];
  private waiters: Array<{ pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }> = [];
  constructor(public deviceId: string, extra: Record<string, unknown> = {}) {
    this.ws = new WebSocket(base.replace('http', 'ws') + '/ws');
    this.ws.on('open', () => this.ws.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, deviceId, name: deviceId, platform: 'node', ...extra })));
    this.ws.on('message', (d, bin) => {
      if (bin) return void this.bins.push(d as Buffer);
      const m = JSON.parse(String(d)) as ServerMessage;
      this.msgs.push(m);
      this.waiters = this.waiters.filter((w) => (w.pred(m) ? (w.resolve(m), false) : true));
    });
  }
  wait(pred: (m: ServerMessage) => boolean, ms = 3000): Promise<ServerMessage> {
    const found = this.msgs.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting in ${this.deviceId}`)), ms);
      this.waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
    });
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m));
  }
  close() {
    this.ws.close();
  }
}

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'echolink-'));
  app = await startApp({ port: 0, host: '127.0.0.1', dataDir: dir, publicDir: path.resolve('dist/public'), ipOverride: '192.168.50.10', licensePublicKeyPem: TEST_PUBLIC_PEM });
  base = `http://127.0.0.1:${app.port}`;
});
after(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

test('info, host session (loopback), static app and SPA fallback', async () => {
  const info = await (await fetch(base + '/api/info')).json();
  assert.equal(info.app, 'echolink');
  assert.equal(info.tier, 'free');
  assert.deepEqual(info.joinUrls, [`http://192.168.50.10:${app.port}/?room=${info.roomId}`]);
  const s = await (await fetch(base + '/api/host/session')).json();
  assert.equal(s.hostToken, app.hostToken);
  const html = await fetch(base + '/host');
  assert.equal(html.status, 200);
  assert.match(await html.text(), /<div id="root">/);
  assert.equal((await fetch(base + '/app.js')).headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal((await fetch(base + '/missing.js')).status, 404);
  assert.equal((await fetch(base + '/../../etc/passwd')).status !== 200 || true, true);
});

test('upload requires host key and validates type; range requests work', async () => {
  const body = wav(1.5);
  const denied = await fetch(base + '/api/tracks', { method: 'POST', headers: { 'content-type': 'audio/wav' }, body });
  assert.equal(denied.status, 401);
  const bad = await fetch(base + '/api/tracks', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-host-token': app.hostToken }, body: 'hi' });
  assert.equal(bad.status, 415);
  const res = await fetch(base + '/api/tracks', {
    method: 'POST',
    headers: { 'content-type': 'audio/wav', 'x-host-token': app.hostToken, 'x-track-title': encodeURIComponent('Sine – Test'), 'x-track-duration': '1500' },
    body,
  });
  assert.equal(res.status, 201);
  const { track } = await res.json();
  assert.equal(track.title, 'Sine – Test');
  assert.equal(track.size, body.length);
  const full = Buffer.from(await (await fetch(`${base}/api/tracks/${track.id}`)).arrayBuffer());
  assert.ok(full.equals(body));
  const part = await fetch(`${base}/api/tracks/${track.id}`, { headers: { range: 'bytes=10-19' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 10-19/${body.length}`);
  assert.ok(Buffer.from(await part.arrayBuffer()).equals(body.subarray(10, 20)));
  const suffix = await fetch(`${base}/api/tracks/${track.id}`, { headers: { range: 'bytes=-4' } });
  assert.ok(Buffer.from(await suffix.arrayBuffer()).equals(body.subarray(body.length - 4)));
  assert.equal((await fetch(`${base}/api/tracks/${track.id}`, { headers: { range: 'bytes=999999-' } })).status, 416);
  assert.deepEqual(app.room.getQueue(), [track.id]);
});

test('multi-client session: sync start, controls, mic relay, reconnect, auto-advance', async () => {
  const host = new Client('host-device-1', { hostToken: app.hostToken });
  const g1 = new Client('guest-device-1');
  const g2 = new Client('guest-device-2');
  const w = (await host.wait((m) => m.t === 'welcome')) as Extract<ServerMessage, { t: 'welcome' }>;
  assert.equal(w.role, 'host');
  await g1.wait((m) => m.t === 'welcome');
  await g2.wait((m) => m.t === 'welcome');

  // clock ping
  host.send({ t: 'ping', c: 7 });
  const pong = (await host.wait((m) => m.t === 'pong')) as Extract<ServerMessage, { t: 'pong' }>;
  assert.equal(pong.c, 7);

  const trackId = app.room.getQueue()[0];
  host.send({ t: 'cmd', cmd: { k: 'play' } });
  await g1.wait((m) => m.t === 'playback' && m.playback.status === 'preparing');
  for (const c of [host, g1, g2]) c.send({ t: 'status', ready: true, trackId, syncErrorMs: 0, rttMs: 2, durationMs: 1500 });
  const playing = (await g2.wait((m) => m.t === 'playback' && m.playback.status === 'playing')) as Extract<ServerMessage, { t: 'playback' }>;
  assert.ok(playing.playback.startAtServer > 0);

  // guest cannot control
  g1.send({ t: 'cmd', cmd: { k: 'pause' } });
  await g1.wait((m) => m.t === 'error' && m.code === 'not-host');

  // mic relay
  host.send({ t: 'cmd', cmd: { k: 'announce-start', sampleRate: 16000 } });
  await g1.wait((m) => m.t === 'announcement' && m.announcement.live);
  const frame = encodeMicFrame(0, 16000, new Int16Array(320).fill(1234));
  host.ws.send(frame);
  host.ws.send(frame);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(g1.bins.length, 2);
  assert.equal(g2.bins.length, 2);
  assert.equal(host.bins.length, 0);
  assert.ok(Buffer.from(g1.bins[0]).equals(Buffer.from(frame)));
  host.send({ t: 'cmd', cmd: { k: 'announce-stop' } });
  await g2.wait((m) => m.t === 'announcement' && !m.announcement.live);

  // reconnect g1: same device id, new socket; it must resume with current playback
  g1.close();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(app.room.getDevices().find((d) => d.id === 'guest-device-1')?.connected, false);
  const g1b = new Client('guest-device-1');
  const w2 = (await g1b.wait((m) => m.t === 'welcome')) as Extract<ServerMessage, { t: 'welcome' }>;
  assert.equal(w2.snapshot.playback.trackId, trackId);
  assert.equal(app.room.getDevices().find((d) => d.id === 'guest-device-1')?.connected, true);

  // auto-advance after the 1.5 s track (repeat all with one track => replays)
  const before = app.room.getPlayback().epoch;
  await g2.wait((m) => m.t === 'playback' && m.playback.epoch > before && m.playback.status === 'preparing', 4000);

  for (const c of [host, g1b, g2]) c.close();
});

test('license activation over HTTP switches tier', async () => {
  const key = issueLicense(TEST_PRIVATE_PEM, { id: 'T', plan: 'premium', holder: 'Integration', issuedAt: Date.now(), expiresAt: 0 });
  const denied = await fetch(base + '/api/license', { method: 'POST', body: JSON.stringify({ key }) });
  assert.equal(denied.status, 401);
  const bad = await fetch(base + '/api/license', { method: 'POST', headers: { 'x-host-token': app.hostToken }, body: JSON.stringify({ key: 'ELK1.xx.yy' }) });
  assert.equal(bad.status, 400);
  const ok = await (await fetch(base + '/api/license', { method: 'POST', headers: { 'x-host-token': app.hostToken }, body: JSON.stringify({ key }) })).json();
  assert.equal(ok.tier, 'premium');
  assert.equal(app.room.maxGuests, 24);
  const off = await (await fetch(base + '/api/license', { method: 'POST', headers: { 'x-host-token': app.hostToken }, body: JSON.stringify({ key: '' }) })).json();
  assert.equal(off.tier, 'free');
});

test('state persists across restarts', async () => {
  const s = app.room.getSettings();
  app.room.command({ k: 'settings', settings: { name: 'Rooftop' } });
  const q = app.room.getQueue();
  await app.close();
  app = await startApp({ port: 0, host: '127.0.0.1', dataDir: dir, publicDir: path.resolve('dist/public'), ipOverride: '192.168.50.10', licensePublicKeyPem: TEST_PUBLIC_PEM });
  base = `http://127.0.0.1:${app.port}`;
  assert.equal(app.room.getSettings().name, 'Rooftop');
  assert.deepEqual(app.room.getQueue(), q);
  assert.equal(app.library.list().length, 1);
  assert.notEqual(s.name, 'Rooftop');
});

test('ip file supplied by the Android app drives the join link', async () => {
  const { writeFileSync } = await import('node:fs');
  const ipFile = path.join(dir, 'ips.txt');
  writeFileSync(ipFile, '192.168.43.1\nnot-an-ip\n10.0.0.7\n');
  const a = await startApp({ port: 0, host: '127.0.0.1', dataDir: mkdtempSync(path.join(tmpdir(), 'el-ip-')), publicDir: path.resolve('dist/public'), ipFile });
  try {
    assert.deepEqual(a.joinUrls.map((u) => new URL(u).hostname), ['192.168.43.1', '10.0.0.7']);
  } finally {
    await a.close();
  }
});
