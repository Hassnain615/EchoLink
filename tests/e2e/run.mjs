// End-to-end test: one host + two guest "phones" in Chromium against the built engine.
// Usage: npm run build && npm run test:e2e   (screenshots land in tests/e2e/shots/)
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const PORT = 7461;
const HOST_URL = `http://localhost:${PORT}/host`;
const shots = path.resolve('tests/e2e/shots');
mkdirSync(shots, { recursive: true });
const data = mkdtempSync(path.join(tmpdir(), 'echolink-e2e-'));
const results = [];
const step = async (name, fn) => {
  const t = Date.now();
  try {
    await fn();
    results.push(`ok   ${name} (${Date.now() - t} ms)`);
    console.log(`ok   ${name}`);
  } catch (err) {
    results.push(`FAIL ${name}: ${err.message}`);
    console.log(`FAIL ${name}\n${err.stack}`);
    throw err;
  }
};

function wav(file, seconds, freq, rate = 44100) {
  const n = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + n * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    const beat = (i % rate) < rate * 0.08 ? 1 : 0.35;
    const v = Math.round(Math.sin((i / rate) * 2 * Math.PI * freq) * 9000 * beat);
    b.writeInt16LE(v, 44 + i * 4);
    b.writeInt16LE(v, 46 + i * 4);
  }
  writeFileSync(file, b);
}

let server;
function startServer() {
  server = spawn(process.execPath, ['dist/echolink.mjs', '--port', String(PORT), '--data', data, '--ip', '127.0.0.1', '--quiet'], { stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', (d) => process.stderr.write(`[engine] ${d}`));
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const poll = () => fetch(`http://127.0.0.1:${PORT}/api/info`).then(resolve, () => (Date.now() > deadline ? reject(new Error('engine did not start')) : setTimeout(poll, 150)));
    poll();
  });
}
const stopServer = () => new Promise((r) => { server.once('exit', r); server.kill('SIGTERM'); });

const st = (page) => page.evaluate(() => {
  const s = window.__echolink.getState();
  return { conn: s.conn, status: s.playback.status, trackId: s.playback.trackId, synced: s.clockSynced, muted: s.hostMuted, live: s.announcement.live, devices: s.devices.length, connError: s.connError?.code ?? null, err: window.__echolink.player.lastErrorMs };
});
const waitFor = async (page, pred, label, ms = 10000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await st(page);
    if (pred(last)) return last;
    await page.waitForTimeout(100);
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(last)})`);
};

const songA = path.join(data, 'Neon Coast - Night Drive.wav');
const songB = path.join(data, 'Volt - Afterglow.wav');
wav(songA, 12, 440);
wav(songB, 8, 330);

await startServer();
const browser = await chromium.launch({
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const hostCtx = await browser.newContext({ ...phone, permissions: ['microphone'] });
const g1Ctx = await browser.newContext(phone);
const g2Ctx = await browser.newContext(phone);
const host = await hostCtx.newPage();
const g1 = await g1Ctx.newPage();
const g2 = await g2Ctx.newPage();
const consoleErrors = [];
for (const [n, p] of [['host', host], ['g1', g1], ['g2', g2]]) {
  p.on('pageerror', (e) => consoleErrors.push(`${n}: ${e.message}`));
  p.on('console', (m) => m.type() === 'error' && !/favicon|ERR_CONNECTION_REFUSED|WebSocket connection/.test(m.text()) && consoleErrors.push(`${n}: ${m.text()}`));
}

let exitCode = 0;
try {
  await step('host opens and starts room', async () => {
    await host.goto(HOST_URL);
    await host.getByRole('button', { name: 'Start room' }).waitFor();
    await host.screenshot({ path: `${shots}/01-host-start.png` });
    await host.getByLabel('Your name (shown to guests)').fill('DJ Ali');
    await host.getByRole('button', { name: 'Start room' }).click();
    await waitFor(host, (s) => s.conn === 'open' && s.synced, 'host connected');
  });

  await step('host uploads two songs', async () => {
    await host.getByRole('button', { name: 'Music' }).click();
    await host.locator('input[type=file]').setInputFiles([songA, songB]);
    await host.getByText('Night Drive').first().waitFor();
    await host.getByText('Afterglow').first().waitFor();
    await host.waitForTimeout(300);
    await host.screenshot({ path: `${shots}/02-host-music.png` });
  });

  await step('invite sheet shows QR with the join link', async () => {
    await host.getByRole('button', { name: 'Invite' }).click();
    await host.waitForTimeout(450);
    const url = await host.locator('.qr__url').textContent();
    assert.match(url, /^http:\/\/127\.0\.0\.1:7461\/\?room=[0-9A-F]{6}$/);
    assert.equal(await host.locator('.qr__tile svg').count(), 1);
    await host.screenshot({ path: `${shots}/03-host-invite.png` });
    await host.getByRole('button', { name: 'Close' }).click();
  });

  const joinUrl = (await (await fetch(`http://127.0.0.1:${PORT}/api/info`)).json()).joinUrls[0];
  await step('two guests join from the QR link', async () => {
    await g1.goto(joinUrl);
    await g1.getByRole('button', { name: 'Join room' }).waitFor();
    await g1.screenshot({ path: `${shots}/04-guest-join.png` });
    await g1.getByLabel('Your name').fill('Sara');
    await g1.getByRole('button', { name: 'Join room' }).click();
    await g2.goto(joinUrl);
    await g2.getByLabel('Your name').fill('Bilal');
    await g2.getByRole('button', { name: 'Join room' }).click();
    await waitFor(g1, (s) => s.conn === 'open' && s.synced, 'g1 connected');
    await waitFor(g2, (s) => s.conn === 'open' && s.synced, 'g2 connected');
    await waitFor(host, (s) => s.devices === 3, 'host sees 3 devices');
  });

  await step('free-tier ad shows while stopped', async () => {
    await g1.locator('.ad').waitFor({ timeout: 4000 });
    await g1.screenshot({ path: `${shots}/05-guest-waiting-ad.png` });
  });

  await step('play starts on all phones in sync', async () => {
    await host.getByRole('button', { name: 'Playing' }).click();
    await host.getByRole('button', { name: 'Play', exact: true }).click();
    for (const [p, n] of [[host, 'host'], [g1, 'g1'], [g2, 'g2']]) await waitFor(p, (s) => s.status === 'playing', `${n} playing`);
    await host.waitForTimeout(3500);
    const errs = [];
    for (const p of [host, g1, g2]) {
      const s = await st(p);
      const active = await p.evaluate(() => !!window.__echolink.player.active);
      assert.ok(active, 'audio source active');
      errs.push(Math.abs(s.err));
    }
    console.log(`     sync error per phone (ms): ${errs.map((e) => e.toFixed(1)).join(', ')}`);
    assert.ok(errs.every((e) => e < 25), `sync error too high: ${errs}`);
    await host.screenshot({ path: `${shots}/06-host-playing.png` });
    await g1.screenshot({ path: `${shots}/07-guest-playing.png` });
  });

  await step('guest sync settings sheet', async () => {
    await g1.getByRole('button', { name: 'Sync settings' }).click();
    await g1.waitForTimeout(450);
    await g1.screenshot({ path: `${shots}/07b-guest-sync.png` });
    await g1.getByRole('button', { name: 'Close' }).click();
  });

  await step('no ads while music plays', async () => {
    assert.equal(await g1.locator('.ad').count(), 0);
    assert.equal(await host.locator('.ad').count(), 0);
  });

  await step('cross-device position agrees within 30 ms', async () => {
    // Every page computes where its audio is at the same server instant.
    const probe = (p) => p.evaluate(() => {
      const s = window.__echolink;
      const pl = s.player;
      const a = pl.active;
      const t = pl.ctx.currentTime;
      const posS = a.segPos + Math.max(0, t - a.segCtx) * a.rate;
      // Map: the audio at ctx time t corresponds to server time via the player's own mapping.
      const zero = pl.targetZeroCtx(s.getState().playback);
      return { expected: (t - zero) * 1000, actual: posS * 1000 };
    });
    const r = await Promise.all([host, g1, g2].map(probe));
    const drift = r.map((x) => x.actual - x.expected);
    console.log(`     actual-expected (ms): ${drift.map((d) => d.toFixed(1)).join(', ')}`);
    assert.ok(Math.max(...drift) - Math.min(...drift) < 30);
  });

  await step('host pauses, seeks and resumes', async () => {
    await host.getByRole('button', { name: 'Pause' }).click();
    await waitFor(g2, (s) => s.status === 'paused', 'g2 paused');
    await host.evaluate(() => window.__echolink.cmd({ k: 'seek', positionMs: 6000 }));
    await host.getByRole('button', { name: 'Play', exact: true }).click();
    await waitFor(g1, (s) => s.status === 'playing', 'g1 resumed');
    await g1.waitForTimeout(1500);
    const pos = await g1.evaluate(() => window.__echolink.positionMs());
    assert.ok(pos > 6500 && pos < 8500, `position ${pos}`);
  });

  await step('live announcement reaches guests and ducks music', async () => {
    const mic = host.getByRole('button', { name: /Announce/ });
    const box = await mic.boundingBox();
    await host.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await host.mouse.down();
    await waitFor(g1, (s) => s.live, 'g1 sees live');
    await host.waitForTimeout(1500);
    const frames = await g1.evaluate(() => window.__echolink.receiver.framesReceived);
    const buffered = await g1.evaluate(() => window.__echolink.receiver.bufferedMs);
    console.log(`     g1 received ${frames} mic frames, jitter buffer ${buffered.toFixed(0)} ms`);
    assert.ok(frames > 30, `frames ${frames}`);
    assert.ok(buffered < 300, `buffer ${buffered}`);
    await host.screenshot({ path: `${shots}/08-host-announcing.png` });
    await g2.screenshot({ path: `${shots}/09-guest-announcement.png` });
    await host.mouse.up();
    await waitFor(g1, (s) => !s.live, 'announcement ended');
    assert.equal(await g1.locator('.ad').count(), 0);
  });

  await step('device management: mute, volume and remove', async () => {
    await host.getByRole('button', { name: /Phones/ }).click();
    await host.getByText('Sara').waitFor();
    await host.getByRole('button', { name: 'Mute Bilal' }).click();
    await waitFor(g2, (s) => s.muted, 'g2 muted');
    await host.screenshot({ path: `${shots}/10-host-devices.png` });
    await host.getByRole('button', { name: 'Unmute Bilal' }).click();
    await waitFor(g2, (s) => !s.muted, 'g2 unmuted');
    await host.getByRole('button', { name: 'Remove Bilal' }).click();
    await host.getByRole('button', { name: 'Remove phone' }).click();
    await waitFor(g2, (s) => s.conn === 'failed', 'g2 removed');
    await g2.getByText('The host removed you from the room.').waitFor();
    await g2.waitForTimeout(2500);
    assert.equal((await st(g2)).conn, 'failed', 'removed phone does not auto-rejoin');
  });

  await step('premium sheet and license activation', async () => {
    await host.getByRole('button', { name: 'Upgrade' }).click();
    await host.waitForTimeout(450);
    await host.screenshot({ path: `${shots}/11-host-premium.png` });
    const { issueKey } = await import('./license-helper.mjs');
    await host.getByPlaceholder('ELK1.…').fill(issueKey());
    await host.getByRole('button', { name: 'Activate' }).click();
    await host.getByText(/Premium is active/).first().waitFor();
    await host.getByRole('button', { name: 'Close' }).click();
    await host.locator('.badge--premium').waitFor();
  });

  await step('guests reconnect automatically after the host engine restarts', async () => {
    await stopServer();
    await waitFor(g1, (s) => s.conn === 'reconnecting', 'g1 notices drop', 15000);
    await g1.screenshot({ path: `${shots}/12-guest-reconnecting.png` });
    await startServer();
    await waitFor(g1, (s) => s.conn === 'open' && s.synced, 'g1 back', 15000);
    await waitFor(host, (s) => s.conn === 'open', 'host back', 15000);
    await waitFor(host, (s) => s.devices >= 2, 'host sees guest again', 5000);
  });

  await step('settings tab renders', async () => {
    await host.getByRole('button', { name: 'Room' }).click();
    await host.getByLabel('Room name').waitFor();
    await host.screenshot({ path: `${shots}/13-host-settings.png` });
  });

  await step('no uncaught page errors', async () => {
    assert.deepEqual(consoleErrors, []);
  });
} catch {
  exitCode = 1;
} finally {
  await browser.close();
  await stopServer().catch(() => undefined);
  rmSync(data, { recursive: true, force: true });
  console.log('\n' + results.join('\n'));
  process.exit(exitCode);
}
