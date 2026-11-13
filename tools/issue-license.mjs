// Issues an EchoLink Premium license key.
//   node tools/issue-license.mjs "Customer Name" [days]     (days omitted = lifetime)
import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
const [holder, days] = process.argv.slice(2);
if (!holder) {
  console.error('Usage: node tools/issue-license.mjs "Customer Name" [days]');
  process.exit(1);
}
const pem = readFileSync(new URL('../keys/license-private.pem', import.meta.url), 'utf8');
const now = Date.now();
const payload = { id: randomUUID(), plan: 'premium', holder, issuedAt: now, expiresAt: days ? now + Number(days) * 86400000 : 0 };
const body = Buffer.from(JSON.stringify(payload));
const key = `ELK1.${body.toString('base64url')}.${sign(null, body, createPrivateKey(pem)).toString('base64url')}`;
console.log(key);
