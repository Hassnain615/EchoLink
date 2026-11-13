import {
  MIC_RATE_FREE,
  MIC_RATE_PREMIUM,
  type AnnouncementState,
  type DeviceInfo,
  type ErrorCode,
  type HostCommand,
  type PlaybackState,
  type Role,
  type RoomSettings,
  type ServerMessage,
  type Tier,
  type Track,
} from '../../shared/protocol.js';
import { Connection, type ConnState } from './connection.js';
import { SyncedPlayer } from './player.js';
import { AnnouncementReceiver, MicBroadcaster, MicStartError } from './mic.js';

export interface Toast {
  id: number;
  kind: 'info' | 'error' | 'success';
  text: string;
}

export interface Upload {
  id: number;
  name: string;
  progress: number;
  error?: string;
}

export interface AppState {
  role: Role;
  phase: 'loading' | 'join' | 'session' | 'fatal';
  fatal?: { title: string; message: string; canRetry: boolean };
  conn: ConnState;
  connAttempt: number;
  connError?: { code: ErrorCode | 'network'; message: string };
  info: { name: string; pinRequired: boolean; adEndpoint: string; tier: Tier } | null;
  roomId: string;
  settings: RoomSettings;
  tier: Tier;
  maxGuests: number;
  library: Track[];
  queue: string[];
  queueIndex: number;
  playback: PlaybackState;
  devices: DeviceInfo[];
  announcement: AnnouncementState;
  joinUrls: string[];
  deviceId: string;
  myName: string;
  hostMuted: boolean;
  hostVolume: number;
  localVolume: number;
  latencyOffsetMs: number;
  audioUnlocked: boolean;
  loadProgress: number;
  syncErrorMs: number;
  rttMs: number;
  clockSynced: boolean;
  trackError: string | null;
  announcing: boolean;
  micLevel: number;
  uploads: Upload[];
  toasts: Toast[];
  playOnHost: boolean;
}

const LS = {
  get(k: string): string | null {
    try {
      return localStorage.getItem('echolink.' + k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string): void {
    try {
      localStorage.setItem('echolink.' + k, v);
    } catch {
      /* private mode */
    }
  },
};

function deviceId(): string {
  let id = LS.get('deviceId');
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    LS.set('deviceId', id);
  }
  return id;
}

export function platformName(ua = navigator.userAgent): string {
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad|Macintosh.*Mobile/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Mac OS X/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Browser';
}

const EMPTY_PLAYBACK: PlaybackState = { status: 'stopped', trackId: null, startAtServer: 0, positionMs: 0, epoch: 0, nextTrackId: null };

export class Session {
  private state: AppState;
  private listeners = new Set<() => void>();
  private conn: Connection | null = null;
  readonly player: SyncedPlayer;
  private receiver: AnnouncementReceiver | null = null;
  private mic: MicBroadcaster | null = null;
  private hostToken = '';
  private statusTimer: number | undefined;
  private toastSeq = 0;
  private uploadSeq = 0;
  private wakeLock: { release(): Promise<void> } | null = null;
  private micTimer: number | undefined;

  constructor(role: Role) {
    const id = deviceId();
    this.state = {
      role, phase: 'loading', conn: 'idle', connAttempt: 0, info: null, roomId: '',
      settings: { name: '', locked: false, pin: '', shuffle: false, repeat: 'all' }, tier: 'free', maxGuests: 3,
      library: [], queue: [], queueIndex: 0, playback: EMPTY_PLAYBACK, devices: [],
      announcement: { live: false, sampleRate: MIC_RATE_FREE, startedAt: 0 }, joinUrls: [],
      deviceId: id, myName: LS.get('name') ?? '', hostMuted: false, hostVolume: 1,
      localVolume: Number(LS.get('volume') ?? 1), latencyOffsetMs: Number(LS.get('latency') ?? 0),
      audioUnlocked: false, loadProgress: 0, syncErrorMs: 0, rttMs: 0, clockSynced: false, trackError: null,
      announcing: false, micLevel: 0, uploads: [], toasts: [], playOnHost: LS.get('playOnHost') !== '0',
    };
    this.player = new SyncedPlayer({ toLocal: (t: number) => this.conn?.clock.toLocal(t) ?? t }, (tid) => `/api/tracks/${tid}`);
    this.player.latencyOffsetMs = this.state.latencyOffsetMs;
    this.player.on('loading', ({ trackId, progress }) => {
      if (trackId === this.state.playback.trackId) this.set({ loadProgress: progress });
    });
    this.player.on('ready', ({ trackId }) => {
      if (trackId === this.state.playback.trackId) this.set({ loadProgress: 1, trackError: null });
      this.reportStatus();
    });
    this.player.on('error', ({ trackId, message }) => {
      if (trackId === this.state.playback.trackId) this.set({ trackError: message });
    });
    this.player.on('sync', ({ errorMs }) => this.set({ syncErrorMs: errorMs }));
  }

  // ---------------------------------------------------------------- store
  getState = (): AppState => this.state;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private set(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  toast(text: string, kind: Toast['kind'] = 'info'): void {
    const id = ++this.toastSeq;
    this.set({ toasts: [...this.state.toasts.slice(-2), { id, kind, text }] });
    window.setTimeout(() => this.set({ toasts: this.state.toasts.filter((t) => t.id !== id) }), kind === 'error' ? 6000 : 3500);
  }

  // ---------------------------------------------------------------- setup
  async init(): Promise<void> {
    let info: { name: string; pinRequired: boolean; adEndpoint: string; tier: Tier; app?: string };
    try {
      const res = await fetch('/api/info', { cache: 'no-store' });
      info = await res.json();
      if (info.app !== 'echolink') throw new Error('not echolink');
    } catch {
      return this.set({
        phase: 'fatal',
        fatal: { title: 'Can’t reach the host', message: 'Make sure this phone is on the same Wi-Fi or hotspot as the host, then try again.', canRetry: true },
      });
    }
    this.set({ info: { name: info.name, pinRequired: info.pinRequired, adEndpoint: info.adEndpoint, tier: info.tier }, tier: info.tier });
    if (this.state.role === 'host') {
      const key = new URLSearchParams(location.search).get('key');
      if (key) this.hostToken = key;
      else {
        try {
          const res = await fetch('/api/host/session', { cache: 'no-store' });
          const j = await res.json();
          if (!res.ok) throw new Error(j.error);
          this.hostToken = j.hostToken;
        } catch (err) {
          return this.set({ phase: 'fatal', fatal: { title: 'Host controls are on the host phone', message: (err as Error).message || 'Open http://localhost:7350/host on the phone running EchoLink.', canRetry: true } });
        }
      }
    }
    this.set({ phase: 'join' });
  }

  /** Call from a tap: unlocks audio and connects. */
  async join(opts: { name: string; pin?: string }): Promise<void> {
    const name = opts.name.trim().slice(0, 32) || (this.state.role === 'host' ? 'Host' : `${platformName()} guest`);
    LS.set('name', name);
    if (opts.pin) LS.set('pin', opts.pin);
    try {
      await this.player.unlock();
    } catch (err) {
      return this.set({ phase: 'fatal', fatal: { title: 'Audio isn’t available', message: (err as Error).message, canRetry: false } });
    }
    this.receiver = new AnnouncementReceiver(this.player.ctx!, this.player.announceBus);
    this.set({ myName: name, audioUnlocked: true, phase: 'session' });
    this.applyVolumes();
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.conn = new Connection({
      url: `${proto}//${location.host}/ws`, deviceId: this.state.deviceId, name, platform: platformName(),
      hostToken: this.hostToken || undefined, pin: opts.pin || LS.get('pin') || undefined,
    });
    this.conn.on('state', ({ state, attempt, error }) => {
      this.set({ conn: state, connAttempt: attempt, connError: error });
      if (state !== 'open') this.set({ clockSynced: false });
      if (state === 'failed' && error) {
        if (error.code === 'bad-pin') LS.set('pin', '');
        if (this.state.announcing) this.stopAnnouncing();
      }
    });
    this.conn.on('message', (m) => this.onMessage(m));
    this.conn.on('binary', (b) => {
      if (this.state.role === 'host' || !this.receiver) return;
      this.receiver.push(b);
    });
    this.conn.start();
    window.clearInterval(this.statusTimer);
    this.statusTimer = window.setInterval(() => this.reportStatus(), 1000);
  }

  retry(pin?: string): void {
    if (this.state.phase === 'fatal') {
      this.set({ phase: 'loading', fatal: undefined });
      void this.init();
      return;
    }
    if (pin) LS.set('pin', pin);
    this.conn?.retry(pin ? { pin } : undefined);
  }

  leave(): void {
    this.conn?.stop();
    this.conn = null;
    window.clearInterval(this.statusTimer);
    this.player.apply({ ...EMPTY_PLAYBACK });
    this.receiver?.reset();
    void this.releaseWake();
    this.set({ phase: 'join', conn: 'idle' });
  }

  // -------------------------------------------------------------- messages
  private onMessage(m: ServerMessage): void {
    switch (m.t) {
      case 'welcome': {
        const s = m.snapshot;
        this.set({
          roomId: s.roomId, settings: s.settings, tier: s.tier, maxGuests: s.maxGuests, library: s.library, queue: s.queue,
          queueIndex: s.queueIndex, devices: s.devices, announcement: s.announcement, joinUrls: s.joinUrls, deviceId: m.deviceId,
        });
        this.onPlayback(s.playback);
        this.onAnnouncement(s.announcement, false);
        return;
      }
      case 'snapshot': {
        const s = m.snapshot;
        this.set({ settings: s.settings, tier: s.tier, maxGuests: s.maxGuests, library: s.library, queue: s.queue, queueIndex: s.queueIndex, devices: s.devices, joinUrls: s.joinUrls });
        return;
      }
      case 'playback':
        this.set({ queueIndex: m.queueIndex });
        return this.onPlayback(m.playback);
      case 'devices':
        return this.set({ devices: m.devices });
      case 'library':
        return this.set({ library: m.library, queue: m.queue, queueIndex: m.queueIndex });
      case 'announcement':
        return this.onAnnouncement(m.announcement, true);
      case 'you':
        this.set({ hostMuted: m.muted, hostVolume: m.volume, myName: m.name });
        return this.applyVolumes();
      case 'error':
        if (m.code === 'not-host' || m.code === 'bad-request') this.toast(m.message, 'error');
        return;
      case 'kicked':
        return;
    }
  }

  private onPlayback(p: PlaybackState): void {
    const trackChanged = p.trackId !== this.state.playback.trackId;
    this.set({ playback: p, ...(trackChanged ? { loadProgress: this.player.loadingProgress(p.trackId ?? ''), trackError: null } : {}) });
    this.player.apply(p);
    this.reportStatus();
    this.updateMediaSession();
    if (p.status === 'playing') void this.acquireWake();
  }

  private onAnnouncement(a: AnnouncementState, fresh: boolean): void {
    const wasLive = this.state.announcement.live;
    this.set({ announcement: a });
    this.player.setDucked(a.live);
    if (this.state.role === 'guest' && a.live && !wasLive && fresh) this.receiver?.chime();
    if (!a.live) this.receiver?.reset();
  }

  private reportStatus(): void {
    if (!this.conn || this.conn.state !== 'open') return;
    const trackId = this.state.playback.trackId;
    const clock = this.conn.clock;
    this.conn.send({
      t: 'status', ready: this.player.isReady(trackId), trackId,
      syncErrorMs: Math.round(this.player.lastErrorMs), rttMs: Math.round(clock.rtt), durationMs: this.player.durationMs(trackId) || undefined,
    });
    if (clock.synced !== this.state.clockSynced || Math.abs(clock.rtt - this.state.rttMs) > 1) this.set({ clockSynced: clock.synced, rttMs: Math.round(clock.rtt) });
  }

  private applyVolumes(): void {
    const hostSilenced = this.state.role === 'host' && !this.state.playOnHost;
    this.player.setVolumes({ host: this.state.hostVolume, local: this.state.localVolume, muted: this.state.hostMuted || hostSilenced });
  }

  // ------------------------------------------------------------- local prefs
  setLocalVolume(v: number): void {
    LS.set('volume', String(v));
    this.set({ localVolume: v });
    this.applyVolumes();
  }

  setLatencyOffset(ms: number): void {
    LS.set('latency', String(ms));
    this.player.latencyOffsetMs = ms;
    this.set({ latencyOffsetMs: ms });
    this.player.resync();
  }

  setPlayOnHost(on: boolean): void {
    LS.set('playOnHost', on ? '1' : '0');
    this.set({ playOnHost: on });
    this.applyVolumes();
  }

  resync(): void {
    this.player.resync();
  }

  // ------------------------------------------------------------ host actions
  cmd(cmd: HostCommand): void {
    if (this.state.role !== 'host') return;
    if (!this.conn?.send({ t: 'cmd', cmd })) this.toast('Not connected to the room yet', 'error');
  }

  async uploadFiles(files: FileList | File[]): Promise<void> {
    for (const file of Array.from(files)) await this.uploadOne(file);
  }

  private readDuration(file: File): Promise<number> {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const a = new Audio();
      const done = (ms: number) => {
        URL.revokeObjectURL(url);
        resolve(ms);
      };
      a.preload = 'metadata';
      a.onloadedmetadata = () => done(Number.isFinite(a.duration) ? Math.round(a.duration * 1000) : 0);
      a.onerror = () => done(0);
      setTimeout(() => done(0), 4000);
      a.src = url;
    });
  }

  private async uploadOne(file: File): Promise<void> {
    const id = ++this.uploadSeq;
    const base = file.name.replace(/\.[^.]+$/, '');
    const [artist, title] = base.includes(' - ') ? base.split(' - ', 2) : ['', base];
    const patch = (u: Partial<Upload>) => this.set({ uploads: this.state.uploads.map((x) => (x.id === id ? { ...x, ...u } : x)) });
    this.set({ uploads: [...this.state.uploads, { id, name: file.name, progress: 0 }] });
    let mime = file.type;
    if (!mime) {
      const ext = file.name.split('.').pop()?.toLowerCase();
      mime = ({ mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', webm: 'audio/webm' } as Record<string, string>)[ext ?? ''] ?? '';
    }
    const durationMs = await this.readDuration(file);
    const result = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/tracks');
      xhr.setRequestHeader('content-type', mime || 'application/octet-stream');
      xhr.setRequestHeader('x-host-token', this.hostToken);
      xhr.setRequestHeader('x-track-title', encodeURIComponent(title.trim()));
      xhr.setRequestHeader('x-track-artist', encodeURIComponent(artist.trim()));
      xhr.setRequestHeader('x-track-duration', String(durationMs));
      xhr.upload.onprogress = (e) => e.lengthComputable && patch({ progress: e.loaded / e.total });
      xhr.onload = () => {
        let err: string | undefined;
        try {
          err = JSON.parse(xhr.responseText).error;
        } catch {
          /* ignore */
        }
        resolve(xhr.status === 201 ? { ok: true } : { ok: false, error: err ?? `Upload failed (${xhr.status})` });
      };
      xhr.onerror = () => resolve({ ok: false, error: 'Lost connection to the host while uploading.' });
      xhr.send(file);
    });
    if (result.ok) {
      this.set({ uploads: this.state.uploads.filter((u) => u.id !== id) });
    } else {
      patch({ error: result.error });
      this.toast(`${file.name}: ${result.error}`, 'error');
      window.setTimeout(() => this.set({ uploads: this.state.uploads.filter((u) => u.id !== id) }), 6000);
    }
  }

  async activateLicense(key: string): Promise<{ ok: boolean; message: string }> {
    try {
      const res = await fetch('/api/license', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-host-token': this.hostToken }, body: JSON.stringify({ key }),
      });
      const j = await res.json();
      if (!res.ok) return { ok: false, message: j.error ?? 'Activation failed' };
      this.set({ tier: j.tier });
      return { ok: true, message: j.tier === 'premium' ? `Premium is active${j.holder ? ` for ${j.holder}` : ''}.` : 'Switched to the free plan.' };
    } catch {
      return { ok: false, message: 'Couldn’t reach the EchoLink engine on this phone.' };
    }
  }

  async startAnnouncing(): Promise<void> {
    if (this.state.announcing || !this.player.ctx || !this.conn) return;
    const rate = this.state.tier === 'premium' ? MIC_RATE_PREMIUM : MIC_RATE_FREE;
    this.mic = new MicBroadcaster(this.player.ctx, (bytes) => this.conn?.sendBinary(bytes));
    this.set({ announcing: true });
    try {
      // Tell the room first so guests duck and play the chime while the mic warms up.
      this.cmd({ k: 'announce-start', sampleRate: rate });
      await this.mic.start(rate);
      this.micTimer = window.setInterval(() => this.set({ micLevel: this.mic?.level ?? 0 }), 80);
    } catch (err) {
      this.cmd({ k: 'announce-stop' });
      this.mic.stop();
      this.mic = null;
      this.set({ announcing: false, micLevel: 0 });
      this.toast(err instanceof MicStartError ? err.message : 'The microphone couldn’t start.', 'error');
    }
  }

  stopAnnouncing(): void {
    if (!this.state.announcing) return;
    window.clearInterval(this.micTimer);
    this.mic?.stop();
    this.mic = null;
    this.cmd({ k: 'announce-stop' });
    this.set({ announcing: false, micLevel: 0 });
  }

  // ---------------------------------------------------------------- platform
  private async acquireWake(): Promise<void> {
    const wl = (navigator as Navigator & { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
    if (!wl || this.wakeLock || document.visibilityState !== 'visible') return;
    try {
      this.wakeLock = await wl.request('screen');
      document.addEventListener('visibilitychange', () => {
        this.wakeLock = null;
        if (document.visibilityState === 'visible' && this.state.playback.status === 'playing') void this.acquireWake();
      }, { once: true });
    } catch {
      /* not allowed (insecure context or battery saver) */
    }
  }

  private async releaseWake(): Promise<void> {
    await this.wakeLock?.release().catch(() => undefined);
    this.wakeLock = null;
  }

  private updateMediaSession(): void {
    if (!('mediaSession' in navigator)) return;
    const t = this.state.library.find((x) => x.id === this.state.playback.trackId);
    try {
      navigator.mediaSession.metadata = t
        ? new MediaMetadata({ title: t.title, artist: t.artist || this.state.settings.name, album: 'EchoLink', artwork: [{ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' }] })
        : null;
      navigator.mediaSession.playbackState = this.state.playback.status === 'playing' ? 'playing' : this.state.playback.status === 'paused' ? 'paused' : 'none';
      if (this.state.role === 'host') {
        navigator.mediaSession.setActionHandler('play', () => this.cmd({ k: 'resume' }));
        navigator.mediaSession.setActionHandler('pause', () => this.cmd({ k: 'pause' }));
        navigator.mediaSession.setActionHandler('nexttrack', () => this.cmd({ k: 'next' }));
        navigator.mediaSession.setActionHandler('previoustrack', () => this.cmd({ k: 'prev' }));
      }
    } catch {
      /* unsupported action */
    }
  }

  /** Estimated current position (ms) for UI display. */
  positionMs(): number {
    const p = this.state.playback;
    if (p.status !== 'playing') return p.positionMs;
    const now = this.conn ? this.conn.clock.serverNow() : 0;
    return Math.max(0, now - p.startAtServer);
  }
}
