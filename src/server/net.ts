import os from 'node:os';
import dgram from 'node:dgram';
import { execFile } from 'node:child_process';

const PRIVATE = [/^192\.168\./, /^10\./, /^172\.(1[6-9]|2\d|3[01])\./];
const rank = (ip: string) => {
  const i = PRIVATE.findIndex((r) => r.test(ip));
  return i < 0 ? 9 : i;
};

function fromInterfaces(): string[] {
  try {
    const out: string[] = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list ?? []) {
        if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) out.push(a.address);
      }
    }
    return out;
  } catch {
    // Android 11+ (Termux) can refuse interface enumeration.
    return [];
  }
}

function fromUdpRoute(): Promise<string[]> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const done = (ips: string[]) => {
      try {
        sock.close();
      } catch {
        /* closed */
      }
      resolve(ips);
    };
    sock.on('error', () => done([]));
    try {
      // connect() on UDP sends nothing; it only selects a route.
      sock.connect(53, '10.255.255.255', () => {
        try {
          const a = sock.address().address;
          done(a && a !== '0.0.0.0' ? [a] : []);
        } catch {
          done([]);
        }
      });
    } catch {
      done([]);
    }
    setTimeout(() => done([]), 800);
  });
}

function fromIfconfig(): Promise<string[]> {
  return new Promise((resolve) => {
    execFile('ifconfig', { timeout: 1500 }, (err, stdout) => {
      if (err) return resolve([]);
      const ips = [...stdout.matchAll(/inet (?:addr:)?(\d+\.\d+\.\d+\.\d+)/g)].map((m) => m[1]).filter((ip) => !ip.startsWith('127.'));
      resolve(ips);
    });
  });
}

/** Best-effort list of LAN IPv4 addresses, most likely first. */
export async function lanAddresses(override?: string): Promise<string[]> {
  if (override) return [override];
  let ips = fromInterfaces();
  if (!ips.length) ips = await fromIfconfig();
  if (!ips.length) ips = await fromUdpRoute();
  return [...new Set(ips)].sort((a, b) => rank(a) - rank(b));
}

export function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.');
}
