import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { startApp } from './app.js';
import { encodeQr } from '../shared/qr.js';

const HELP = `EchoLink Host Engine

Usage: node echolink.mjs [options]

  --port <n>            Port to listen on (default 7350)
  --data <dir>          Where music and room state are stored (default ~/.echolink)
  --ip <address>        Advertise this LAN address in the QR code (auto-detected otherwise)
  --license <key>       Activate EchoLink Premium
  --ad-endpoint <url>   Ad server URL for the free tier (optional, see README)
  --quiet               Only print errors
  --ip-file <path>      Read LAN addresses from this file (used by the Android app)
  --embedded            Running inside the Android app: never exit the process
  -h, --help            Show this help
`;

function parseArgs(argv: string[]) {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--embedded') out.embedded = true;
    else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      out[k] = v ?? argv[++i] ?? '';
    }
  }
  return out;
}

function terminalQr(text: string): string {
  const { size, modules } = encodeQr(text);
  const m = 2;
  const dark = (x: number, y: number) => x >= 0 && y >= 0 && x < size && y < size && modules[y][x];
  const lines: string[] = [];
  // Two QR rows per text line; light-on-dark terminals invert, so draw light modules.
  for (let y = -m; y < size + m; y += 2) {
    let line = '';
    for (let x = -m; x < size + m; x++) {
      const top = !dark(x, y);
      const bottom = !dark(x, y + 1);
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

const args = parseArgs(process.argv.slice(2));
// Inside the Android app, process.exit() would kill the whole app.
const embedded = !!args.embedded;
if (embedded) {
  process.on('uncaughtException', (err) => console.error('[echolink] uncaught:', err));
  process.on('unhandledRejection', (err) => console.error('[echolink] unhandled:', err));
}

async function main() {
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  const port = Number(args.port ?? process.env.ECHOLINK_PORT ?? 7350);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port "${args.port}"`);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const quiet = !!args.quiet;
  const app = await startApp({
    port,
    dataDir: path.resolve(String(args.data ?? process.env.ECHOLINK_DATA ?? path.join(os.homedir(), '.echolink'))),
    publicDir: path.join(here, 'public'),
    ipOverride: typeof args.ip === 'string' && args.ip ? args.ip : undefined,
    ipFile: typeof args['ip-file'] === 'string' && args['ip-file'] ? (args['ip-file'] as string) : undefined,
    licenseKey: typeof args.license === 'string' && args.license ? args.license : undefined,
    adEndpoint: typeof args['ad-endpoint'] === 'string' ? (args['ad-endpoint'] as string) : undefined,
    log: quiet ? undefined : (msg) => console.log(`[${new Date().toLocaleTimeString()}] ${msg}`),
  });

  const join = app.joinUrls[0];
  console.log('\n  EchoLink is running.\n');
  console.log(`  1. On THIS phone, open:   http://localhost:${app.port}/host`);
  if (join) {
    console.log(`  2. Guests scan the QR or open:  ${join}\n`);
    console.log(terminalQr(join));
  } else {
    console.log('  2. Could not detect a Wi-Fi/hotspot address. Turn on Wi-Fi or your hotspot,');
    console.log('     or restart with --ip <your-phone-ip>.');
  }
  console.log(`\n  Plan: ${app.room.getTier() === 'premium' ? 'Premium' : 'Free'}   Room: ${app.room.roomId}   Press Ctrl+C to stop.\n`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log('\nStopping EchoLink…');
    await app.close();
    process.exit(0);
  };
  if (!embedded) {
    process.on('SIGINT', () => void stop());
    process.on('SIGTERM', () => void stop());
  }
}

main().catch((err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') console.error(`Port is already in use. Is EchoLink already running? Try --port 7351.`);
  else console.error(err.message || err);
  if (!embedded) process.exit(1);
});
