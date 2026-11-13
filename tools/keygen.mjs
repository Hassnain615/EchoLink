// Creates a new Ed25519 license signing key pair.
// Private key -> keys/license-private.pem (keep secret, never ship it).
// Paste the printed public key into src/server/license.ts and rebuild.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
const out = new URL('../keys/license-private.pem', import.meta.url);
if (existsSync(out) && !process.argv.includes('--force')) {
  console.error('keys/license-private.pem already exists. Re-run with --force to replace it (old licenses stop working).');
  process.exit(1);
}
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
mkdirSync(new URL('../keys/', import.meta.url), { recursive: true });
writeFileSync(out, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
console.log('Private key written to keys/license-private.pem\n\nReplace LICENSE_PUBLIC_KEY_PEM in src/server/license.ts with:\n');
console.log(publicKey.export({ type: 'spki', format: 'pem' }));
