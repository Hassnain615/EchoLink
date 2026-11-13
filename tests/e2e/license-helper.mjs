import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
// Issues a test Premium key with the development signing key in keys/.
export function issueKey() {
  const pem = readFileSync(new URL('../../keys/license-private.pem', import.meta.url), 'utf8');
  const body = Buffer.from(JSON.stringify({ id: 'E2E', plan: 'premium', holder: 'E2E Test', issuedAt: Date.now(), expiresAt: 0 }));
  const sig = sign(null, body, createPrivateKey(pem));
  return `ELK1.${body.toString('base64url')}.${sig.toString('base64url')}`;
}
