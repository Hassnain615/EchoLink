import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClockSync } from '../src/client/core/clockSync.ts';
import { correctionFor, HARD_RESYNC_S, MAX_SLEW } from '../src/client/core/player.ts';
import { Resampler, floatToInt16, int16ToFloat, jitterTarget } from '../src/client/core/mic.ts';
import { canShowAds } from '../src/client/core/ads.ts';
import { backoffDelay } from '../src/client/core/connection.ts';

test('clock sync converges on the true offset despite asymmetric delays', () => {
  const trueOffset = 123456.7;
  const c = new ClockSync();
  let local = 1000;
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 30; i++) {
    const up = 2 + rnd() * (i % 5 === 0 ? 80 : 6); // occasional big spikes
    const down = 2 + rnd() * 6;
    const t0 = local;
    const server = t0 + up + trueOffset;
    const t1 = t0 + up + down;
    c.addSample(t0, server, t1);
    local = t1 + 100;
  }
  assert.ok(c.synced);
  assert.ok(Math.abs(c.offset - trueOffset) < 4, `offset error ${c.offset - trueOffset}`);
  assert.ok(c.rtt < 12);
  assert.equal(c.toLocal(c.serverNow(5000)), 5000);
});

test('drift correction policy', () => {
  assert.deepEqual(correctionFor(0.002), { action: 'none', rate: 1 });
  const ahead = correctionFor(0.02);
  assert.equal(ahead.action, 'slew');
  assert.ok(ahead.rate < 1 && ahead.rate >= 1 - MAX_SLEW);
  const behind = correctionFor(-0.02);
  assert.ok(behind.rate > 1 && behind.rate <= 1 + MAX_SLEW);
  assert.equal(correctionFor(HARD_RESYNC_S + 0.001).action, 'resync');
  assert.equal(correctionFor(-0.5).action, 'resync');
});

test('resampler keeps continuity across chunk boundaries', () => {
  const inRate = 48000;
  const outRate = 16000;
  const r = new Resampler(inRate, outRate);
  const total = 128 * 38; // ~100 ms, whole chunks
  const sig = (i: number) => Math.sin((i / inRate) * 2 * Math.PI * 300);
  const out: number[] = [];
  for (let off = 0; off < total; off += 128) {
    const chunk = Float32Array.from({ length: 128 }, (_, k) => sig(off + k));
    out.push(...r.process(chunk));
  }
  assert.ok(Math.abs(out.length - total / 3) <= 2, `got ${out.length}`);
  for (let j = 0; j < out.length; j++) assert.ok(Math.abs(out[j] - sig(j * 3)) < 0.02, `sample ${j}`);
});

test('pcm conversions clip and round-trip', () => {
  const f = Float32Array.from([0, 0.5, -0.5, 1.5, -1.5]);
  const i = floatToInt16(f);
  assert.deepEqual([...i], [0, 16383, -16384, 32767, -32768]);
  const back = int16ToFloat(i);
  assert.ok(Math.abs(back[1] - 0.5) < 0.001);
});

test('jitter buffer target stays between 60 and 250 ms', () => {
  assert.equal(jitterTarget(0), 60);
  assert.equal(jitterTarget(20), 90);
  assert.equal(jitterTarget(1000), 250);
});

test('ads never show during playback, startup, announcements, or on premium', () => {
  const free = { tier: 'free' as const, announcementLive: false };
  assert.equal(canShowAds({ ...free, playback: 'stopped' }), true);
  assert.equal(canShowAds({ ...free, playback: 'paused' }), true);
  assert.equal(canShowAds({ ...free, playback: 'playing' }), false);
  assert.equal(canShowAds({ ...free, playback: 'preparing' }), false);
  assert.equal(canShowAds({ ...free, playback: 'paused', announcementLive: true }), false);
  assert.equal(canShowAds({ tier: 'premium', playback: 'stopped', announcementLive: false }), false);
});

test('reconnect backoff grows and is capped', () => {
  const mid = () => 0.5;
  assert.equal(backoffDelay(0, mid), 400);
  assert.equal(backoffDelay(1, mid), 800);
  assert.equal(backoffDelay(10, mid), 8000);
  assert.ok(backoffDelay(3, () => 0) >= 2400 && backoffDelay(3, () => 1) <= 4000);
});
