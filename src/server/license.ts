import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

// Public half of the EchoLink license signing key. Licenses are verified
// fully offline, so Premium works on a hotspot with no internet.
// Replace with your own key (tools/keygen.mjs) before publishing.
export const LICENSE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAfLJ3vp6OyEJvV1zDONn+9kEBhUlBW5K0t0exY2aSSxg=
-----END PUBLIC KEY-----`;

export interface LicensePayload {
  id: string;
  plan: 'premium';
  holder: string;
  issuedAt: number;
  /** 0 = lifetime */
  expiresAt: number;
}

export type LicenseResult =
  | { ok: true; payload: LicensePayload }
  | { ok: false; reason: 'malformed' | 'bad-signature' | 'expired' };

const PREFIX = 'ELK1';

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export function issueLicense(privateKeyPem: string, payload: LicensePayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const sig = sign(null, body, createPrivateKey(privateKeyPem));
  return `${PREFIX}.${b64url(body)}.${b64url(sig)}`;
}

export function verifyLicense(key: string, now = Date.now(), publicKeyPem = LICENSE_PUBLIC_KEY_PEM): LicenseResult {
  const parts = key.trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, reason: 'malformed' };
  let body: Buffer;
  let sig: Buffer;
  let payload: LicensePayload;
  try {
    body = fromB64url(parts[1]);
    sig = fromB64url(parts[2]);
    payload = JSON.parse(body.toString('utf8')) as LicensePayload;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!payload || payload.plan !== 'premium' || typeof payload.id !== 'string') return { ok: false, reason: 'malformed' };
  let valid = false;
  try {
    valid = verify(null, body, createPublicKey(publicKeyPem), sig);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'bad-signature' };
  if (payload.expiresAt && payload.expiresAt < now) return { ok: false, reason: 'expired' };
  return { ok: true, payload };
}
