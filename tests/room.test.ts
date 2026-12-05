import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Room, START_LEAD_MS, PREPARE_TIMEOUT_MS } from '../src/server/room.ts';
import { FREE_MAX_GUESTS, PROTOCOL_VERSION, encodeMicFrame, type ClientMessage } from '../src/shared/protocol.ts';
import { FakeClock, FakeConn, FakeLibrary } from './helpers.ts';

const TOKEN = 'a'.repeat(32);

function setup(opts: { tracks?: number; tier?: 'free' | 'premium' } = {}) {
  const clock = new FakeClock();
  const lib = new FakeLibrary();
  for (let i = 0; i < (opts.tracks ?? 3); i++) lib.add(`t${i}`);
  const room = new Room({ clock, library: lib, hostToken: TOKEN, tierFor: (k) => (k === 'PREMIUM' ? 'premium' : 'free') });
  if (opts.tier === 'premium') room.setLicense('PREMIUM');
  let n = 0;
  const join = (name: string, extra: Partial<Extract<ClientMessage, { t: 'hello' }>> = {}) => {
    const conn = new FakeConn(`c${++n}`);
    room.register(conn);
    room.handleText(conn.id, JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, deviceId: `dev-${name}-xxxxxx`, name, platform: 'test', ...extra }));
    return conn;
  };
  const send = (c: FakeConn, m: ClientMessage) => room.handleText(c.id, JSON.stringify(m));
  const ready = (c: FakeConn) => send(c, { t: 'status', ready: true, trackId: room.getPlayback().trackId, syncErrorMs: 0, rttMs: 5 });
  return { clock, lib, room, join, send, ready };
}

test('host is recognised by token and guests cannot send commands', () => {
  const { room, join, send } = setup();
  const host = join('host', { hostToken: TOKEN });
  const guest = join('guest');
  assert.equal(host.last('welcome')?.role, 'host');
  assert.equal(guest.last('welcome')?.role, 'guest');
  send(guest, { t: 'cmd', cmd: { k: 'play' } });
  assert.equal(guest.last('error')?.code, 'not-host');
  assert.equal(room.getPlayback().status, 'stopped');
});

test('wrong host token is rejected', () => {
  const { join } = setup();
  const c = join('evil', { hostToken: 'b'.repeat(32) });
  assert.equal(c.last('error')?.code, 'not-host');
  assert.ok(c.closed);
});

test('protocol version mismatch is rejected', () => {
  const { join } = setup();
  const c = join('old', { v: 1 });
  assert.equal(c.last('error')?.code, 'version');
});

test('play waits for every device to buffer, then schedules a common start', () => {
  const { room, clock, join, send, ready } = setup();
  const host = join('host', { hostToken: TOKEN });
  const g1 = join('g1');
  send(host, { t: 'cmd', cmd: { k: 'play' } });
  assert.equal(room.getPlayback().status, 'preparing');
  assert.equal(room.getPlayback().trackId, 't0');
  ready(host);
  assert.equal(room.getPlayback().status, 'preparing', 'still waiting for g1');
  ready(g1);
  const p = room.getPlayback();
  assert.equal(p.status, 'playing');
  assert.equal(p.startAtServer, clock.now() + START_LEAD_MS);
  assert.equal(g1.last('playback')?.playback.status, 'playing');
});

test('a slow device does not block playback forever', () => {
  const { room, clock, join, send, ready } = setup();
  const host = join('host', { hostToken: TOKEN });
  join('slow');
  send(host, { t: 'cmd', cmd: { k: 'play' } });
  ready(host);
  clock.advance(PREPARE_TIMEOUT_MS + 1);
  assert.equal(room.getPlayback().status, 'playing');
});

test('pause/resume keeps position; seek moves start time', () => {
  const { room, clock, join, send, ready } = setup();
  const host = join('host', { hostToken: TOKEN });
  send(host, { t: 'cmd', cmd: { k: 'play' } });
  ready(host);
  clock.advance(START_LEAD_MS + 10000);
  send(host, { t: 'cmd', cmd: { k: 'pause' } });
  assert.equal(room.getPlayback().status, 'paused');
  assert.equal(room.getPlayback().positionMs, 10000);
  clock.advance(5000);
  send(host, { t: 'cmd', cmd: { k: 'resume' } });
  const p = room.getPlayback();
  assert.equal(p.status, 'playing');
  assert.equal(clock.now() + START_LEAD_MS - p.startAtServer, 10000);
  send(host, { t: 'cmd', cmd: { k: 'seek', positionMs: 60000 } });
  assert.equal(clock.now() + START_LEAD_MS - room.getPlayback().startAtServer, 60000);
});

test('tracks auto-advance and repeat-all wraps; repeat off stops', () => {
  const { room, clock, join, send, ready } = setup({ tracks: 2 });
  const host = join('host', { hostToken: TOKEN });
  send(host, { t: 'cmd', cmd: { k: 'play' } });
  ready(host);
  clock.advance(START_LEAD_MS + 180000 + 200);
  assert.equal(room.getPlayback().trackId, 't1');
  assert.equal(room.getPlayback().status, 'preparing');
  ready(host);
  clock.advance(START_LEAD_MS + 180000 + 200);
  assert.equal(room.getPlayback().trackId, 't0', 'repeat all wraps');
  send(host, { t: 'cmd', cmd: { k: 'settings', settings: { repeat: 'off' } } });
  ready(host);
  send(host, { t: 'cmd', cmd: { k: 'next' } });
  ready(host);
  clock.advance(START_LEAD_MS + 180000 + 200);
  assert.equal(room.getPlayback().status, 'stopped');
});

test('repeat one replays same track; prev restarts after 3s', () => {
  const { room, clock, join, send, ready } = setup();
  const host = join('host', { hostToken: TOKEN });
  send(host, { t: 'cmd', cmd: { k: 'settings', settings: { repeat: 'one' } } });
  send(host, { t: 'cmd', cmd: { k: 'play', trackId: 't1' } });
  ready(host);
  assert.equal(room.getPlayback().nextTrackId, 't1');
  clock.advance(START_LEAD_MS + 180000 + 200);
  assert.equal(room.getPlayback().trackId, 't1');
  ready(host);
  clock.advance(START_LEAD_MS + 5000);
  send(host, { t: 'cmd', cmd: { k: 'prev' } });
  assert.equal(room.getPlayback().trackId, 't1');
  assert.equal(clock.now() + START_LEAD_MS - room.getPlayback().startAtServer, 0);
});

test('free tier caps guests; premium raises the cap', () => {
  const { join, room } = setup();
  join('host', { hostToken: TOKEN });
  for (let i = 0; i < FREE_MAX_GUESTS; i++) assert.equal(join(`g${i}`).last('welcome')?.role, 'guest');
  const extra = join('extra');
  assert.equal(extra.last('error')?.code, 'room-full');
  room.setLicense('PREMIUM');
  assert.equal(join('extra2').last('welcome')?.role, 'guest');
});

test('reconnecting device replaces old socket without counting twice', () => {
  const { join, room } = setup();
  join('host', { hostToken: TOKEN });
  const a = join('g0');
  join('g1');
  join('g2');
  const again = join('g0');
  assert.equal(again.last('welcome')?.role, 'guest');
  assert.equal(a.closed?.reason, 'replaced');
  assert.equal(room.getDevices().filter((d) => d.connected).length, 4);
});

test('locked room admits known devices only; pin is enforced', () => {
  const { join, send, room } = setup();
  const host = join('host', { hostToken: TOKEN });
  const known = join('known');
  room.unregister(known.id);
  send(host, { t: 'cmd', cmd: { k: 'settings', settings: { locked: true } } });
  assert.equal(join('stranger').last('error')?.code, 'room-locked');
  assert.equal(join('known').last('welcome')?.role, 'guest');
  send(host, { t: 'cmd', cmd: { k: 'settings', settings: { locked: false, pin: '4821' } } });
  assert.equal(join('p1').last('error')?.code, 'bad-pin');
  assert.equal(join('p2', { pin: '4821' }).last('welcome')?.role, 'guest');
  send(host, { t: 'cmd', cmd: { k: 'settings', settings: { pin: '12' } } });
  assert.match(host.last('error')?.message ?? '', /PIN/);
});

test('kicked device is disconnected and cannot rejoin', () => {
  const { join, send } = setup();
  const host = join('host', { hostToken: TOKEN });
  const g = join('g');
  send(host, { t: 'cmd', cmd: { k: 'device-kick', deviceId: 'dev-g-xxxxxx' } });
  assert.equal(g.last('kicked')?.t, 'kicked');
  assert.ok(g.closed);
  assert.equal(join('g').last('error')?.code, 'room-locked');
});

test('device mute/volume are pushed to that device', () => {
  const { join, send } = setup();
  const host = join('host', { hostToken: TOKEN });
  const g = join('g');
  send(host, { t: 'cmd', cmd: { k: 'device-volume', deviceId: 'dev-g-xxxxxx', volume: 0.4 } });
  assert.equal(g.last('you')?.volume, 0.4);
  send(host, { t: 'cmd', cmd: { k: 'device-mute', deviceId: 'dev-g-xxxxxx', muted: true } });
  assert.equal(g.last('you')?.muted, true);
});

test('mic frames relay from host to unmuted guests only while live', () => {
  const { join, send, room } = setup();
  const host = join('host', { hostToken: TOKEN });
  const g1 = join('g1');
  const g2 = join('g2');
  const frame = encodeMicFrame(1, 16000, new Int16Array(320));
  room.handleBinary(host.id, frame);
  assert.equal(g1.binary.length, 0, 'not live yet');
  send(host, { t: 'cmd', cmd: { k: 'announce-start', sampleRate: 16000 } });
  assert.equal(g1.last('announcement')?.announcement.live, true);
  send(host, { t: 'cmd', cmd: { k: 'device-mute', deviceId: 'dev-g2-xxxxxx', muted: true } });
  room.handleBinary(host.id, frame);
  room.handleBinary(g1.id, frame); // guests cannot broadcast
  assert.equal(g1.binary.length, 1);
  assert.equal(g2.binary.length, 0);
  assert.equal(host.binary.length, 0, 'host never hears itself');
  g1.buffered = 10 * 1024 * 1024;
  room.handleBinary(host.id, frame);
  assert.equal(g1.binary.length, 1, 'congested client is skipped');
  room.unregister(host.id);
  assert.equal(g1.last('announcement')?.announcement.live, false, 'host leaving ends announcement');
});

test('free tier cannot broadcast HQ mic; premium can', () => {
  const { join, send, room } = setup();
  const host = join('host', { hostToken: TOKEN });
  send(host, { t: 'cmd', cmd: { k: 'announce-start', sampleRate: 48000 } });
  assert.equal(room.getAnnouncement().live, false);
  room.setLicense('PREMIUM');
  send(host, { t: 'cmd', cmd: { k: 'announce-start', sampleRate: 48000 } });
  assert.equal(room.getAnnouncement().live, true);
});

test('queue edits keep the current track stable', () => {
  const { join, send, room, ready } = setup({ tracks: 4 });
  const host = join('host', { hostToken: TOKEN });
  send(host, { t: 'cmd', cmd: { k: 'play', trackId: 't2' } });
  ready(host);
  send(host, { t: 'cmd', cmd: { k: 'queue-move', from: 0, to: 3 } });
  assert.equal(room.getQueue()[room.getQueueIndex()], 't2');
  send(host, { t: 'cmd', cmd: { k: 'queue-remove', index: 0 } });
  assert.equal(room.getQueue()[room.getQueueIndex()], 't2');
  assert.equal(room.getPlayback().status, 'playing');
});

test('removing the playing track moves on to the next one', async () => {
  const { join, send, room, ready } = setup({ tracks: 3 });
  const host = join('host', { hostToken: TOKEN });
  send(host, { t: 'cmd', cmd: { k: 'play', trackId: 't1' } });
  ready(host);
  await room.removeTrack('t1');
  assert.equal(room.getPlayback().trackId, 't2');
  assert.deepEqual(room.getQueue(), ['t0', 't2']);
});

test('duration reported by clients updates library and end timer', async () => {
  const { join, send, room, lib, clock } = setup({ tracks: 2 });
  lib.tracks[0].durationMs = 0;
  const host = join('host', { hostToken: TOKEN });
  send(host, { t: 'cmd', cmd: { k: 'play' } });
  send(host, { t: 'status', ready: true, trackId: 't0', syncErrorMs: 0, rttMs: 1, durationMs: 5000 });
  await new Promise((r) => setImmediate(r));
  assert.equal(lib.tracks[0].durationMs, 5000);
  clock.advance(START_LEAD_MS + 5000 + 200);
  assert.equal(room.getPlayback().trackId, 't1');
});

test('malformed input is handled without throwing', () => {
  const { room, join } = setup();
  const c = join('g');
  room.handleText(c.id, '{not json');
  room.handleText(c.id, 'null');
  room.handleText(c.id, JSON.stringify({ t: 'cmd' }));
  room.handleBinary(c.id, new Uint8Array([1, 2]));
  assert.equal(c.last('error')?.code, 'not-host');
});

test('after dispose, disconnects never restart playback timers (shutdown hang regression)', () => {
  const { room, clock, join, send, ready } = setup({ tracks: 2 });
  const host = join('host', { hostToken: TOKEN });
  const g = join('g');
  send(host, { t: 'cmd', cmd: { k: 'play' } });
  ready(host); // still waiting for g -> room is "preparing"
  assert.equal(room.getPlayback().status, 'preparing');
  room.dispose();
  room.unregister(host.id);
  room.unregister(g.id); // empty room used to count as "everyone ready" and start the next track forever
  assert.equal(room.getPlayback().status, 'preparing');
  assert.equal(clock.pendingCount(), 0, 'no timers may survive dispose');
  clock.advance(60_000);
  assert.equal(clock.pendingCount(), 0);
});
