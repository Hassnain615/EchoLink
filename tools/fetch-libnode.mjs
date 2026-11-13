// Downloads the prebuilt Node.js runtime for Android (nodejs-mobile) into android/app/libnode/.
//   node tools/fetch-libnode.mjs
// Prefers the Capawesome build (16 KB page aligned, needed on newer Android devices) and falls back
// to the official nodejs-mobile release.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SOURCES = [
  { repo: 'capawesome-team/nodejs-mobile', tag: 'v18.20.4-capawesome.3' },
  { repo: 'capawesome-team/nodejs-mobile', tag: 'latest' },
  { repo: 'nodejs-mobile/nodejs-mobile', tag: 'v18.20.4' },
];
const dest = path.resolve('android/app/libnode');
const headers = { 'user-agent': 'echolink-build', accept: 'application/vnd.github+json' };
if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

async function findAsset({ repo, tag }) {
  const url = tag === 'latest' ? `https://api.github.com/repos/${repo}/releases/latest` : `https://api.github.com/repos/${repo}/releases/tags/${tag}`;
  const res = await fetch(url, { headers });
  if (!res.ok) return null;
  const rel = await res.json();
  const asset = (rel.assets ?? []).find((a) => /android/i.test(a.name) && /\.(zip|tar\.gz|tgz)$/i.test(a.name));
  return asset ? { name: asset.name, url: asset.browser_download_url, label: `${repo}@${rel.tag_name}` } : null;
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function extract(file, into) {
  if (/\.zip$/i.test(file)) {
    try {
      execFileSync('unzip', ['-q', '-o', file, '-d', into], { stdio: 'inherit' });
      return;
    } catch {
      /* no unzip: Windows' bsdtar handles zip */
    }
  }
  execFileSync('tar', ['-xf', file, '-C', into], { stdio: 'inherit' });
}

let asset = null;
for (const s of SOURCES) {
  asset = await findAsset(s).catch(() => null);
  if (asset) break;
}
if (!asset) {
  console.error('Could not find a nodejs-mobile Android release. Check your internet connection or GitHub rate limits (set GITHUB_TOKEN).');
  process.exit(1);
}
console.log(`Downloading ${asset.name} from ${asset.label}…`);
const work = mkdtempSync(path.join(tmpdir(), 'libnode-'));
const archive = path.join(work, asset.name);
const res = await fetch(asset.url, { headers: { 'user-agent': headers['user-agent'] } });
if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
const out = path.join(work, 'x');
mkdirSync(out);
extract(archive, out);

const files = walk(out);
const header = files.find((f) => f.replaceAll('\\', '/').endsWith('include/node/node.h'));
const libs = files.filter((f) => path.basename(f) === 'libnode.so');
if (!header || !libs.length) throw new Error('Unexpected archive layout: include/node/node.h or libnode.so not found');

rmSync(dest, { recursive: true, force: true });
mkdirSync(path.join(dest, 'bin'), { recursive: true });
cpSync(path.dirname(path.dirname(header)), path.join(dest, 'include'), { recursive: true });
const known = ['arm64-v8a', 'armeabi-v7a', 'x86_64'];
const abis = [];
for (const lib of libs) {
  const abi = path.basename(path.dirname(lib));
  if (!known.includes(abi)) continue; // x86 (32-bit) is discontinued
  mkdirSync(path.join(dest, 'bin', abi), { recursive: true });
  cpSync(lib, path.join(dest, 'bin', abi, 'libnode.so'));
  abis.push(abi);
}
if (!abis.length) throw new Error('No supported Android CPU types in the archive');
writeFileSync(path.join(dest, 'abis.txt'), abis.join(','));
writeFileSync(path.join(dest, 'SOURCE.txt'), `${asset.label} ${asset.name}\n`);
rmSync(work, { recursive: true, force: true });
console.log(`libnode installed for ${abis.join(', ')} → ${path.relative(process.cwd(), dest)}`);
if (!existsSync(path.join(dest, 'include/node/node.h'))) process.exit(1);
