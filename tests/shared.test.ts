import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { decodeMicFrame, encodeMicFrame, positionAt } from '../src/shared/protocol.ts';
import { encodeQr, qrToSvg } from '../src/shared/qr.ts';
import { issueLicense, verifyLicense } from '../src/server/license.ts';

test('mic frames round-trip and reject garbage', () => {
  const s = new Int16Array([0, 1, -1, 32767, -32768]);
  const f = decodeMicFrame(encodeMicFrame(42, 16000, s));
  assert.ok(f);
  assert.equal(f.seq, 42);
  assert.equal(f.sampleRate, 16000);
  assert.deepEqual([...f.samples], [...s]);
  assert.equal(decodeMicFrame(new Uint8Array([9, 0, 0, 0, 0, 0, 0, 0, 0])), null);
  assert.equal(decodeMicFrame(new Uint8Array(4)), null);
  const bad = encodeMicFrame(1, 1000, s);
  assert.equal(decodeMicFrame(bad), null);
});

test('positionAt', () => {
  const base = { trackId: 'x', epoch: 1, nextTrackId: null };
  assert.equal(positionAt({ ...base, status: 'playing', startAtServer: 1000, positionMs: 0 }, 4000), 3000);
  assert.equal(positionAt({ ...base, status: 'playing', startAtServer: 5000, positionMs: 0 }, 4000), 0);
  assert.equal(positionAt({ ...base, status: 'paused', startAtServer: 0, positionMs: 777 }, 4000), 777);
});

test('QR sizes follow the version table', () => {
  assert.equal(encodeQr('hi').size, 21);
  assert.equal(encodeQr('http://192.168.43.1:7350/?room=ABC123').size, 29);
  assert.match(qrToSvg('x'), /^<svg/);
  assert.throws(() => encodeQr('x'.repeat(2000)));
});

test('licenses verify offline and reject tampering/expiry', () => {
  const kp = generateKeyPairSync('ed25519');
  const pem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pub = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const key = issueLicense(pem, { id: 'L1', plan: 'premium', holder: 'Test', issuedAt: 1, expiresAt: 0 });
  const ok = verifyLicense(key, Date.now(), pub);
  assert.equal(ok.ok, true);
  const parts = key.split('.');
  const forged = Buffer.from(JSON.stringify({ id: 'L1', plan: 'premium', holder: 'Hacker', issuedAt: 1, expiresAt: 0 })).toString('base64url');
  assert.deepEqual(verifyLicense(`${parts[0]}.${forged}.${parts[2]}`, Date.now(), pub), { ok: false, reason: 'bad-signature' });
  assert.deepEqual(verifyLicense(key), { ok: false, reason: 'bad-signature' }, 'a key from another signer is rejected');
  assert.deepEqual(verifyLicense('nope'), { ok: false, reason: 'malformed' });
  const exp = issueLicense(pem, { id: 'L2', plan: 'premium', holder: 'T', issuedAt: 1, expiresAt: 10 });
  assert.deepEqual(verifyLicense(exp, 20, pub), { ok: false, reason: 'expired' });
});
