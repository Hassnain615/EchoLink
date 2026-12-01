import type { Clock, Conn, LibraryPort } from '../src/server/room.ts';
import type { ServerMessage, Track } from '../src/shared/protocol.ts';

export class FakeClock implements Clock {
  t = 1000;
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private seq = 0;
  now() {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.push({ at: this.t + ms, fn, id });
    return id;
  }
  clearTimeout(h: unknown) {
    this.timers = this.timers.filter((x) => x.id !== h);
  }
  pendingCount() {
    return this.timers.length;
  }
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = next.at;
      next.fn();
    }
    this.t = end;
  }
}

export class FakeConn implements Conn {
  sent: ServerMessage[] = [];
  binary: Uint8Array[] = [];
  closed: { code: number; reason: string } | null = null;
  buffered = 0;
  constructor(public id: string, public remoteAddress = '192.168.1.20') {}
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  sendBinary(d: Uint8Array) {
    this.binary.push(d);
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
  }
  bufferedAmount() {
    return this.buffered;
  }
  last<T extends ServerMessage['t']>(t: T): Extract<ServerMessage, { t: T }> | undefined {
    for (let i = this.sent.length - 1; i >= 0; i--) if (this.sent[i].t === t) return this.sent[i] as Extract<ServerMessage, { t: T }>;
    return undefined;
  }
}

export class FakeLibrary implements LibraryPort {
  tracks: Track[] = [];
  add(id: string, durationMs = 180000) {
    this.tracks.push({ id, title: id, artist: '', durationMs, size: 1, mime: 'audio/mpeg', addedAt: this.tracks.length });
  }
  list() {
    return [...this.tracks];
  }
  get(id: string) {
    return this.tracks.find((t) => t.id === id);
  }
  async updateDuration(id: string, d: number) {
    const t = this.get(id);
    if (!t || t.durationMs === d) return false;
    t.durationMs = d;
    return true;
  }
  async remove(id: string) {
    const n = this.tracks.length;
    this.tracks = this.tracks.filter((t) => t.id !== id);
    return this.tracks.length !== n;
  }
}
