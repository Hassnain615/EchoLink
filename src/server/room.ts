import { randomBytes } from 'node:crypto';
import {
  FREE_MAX_GUESTS,
  MIC_RATE_FREE,
  MIC_RATE_PREMIUM,
  PREMIUM_MAX_GUESTS,
  PROTOCOL_VERSION,
  decodeMicFrame,
  positionAt,
  type AnnouncementState,
  type ClientMessage,
  type DeviceInfo,
  type ErrorCode,
  type HostCommand,
  type PlaybackState,
  type RoomSettings,
  type RoomSnapshot,
  type ServerMessage,
  type Tier,
  type Track,
} from '../shared/protocol.js';

export interface Conn {
  readonly id: string;
  readonly remoteAddress: string;
  send(data: string): void;
  sendBinary(data: Uint8Array): void;
  close(code: number, reason: string): void;
  bufferedAmount(): number;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LibraryPort {
  list(): Track[];
  get(id: string): Track | undefined;
  updateDuration(id: string, durationMs: number): Promise<boolean>;
  remove(id: string): Promise<boolean>;
}

export interface PersistedRoom {
  roomId: string;
  settings: RoomSettings;
  queue: string[];
  queueIndex: number;
  licenseKey: string;
  devices: Array<Pick<DeviceInfo, 'id' | 'name' | 'volume' | 'muted'>>;
}

export interface RoomOptions {
  clock: Clock;
  library: LibraryPort;
  hostToken: string;
  tierFor: (licenseKey: string) => Tier;
  persisted?: Partial<PersistedRoom>;
  onPersist?: (state: PersistedRoom) => void;
  joinUrls?: () => string[];
  log?: (msg: string) => void;
}

/** Lead time so every device can schedule the same start instant. */
export const START_LEAD_MS = 450;
/** How long a track waits for every device to buffer before starting anyway. */
export const PREPARE_TIMEOUT_MS = 6000;
/** Disconnected devices stay listed (for auto-reconnect) this long. */
export const DEVICE_GRACE_MS = 5 * 60 * 1000;
const MIC_BACKPRESSURE_BYTES = 192 * 1024;
const MAX_NAME = 32;

interface Session {
  conn: Conn;
  deviceId: string;
  role: 'host' | 'guest';
}

const cleanName = (s: unknown, fallback: string) =>
  (typeof s === 'string' ? s : '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, MAX_NAME) || fallback;

export class Room {
  readonly roomId: string;
  private settings: RoomSettings;
  private queue: string[];
  private queueIndex: number;
  private licenseKey: string;
  private tier: Tier;
  private playback: PlaybackState = { status: 'stopped', trackId: null, startAtServer: 0, positionMs: 0, epoch: 0, nextTrackId: null };
  private announcement: AnnouncementState = { live: false, sampleRate: MIC_RATE_FREE, startedAt: 0 };
  private devices = new Map<string, DeviceInfo>();
  private sessions = new Map<string, Session>(); // by conn id
  private pending = new Set<string>(); // conn ids awaiting hello
  private banned = new Set<string>();
  private hostConnId: string | null = null;
  private endTimer: unknown = null;
  private prepareTimer: unknown = null;
  private devicesDirty = false;
  private devicesTimer: unknown = null;
  private pruneTimer: unknown = null;
  private helloTimers = new Map<string, unknown>();
  /** Set by dispose(): after shutdown no timer may be armed again. */
  private disposed = false;
  private readonly o: RoomOptions;

  constructor(o: RoomOptions) {
    this.o = o;
    const p = o.persisted ?? {};
    this.roomId = p.roomId ?? randomBytes(3).toString('hex').toUpperCase();
    this.settings = {
      name: 'EchoLink Party',
      locked: false,
      pin: '',
      shuffle: false,
      repeat: 'all',
      ...(p.settings ?? {}),
    };
    const known = new Set(o.library.list().map((t) => t.id));
    this.queue = (p.queue ?? []).filter((id) => known.has(id));
    this.queueIndex = Math.min(Math.max(0, p.queueIndex ?? 0), Math.max(0, this.queue.length - 1));
    this.licenseKey = p.licenseKey ?? '';
    this.tier = o.tierFor(this.licenseKey);
    for (const d of p.devices ?? []) {
      this.devices.set(d.id, {
        id: d.id, name: d.name, role: 'guest', platform: '', connected: false, muted: !!d.muted,
        volume: typeof d.volume === 'number' ? d.volume : 1, rttMs: 0, syncErrorMs: 0, ready: false, joinedAt: 0, lastSeen: o.clock.now(),
      });
    }
    this.playback.trackId = this.queue[this.queueIndex] ?? null;
    this.playback.nextTrackId = this.computeNext();
    this.schedulePrune();
  }

  // ------------------------------------------------------------------ info
  get maxGuests(): number {
    return this.tier === 'premium' ? PREMIUM_MAX_GUESTS : FREE_MAX_GUESTS;
  }
  getTier(): Tier {
    return this.tier;
  }
  getPlayback(): PlaybackState {
    return { ...this.playback };
  }
  getQueue(): string[] {
    return [...this.queue];
  }
  getQueueIndex(): number {
    return this.queueIndex;
  }
  getDevices(): DeviceInfo[] {
    return [...this.devices.values()].sort((a, b) => (a.role === b.role ? a.joinedAt - b.joinedAt : a.role === 'host' ? -1 : 1));
  }
  getAnnouncement(): AnnouncementState {
    return { ...this.announcement };
  }
  getSettings(): RoomSettings {
    return { ...this.settings };
  }

  snapshot(): RoomSnapshot {
    return {
      roomId: this.roomId,
      settings: this.getSettings(),
      tier: this.tier,
      maxGuests: this.maxGuests,
      library: this.o.library.list(),
      queue: this.getQueue(),
      queueIndex: this.queueIndex,
      playback: this.getPlayback(),
      devices: this.getDevices(),
      announcement: this.getAnnouncement(),
      joinUrls: this.o.joinUrls?.() ?? [],
    };
  }

  private connectedGuests(excludeDevice?: string): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.role === 'guest' && s.deviceId !== excludeDevice) n++;
    return n;
  }

  // ------------------------------------------------------------- licensing
  /** Returns the resulting tier. Empty key downgrades to free. */
  setLicense(key: string): Tier {
    this.licenseKey = key.trim();
    this.tier = this.o.tierFor(this.licenseKey);
    if (this.tier === 'free' && this.announcement.live && this.announcement.sampleRate > MIC_RATE_FREE) this.stopAnnouncement();
    this.persist();
    this.broadcast({ t: 'snapshot', snapshot: this.snapshot() });
    return this.tier;
  }

  // ------------------------------------------------------------ connection
  attach(conn: Conn): void {
    if (this.disposed) return conn.close(1001, 'shutting down');
    this.pending.add(conn.id);
    // A socket that never says hello is dropped.
    const h = this.o.clock.setTimeout(() => {
      this.helloTimers.delete(conn.id);
      if (this.pending.has(conn.id)) {
        this.pending.delete(conn.id);
        conn.close(4000, 'hello timeout');
      }
    }, 10000);
    this.helloTimers.set(conn.id, h);
  }

  private clearHelloTimer(connId: string): void {
    const h = this.helloTimers.get(connId);
    if (h !== undefined) this.o.clock.clearTimeout(h);
    this.helloTimers.delete(connId);
  }

  detach(connId: string): void {
    this.pending.delete(connId);
    this.clearHelloTimer(connId);
    const s = this.sessions.get(connId);
    if (!s) return;
    this.sessions.delete(connId);
    const d = this.devices.get(s.deviceId);
    // Only mark offline if no newer session took over this device.
    const stillConnected = [...this.sessions.values()].some((x) => x.deviceId === s.deviceId);
    if (d && !stillConnected) {
      d.connected = false;
      d.ready = false;
      d.lastSeen = this.o.clock.now();
    }
    if (this.hostConnId === connId) {
      this.hostConnId = null;
      if (this.announcement.live) this.stopAnnouncement();
    }
    this.o.log?.(`${s.role} ${d?.name ?? s.deviceId} disconnected`);
    this.markDevicesDirty();
    this.checkPrepared();
  }

  handleText(connId: string, raw: string): void {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      return this.sendTo(connId, { t: 'error', code: 'bad-request', message: 'Malformed message' });
    }
    if (!msg || typeof msg !== 'object' || typeof (msg as { t?: unknown }).t !== 'string') return;

    if (msg.t === 'hello') return this.onHello(connId, msg);
    const s = this.sessions.get(connId);
    if (!s) return; // must hello first
    switch (msg.t) {
      case 'ping':
        s.conn.send(JSON.stringify({ t: 'pong', c: msg.c, s: this.o.clock.now() } satisfies ServerMessage));
        return;
      case 'status':
        return this.onStatus(s, msg);
      case 'cmd':
        if (s.role !== 'host') return this.sendTo(connId, { t: 'error', code: 'not-host', message: 'Only the host can control playback' });
        try {
          this.command(msg.cmd);
        } catch (err) {
          this.sendTo(connId, { t: 'error', code: 'bad-request', message: (err as Error).message });
        }
        return;
    }
  }

  handleBinary(connId: string, data: Uint8Array): void {
    if (connId !== this.hostConnId || !this.announcement.live) return;
    const frame = decodeMicFrame(data);
    if (!frame || frame.sampleRate !== this.announcement.sampleRate) return;
    for (const s of this.sessions.values()) {
      if (s.conn.id === connId) continue;
      const d = this.devices.get(s.deviceId);
      if (d?.muted) continue;
      if (s.conn.bufferedAmount() > MIC_BACKPRESSURE_BYTES) continue; // drop rather than build latency
      s.conn.sendBinary(data);
    }
  }

  private reject(conn: Conn, code: ErrorCode, message: string, closeCode = 4001) {
    conn.send(JSON.stringify({ t: 'error', code, message } satisfies ServerMessage));
    conn.close(closeCode, code);
  }

  private onHello(connId: string, msg: Extract<ClientMessage, { t: 'hello' }>): void {
    if (!this.pending.has(connId)) return;
    this.clearHelloTimer(connId);
    const session = this.findPendingConn(connId);
    if (!session) return;
    this.pending.delete(connId);
    const conn = session;
    if (msg.v !== PROTOCOL_VERSION) return this.reject(conn, 'version', 'This page is out of date. Reload to update EchoLink.', 4002);
    const deviceId = typeof msg.deviceId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(msg.deviceId) ? msg.deviceId : '';
    if (!deviceId) return this.reject(conn, 'bad-request', 'Invalid device id');
    const isHost = !!msg.hostToken && msg.hostToken === this.o.hostToken;
    if (msg.hostToken && !isHost) return this.reject(conn, 'not-host', 'Host key is not valid for this room');

    const existing = this.devices.get(deviceId);
    if (!isHost) {
      if (this.banned.has(deviceId)) return this.reject(conn, 'room-locked', 'The host removed this device from the room.', 4003);
      if (this.settings.pin && msg.pin !== this.settings.pin) return this.reject(conn, 'bad-pin', 'Wrong room PIN', 4004);
      if (this.settings.locked && !existing) return this.reject(conn, 'room-locked', 'The host has locked this room', 4003);
      if (this.connectedGuests(deviceId) >= this.maxGuests)
        return this.reject(conn, 'room-full', this.tier === 'free'
          ? `Room is full. Free rooms allow ${FREE_MAX_GUESTS} guests; Premium allows ${PREMIUM_MAX_GUESTS}.`
          : `Room is full (${PREMIUM_MAX_GUESTS} guests).`, 4005);
    }

    // Replace any older socket for this device (reconnect, page reload).
    for (const [cid, s] of this.sessions) {
      if (s.deviceId === deviceId) {
        this.sessions.delete(cid);
        if (this.hostConnId === cid) this.hostConnId = null;
        s.conn.close(4006, 'replaced');
      }
    }
    if (isHost && this.hostConnId) {
      const old = this.sessions.get(this.hostConnId);
      this.sessions.delete(this.hostConnId);
      old?.conn.close(4006, 'replaced');
    }

    const now = this.o.clock.now();
    const device: DeviceInfo = existing ?? {
      id: deviceId, name: '', role: 'guest', platform: '', connected: true, muted: false, volume: 1,
      rttMs: 0, syncErrorMs: 0, ready: false, joinedAt: now, lastSeen: now,
    };
    device.name = cleanName(msg.name, isHost ? 'Host' : 'Guest');
    device.platform = cleanName(msg.platform, '');
    device.role = isHost ? 'host' : 'guest';
    device.connected = true;
    device.ready = false;
    device.lastSeen = now;
    if (!device.joinedAt) device.joinedAt = now;
    this.devices.set(deviceId, device);
    this.sessions.set(connId, { conn, deviceId, role: device.role });
    if (isHost) this.hostConnId = connId;
    this.o.log?.(`${device.role} "${device.name}" joined (${conn.remoteAddress})`);

    conn.send(JSON.stringify({ t: 'welcome', deviceId, role: device.role, snapshot: this.snapshot(), serverTime: now } satisfies ServerMessage));
    conn.send(JSON.stringify({ t: 'you', muted: device.muted, volume: device.volume, name: device.name } satisfies ServerMessage));
    this.markDevicesDirty();
    this.persist();
  }

  private pendingConns = new Map<string, Conn>();
  /** The transport registers conns here before attach so hello can find them. */
  register(conn: Conn): void {
    this.pendingConns.set(conn.id, conn);
    this.attach(conn);
  }
  unregister(connId: string): void {
    this.pendingConns.delete(connId);
    this.detach(connId);
  }
  private findPendingConn(connId: string): Conn | undefined {
    return this.pendingConns.get(connId);
  }

  private onStatus(s: Session, msg: Extract<ClientMessage, { t: 'status' }>): void {
    const d = this.devices.get(s.deviceId);
    if (!d) return;
    const ready = !!msg.ready && msg.trackId === this.playback.trackId;
    const changed = d.ready !== ready || Math.abs(d.syncErrorMs - (msg.syncErrorMs || 0)) >= 2 || Math.abs(d.rttMs - (msg.rttMs || 0)) >= 2;
    d.ready = ready;
    d.syncErrorMs = Number.isFinite(msg.syncErrorMs) ? Math.round(msg.syncErrorMs) : 0;
    d.rttMs = Number.isFinite(msg.rttMs) ? Math.round(msg.rttMs) : 0;
    d.lastSeen = this.o.clock.now();
    if (msg.trackId && msg.durationMs && msg.durationMs > 0) {
      void this.o.library.updateDuration(msg.trackId, msg.durationMs).then((upd) => {
        if (upd) {
          this.broadcastLibrary();
          if (msg.trackId === this.playback.trackId && this.playback.status === 'playing') this.armEndTimer();
        }
      });
    }
    if (changed) this.markDevicesDirty();
    this.checkPrepared();
  }

  // --------------------------------------------------------------- commands
  command(cmd: HostCommand): void {
    switch (cmd.k) {
      case 'play': return this.play(cmd.trackId);
      case 'pause': return this.pause();
      case 'resume': return this.resume();
      case 'stop': return this.stop();
      case 'seek': return this.seek(cmd.positionMs);
      case 'next': return this.next(false);
      case 'prev': return this.prev();
      case 'queue-set': return this.setQueue(cmd.queue);
      case 'queue-add': return this.queueAdd(cmd.trackId);
      case 'queue-remove': return this.queueRemove(cmd.index);
      case 'queue-move': return this.queueMove(cmd.from, cmd.to);
      case 'track-remove': void this.removeTrack(cmd.trackId); return;
      case 'device-kick': return this.kick(cmd.deviceId);
      case 'device-mute': return this.updateDevice(cmd.deviceId, { muted: !!cmd.muted });
      case 'device-volume': return this.updateDevice(cmd.deviceId, { volume: Math.min(1, Math.max(0, Number(cmd.volume) || 0)) });
      case 'device-rename': return this.updateDevice(cmd.deviceId, { name: cleanName(cmd.name, 'Guest') });
      case 'settings': return this.updateSettings(cmd.settings);
      case 'announce-start': return this.startAnnouncement(cmd.sampleRate);
      case 'announce-stop': return this.stopAnnouncement();
      default: throw new Error('Unknown command');
    }
  }

  play(trackId?: string): void {
    if (trackId) {
      if (!this.o.library.get(trackId)) throw new Error('That track is no longer in the library');
      if (!this.queue.length) this.queue = this.o.library.list().map((t) => t.id);
      let idx = this.queue.indexOf(trackId);
      if (idx < 0) {
        idx = this.queue.length ? this.queueIndex + 1 : 0;
        this.queue.splice(idx, 0, trackId);
      }
      this.queueIndex = idx;
      return this.startTrack(0);
    }
    if (this.playback.status === 'paused') return this.resume();
    if (this.playback.status === 'playing' || this.playback.status === 'preparing') return;
    if (!this.queue.length) {
      const lib = this.o.library.list();
      if (!lib.length) throw new Error('Add music to the library first');
      this.queue = lib.map((t) => t.id);
      if (this.settings.shuffle) this.shuffleUpcoming(-1);
      this.queueIndex = 0;
    }
    this.startTrack(0);
  }

  private startTrack(positionMs: number): void {
    if (this.disposed) return;
    const trackId = this.queue[this.queueIndex] ?? null;
    if (!trackId) return this.stop();
    this.clearTimers();
    for (const d of this.devices.values()) d.ready = false;
    this.playback = {
      status: 'preparing', trackId, startAtServer: 0, positionMs: Math.max(0, positionMs),
      epoch: this.playback.epoch + 1, nextTrackId: this.computeNext(),
    };
    this.broadcastPlayback();
    this.markDevicesDirty();
    this.prepareTimer = this.o.clock.setTimeout(() => {
      this.prepareTimer = null;
      if (this.playback.status === 'preparing') this.go();
    }, PREPARE_TIMEOUT_MS);
    this.persist();
    this.checkPrepared();
  }

  private checkPrepared(): void {
    if (this.disposed) return;
    if (this.playback.status !== 'preparing') return;
    const live = [...this.sessions.values()].map((s) => this.devices.get(s.deviceId)).filter((d): d is DeviceInfo => !!d && !d.muted);
    if (live.every((d) => d.ready)) this.go();
  }

  private go(): void {
    if (this.disposed) return;
    if (this.prepareTimer) this.o.clock.clearTimeout(this.prepareTimer);
    this.prepareTimer = null;
    const now = this.o.clock.now();
    this.playback = {
      ...this.playback, status: 'playing', startAtServer: now + START_LEAD_MS - this.playback.positionMs,
      epoch: this.playback.epoch + 1,
    };
    this.armEndTimer();
    this.broadcastPlayback();
  }

  private armEndTimer(): void {
    if (this.disposed) return;
    if (this.endTimer) this.o.clock.clearTimeout(this.endTimer);
    this.endTimer = null;
    const t = this.playback.trackId ? this.o.library.get(this.playback.trackId) : undefined;
    if (!t || !t.durationMs || this.playback.status !== 'playing') return;
    const remaining = this.playback.startAtServer + t.durationMs - this.o.clock.now();
    const epoch = this.playback.epoch;
    this.endTimer = this.o.clock.setTimeout(() => {
      this.endTimer = null;
      if (this.playback.epoch === epoch && this.playback.status === 'playing') this.next(true);
    }, Math.max(0, remaining) + 120);
  }

  pause(): void {
    if (this.playback.status !== 'playing' && this.playback.status !== 'preparing') return;
    const pos = this.playback.status === 'playing' ? positionAt(this.playback, this.o.clock.now()) : this.playback.positionMs;
    this.clearTimers();
    this.playback = { ...this.playback, status: 'paused', positionMs: Math.round(pos), epoch: this.playback.epoch + 1 };
    this.broadcastPlayback();
  }

  resume(): void {
    if (this.playback.status !== 'paused' || !this.playback.trackId) return this.play();
    const now = this.o.clock.now();
    this.playback = { ...this.playback, status: 'playing', startAtServer: now + START_LEAD_MS - this.playback.positionMs, epoch: this.playback.epoch + 1 };
    this.armEndTimer();
    this.broadcastPlayback();
  }

  stop(): void {
    this.clearTimers();
    this.playback = {
      status: 'stopped', trackId: this.queue[this.queueIndex] ?? null, startAtServer: 0, positionMs: 0,
      epoch: this.playback.epoch + 1, nextTrackId: this.computeNext(),
    };
    this.broadcastPlayback();
  }

  seek(positionMs: number): void {
    const t = this.playback.trackId ? this.o.library.get(this.playback.trackId) : undefined;
    let pos = Math.max(0, Number(positionMs) || 0);
    if (t?.durationMs) pos = Math.min(pos, Math.max(0, t.durationMs - 250));
    if (this.playback.status === 'playing') {
      this.playback = { ...this.playback, startAtServer: this.o.clock.now() + START_LEAD_MS - pos, epoch: this.playback.epoch + 1 };
      this.armEndTimer();
    } else if (this.playback.status === 'paused' || this.playback.status === 'preparing') {
      this.playback = { ...this.playback, positionMs: pos, epoch: this.playback.epoch + 1 };
    } else return;
    this.broadcastPlayback();
  }

  next(auto: boolean): void {
    if (!this.queue.length) return this.stop();
    if (auto && this.settings.repeat === 'one') return this.startTrack(0);
    let idx = this.queueIndex + 1;
    if (idx >= this.queue.length) {
      if (this.settings.repeat === 'off' && auto) {
        this.queueIndex = 0;
        return this.stop();
      }
      idx = 0;
      if (this.settings.shuffle) this.shuffleUpcoming(-1);
    }
    this.queueIndex = idx;
    this.startTrack(0);
  }

  prev(): void {
    if (!this.queue.length) return;
    const pos = positionAt(this.playback, this.o.clock.now());
    if ((this.playback.status === 'playing' || this.playback.status === 'paused') && pos > 3000) return this.seek(0);
    this.queueIndex = (this.queueIndex - 1 + this.queue.length) % this.queue.length;
    this.startTrack(0);
  }

  private computeNext(): string | null {
    if (!this.queue.length) return null;
    if (this.settings.repeat === 'one') return this.queue[this.queueIndex] ?? null;
    const n = this.queueIndex + 1;
    if (n < this.queue.length) return this.queue[n];
    return this.settings.repeat === 'all' ? this.queue[0] : null;
  }

  private shuffleUpcoming(fromIndex: number): void {
    const head = this.queue.slice(0, fromIndex + 1);
    const tail = this.queue.slice(fromIndex + 1);
    for (let i = tail.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [tail[i], tail[j]] = [tail[j], tail[i]];
    }
    this.queue = head.concat(tail);
  }

  private currentId(): string | null {
    return this.queue[this.queueIndex] ?? null;
  }

  private afterQueueChange(prevCurrent: string | null): void {
    // keep the playing track pointer stable when the queue is edited
    if (prevCurrent) {
      const idx = this.queue.indexOf(prevCurrent);
      if (idx >= 0) this.queueIndex = idx;
      else if (this.playback.status !== 'stopped' && prevCurrent === this.playback.trackId) {
        this.queueIndex = Math.min(this.queueIndex, Math.max(0, this.queue.length - 1));
        if (this.queue.length) this.startTrack(0);
        else this.stop();
      }
    }
    this.queueIndex = Math.min(Math.max(0, this.queueIndex), Math.max(0, this.queue.length - 1));
    this.playback.nextTrackId = this.computeNext();
    if (this.playback.status === 'stopped') this.playback.trackId = this.currentId();
    this.broadcastLibrary();
    this.broadcastPlayback();
    this.persist();
  }

  setQueue(ids: string[]): void {
    const prev = this.currentId();
    this.queue = ids.filter((id) => !!this.o.library.get(id));
    this.afterQueueChange(prev);
  }

  queueAdd(trackId: string): void {
    if (!this.o.library.get(trackId)) throw new Error('Track not found');
    const prev = this.currentId();
    this.queue.push(trackId);
    this.afterQueueChange(prev);
  }

  queueRemove(index: number): void {
    if (index < 0 || index >= this.queue.length) return;
    const prev = this.currentId();
    if (index < this.queueIndex) this.queueIndex--;
    this.queue.splice(index, 1);
    this.afterQueueChange(prev);
  }

  queueMove(from: number, to: number): void {
    if (from < 0 || from >= this.queue.length || to < 0 || to >= this.queue.length || from === to) return;
    const prev = this.currentId();
    const [item] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, item);
    this.afterQueueChange(prev);
  }

  async removeTrack(trackId: string): Promise<void> {
    const prev = this.currentId();
    let removedBefore = 0;
    this.queue = this.queue.filter((id, i) => {
      if (id !== trackId) return true;
      if (i < this.queueIndex) removedBefore++;
      return false;
    });
    this.queueIndex -= removedBefore;
    await this.o.library.remove(trackId);
    this.afterQueueChange(prev);
  }

  /** Called after an HTTP upload adds a track. */
  trackAdded(trackId: string): void {
    const prev = this.currentId();
    if (!this.queue.includes(trackId)) this.queue.push(trackId);
    this.afterQueueChange(prev);
  }

  kick(deviceId: string): void {
    const d = this.devices.get(deviceId);
    if (!d || d.role === 'host') return;
    this.banned.add(deviceId);
    for (const [cid, s] of this.sessions) {
      if (s.deviceId === deviceId) {
        s.conn.send(JSON.stringify({ t: 'kicked', reason: 'The host removed you from the room.' } satisfies ServerMessage));
        this.sessions.delete(cid);
        s.conn.close(4003, 'kicked');
      }
    }
    this.devices.delete(deviceId);
    this.markDevicesDirty();
    this.persist();
    this.checkPrepared();
  }

  private updateDevice(deviceId: string, patch: Partial<Pick<DeviceInfo, 'muted' | 'volume' | 'name'>>): void {
    const d = this.devices.get(deviceId);
    if (!d) throw new Error('Device not found');
    Object.assign(d, patch);
    for (const s of this.sessions.values())
      if (s.deviceId === deviceId) s.conn.send(JSON.stringify({ t: 'you', muted: d.muted, volume: d.volume, name: d.name } satisfies ServerMessage));
    this.markDevicesDirty(true);
    this.persist();
    this.checkPrepared();
  }

  private updateSettings(patch: Partial<RoomSettings>): void {
    const s = this.settings;
    if (typeof patch.name === 'string') s.name = cleanName(patch.name, 'EchoLink Party');
    if (typeof patch.locked === 'boolean') s.locked = patch.locked;
    if (typeof patch.pin === 'string') {
      if (patch.pin !== '' && !/^\d{4,8}$/.test(patch.pin)) throw new Error('PIN must be 4–8 digits');
      s.pin = patch.pin;
    }
    if (typeof patch.shuffle === 'boolean' && patch.shuffle !== s.shuffle) {
      s.shuffle = patch.shuffle;
      if (s.shuffle) {
        const prev = this.currentId();
        this.shuffleUpcoming(this.queueIndex);
        this.afterQueueChange(prev);
      }
    }
    if (patch.repeat === 'off' || patch.repeat === 'all' || patch.repeat === 'one') s.repeat = patch.repeat;
    this.playback.nextTrackId = this.computeNext();
    this.persist();
    this.broadcast({ t: 'snapshot', snapshot: this.snapshot() });
  }

  private startAnnouncement(sampleRate: number): void {
    const allowed = this.tier === 'premium' ? [MIC_RATE_FREE, 24000, MIC_RATE_PREMIUM] : [MIC_RATE_FREE];
    if (!allowed.includes(sampleRate)) throw new Error(this.tier === 'free' ? 'Free rooms broadcast announcements at 16 kHz' : 'Unsupported microphone sample rate');
    this.announcement = { live: true, sampleRate, startedAt: this.o.clock.now() };
    this.broadcast({ t: 'announcement', announcement: this.getAnnouncement() });
  }

  private stopAnnouncement(): void {
    if (!this.announcement.live) return;
    this.announcement = { ...this.announcement, live: false };
    this.broadcast({ t: 'announcement', announcement: this.getAnnouncement() });
  }

  // ------------------------------------------------------------- broadcast
  private sendTo(connId: string, msg: ServerMessage): void {
    const s = this.sessions.get(connId);
    const conn = s?.conn ?? this.pendingConns.get(connId);
    conn?.send(JSON.stringify(msg));
  }

  broadcast(msg: ServerMessage): void {
    const data = JSON.stringify(msg);
    for (const s of this.sessions.values()) s.conn.send(data);
  }

  private broadcastPlayback(): void {
    this.broadcast({ t: 'playback', playback: this.getPlayback(), queueIndex: this.queueIndex });
  }

  broadcastLibrary(): void {
    this.broadcast({ t: 'library', library: this.o.library.list(), queue: this.getQueue(), queueIndex: this.queueIndex });
  }

  private markDevicesDirty(immediate = false): void {
    if (this.disposed) return;
    this.devicesDirty = true;
    if (immediate) return this.flushDevices();
    if (this.devicesTimer) return;
    this.devicesTimer = this.o.clock.setTimeout(() => {
      this.devicesTimer = null;
      this.flushDevices();
    }, 250);
  }

  private flushDevices(): void {
    if (!this.devicesDirty) return;
    this.devicesDirty = false;
    this.broadcast({ t: 'devices', devices: this.getDevices() });
  }

  private schedulePrune(): void {
    if (this.disposed) return;
    this.pruneTimer = this.o.clock.setTimeout(() => {
      const now = this.o.clock.now();
      let changed = false;
      for (const [id, d] of this.devices)
        if (!d.connected && now - d.lastSeen > DEVICE_GRACE_MS) {
          this.devices.delete(id);
          changed = true;
        }
      if (changed) this.markDevicesDirty();
      this.schedulePrune();
    }, 30000);
  }

  private clearTimers(): void {
    if (this.endTimer) this.o.clock.clearTimeout(this.endTimer);
    if (this.prepareTimer) this.o.clock.clearTimeout(this.prepareTimer);
    this.endTimer = null;
    this.prepareTimer = null;
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    for (const h of this.helloTimers.values()) this.o.clock.clearTimeout(h);
    this.helloTimers.clear();
    if (this.devicesTimer) this.o.clock.clearTimeout(this.devicesTimer);
    if (this.pruneTimer) this.o.clock.clearTimeout(this.pruneTimer);
  }

  private persist(): void {
    this.o.onPersist?.({
      roomId: this.roomId,
      settings: this.getSettings(),
      queue: this.getQueue(),
      queueIndex: this.queueIndex,
      licenseKey: this.licenseKey,
      devices: [...this.devices.values()].filter((d) => d.role === 'guest').map(({ id, name, volume, muted }) => ({ id, name, volume, muted })),
    });
  }
}
