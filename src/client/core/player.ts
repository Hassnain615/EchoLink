import type { PlaybackState } from '../../shared/protocol.js';
import { Emitter } from './emitter.js';

/** Errors above this (seconds) are fixed by rescheduling; below, by slewing playback rate. */
export const HARD_RESYNC_S = 0.045;
export const SLEW_THRESHOLD_S = 0.005;
export const MAX_SLEW = 0.003; // ±0.3% speed ≈ 5 cents, inaudible

/** Pure decision used by the drift loop (unit-tested). */
export function correctionFor(errorS: number): { action: 'none' | 'slew' | 'resync'; rate: number } {
  const a = Math.abs(errorS);
  if (a >= HARD_RESYNC_S) return { action: 'resync', rate: 1 };
  if (a < SLEW_THRESHOLD_S) return { action: 'none', rate: 1 };
  // Ahead (error > 0) -> slow down. Aim to close the gap in ~3 s.
  const rate = 1 - Math.max(-MAX_SLEW, Math.min(MAX_SLEW, errorS / 3));
  return { action: 'slew', rate };
}

export interface ClockLike {
  toLocal(serverTime: number): number;
}

interface LoadState {
  promise: Promise<AudioBuffer>;
  progress: number;
  buffer?: AudioBuffer;
  error?: string;
}

interface Active {
  source: AudioBufferSourceNode;
  gain: GainNode;
  trackId: string;
  epoch: number;
  /** Context time at which track position 0 would be audible (as scheduled). */
  segCtx: number;
  segPos: number;
  rate: number;
  buffer: AudioBuffer;
}

interface PlayerEvents extends Record<string, unknown> {
  ready: { trackId: string; durationMs: number };
  loading: { trackId: string; progress: number };
  error: { trackId: string; message: string };
  sync: { errorMs: number; rate: number };
}

/**
 * Plays the host's queue in lockstep with every other device.
 *
 * Each track is fetched over HTTP once and decoded into memory, then started with
 * sample-accurate Web Audio scheduling at the instant the host chose. The context
 * clock is mapped to the host clock via getOutputTimestamp(), which also accounts
 * for this device's output latency.
 */
export class SyncedPlayer extends Emitter<PlayerEvents> {
  ctx: AudioContext | null = null;
  private duck!: GainNode;
  private device!: GainNode;
  private analyser!: AnalyserNode;
  announceBus!: GainNode;
  private cache = new Map<string, LoadState>();
  private active: Active | null = null;
  private state: PlaybackState | null = null;
  private driftTimer: number | undefined;
  private mapSamples: number[] = [];
  private keepAliveEl: HTMLAudioElement | null = null;
  private levelData: Uint8Array<ArrayBuffer> | null = null;
  /** User calibration (ms). Positive = play earlier, e.g. to offset Bluetooth delay. */
  latencyOffsetMs = 0;
  private hostVolume = 1;
  private localVolume = 1;
  private muted = false;
  lastErrorMs = 0;

  constructor(private readonly clock: ClockLike, private readonly trackUrl: (id: string) => string) {
    super();
  }

  get unlocked(): boolean {
    return !!this.ctx && this.ctx.state === 'running';
  }

  /** Must run inside a user gesture (tap) so mobile browsers allow audio. */
  async unlock(): Promise<void> {
    if (!this.ctx) {
      const Ctor: typeof AudioContext = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) throw new Error('This browser cannot play synchronized audio. Use a recent Chrome, Safari or Firefox.');
      this.ctx = new Ctor({ latencyHint: 'playback' });
      this.duck = this.ctx.createGain();
      this.device = this.ctx.createGain();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.75;
      this.announceBus = this.ctx.createGain();
      this.duck.connect(this.device);
      this.announceBus.connect(this.device);
      this.device.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
      this.applyVolume();
      this.ctx.addEventListener('statechange', () => {
        // iOS "interrupted" after a call or lock; try to come back.
        if (this.ctx && this.ctx.state !== 'running' && this.ctx.state !== 'closed' && document.visibilityState === 'visible') void this.ctx.resume();
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.ctx?.state !== 'running') void this.ctx?.resume().then(() => this.resync());
      });
    }
    if (this.ctx.state !== 'running') await this.ctx.resume();
    this.startKeepAlive();
    if (!this.driftTimer) this.driftTimer = window.setInterval(() => this.checkDrift(), 1000);
  }

  /** A looping silent <audio> keeps the media session alive (screen off, iOS silent switch). */
  private startKeepAlive(): void {
    if (this.keepAliveEl) return;
    const rate = 8000;
    const n = rate; // 1 s of silence
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const w = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, n * 2, true);
    const el = new Audio(URL.createObjectURL(new Blob([buf], { type: 'audio/wav' })));
    el.loop = true;
    el.setAttribute('playsinline', '');
    el.play().catch(() => undefined);
    this.keepAliveEl = el;
  }

  setVolumes(opts: { host?: number; local?: number; muted?: boolean }): void {
    if (opts.host !== undefined) this.hostVolume = opts.host;
    if (opts.local !== undefined) this.localVolume = opts.local;
    if (opts.muted !== undefined) this.muted = opts.muted;
    this.applyVolume();
  }

  private applyVolume(): void {
    if (!this.ctx) return;
    const v = this.muted ? 0 : this.hostVolume * this.localVolume;
    this.device.gain.setTargetAtTime(v * v, this.ctx.currentTime, 0.03); // perceptual curve
  }

  /** Lower the music while an announcement is live. */
  setDucked(ducked: boolean): void {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.duck.gain.cancelScheduledValues(t);
    this.duck.gain.setValueAtTime(this.duck.gain.value, t);
    this.duck.gain.linearRampToValueAtTime(ducked ? 0.15 : 1, t + (ducked ? 0.15 : 0.6));
  }

  level(): number {
    if (!this.ctx || !this.analyser) return 0;
    if (!this.levelData) this.levelData = new Uint8Array(new ArrayBuffer(this.analyser.frequencyBinCount));
    this.analyser.getByteFrequencyData(this.levelData);
    let sum = 0;
    for (let i = 0; i < this.levelData.length; i++) sum += this.levelData[i];
    return sum / this.levelData.length / 255;
  }

  spectrum(): Uint8Array | null {
    if (!this.ctx || !this.levelData) return null;
    return this.levelData;
  }

  loadingProgress(trackId: string): number {
    return this.cache.get(trackId)?.progress ?? 0;
  }

  isReady(trackId: string | null): boolean {
    return !!trackId && !!this.cache.get(trackId)?.buffer;
  }

  durationMs(trackId: string | null): number {
    const b = trackId ? this.cache.get(trackId)?.buffer : undefined;
    return b ? Math.round(b.duration * 1000) : 0;
  }

  /** Download + decode a track (deduplicated, retried). */
  load(trackId: string): Promise<AudioBuffer> {
    const existing = this.cache.get(trackId);
    if (existing && !existing.error) return existing.promise;
    const st: LoadState = { progress: 0, promise: Promise.resolve(null as unknown as AudioBuffer) };
    st.promise = (async () => {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const bytes = await this.fetchWithProgress(trackId, (p) => {
            st.progress = p;
            this.emit('loading', { trackId, progress: p });
          });
          if (!this.ctx) throw new Error('Audio is not ready');
          const buffer = await this.decode(bytes);
          st.buffer = buffer;
          st.progress = 1;
          this.emit('ready', { trackId, durationMs: Math.round(buffer.duration * 1000) });
          if (this.state?.trackId === trackId) this.reconcile();
          return buffer;
        } catch (err) {
          lastErr = err;
          if ((err as Error).name === 'EncodingError' || /decode/i.test(String((err as Error).message))) break;
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        }
      }
      const message = /decode|Encoding/i.test(String((lastErr as Error)?.message ?? lastErr))
        ? 'This phone can’t play this audio format.'
        : 'Couldn’t download the track from the host.';
      st.error = message;
      this.emit('error', { trackId, message });
      throw new Error(message);
    })();
    st.promise.catch(() => undefined);
    this.cache.set(trackId, st);
    return st.promise;
  }

  private decode(bytes: ArrayBuffer): Promise<AudioBuffer> {
    const ctx = this.ctx!;
    return new Promise((resolve, reject) => {
      // Callback form for older Safari; promise form elsewhere.
      const p = ctx.decodeAudioData(bytes, resolve, (e) => reject(e ?? new Error('decode failed')));
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
  }

  private async fetchWithProgress(trackId: string, onProgress: (p: number) => void): Promise<ArrayBuffer> {
    const res = await fetch(this.trackUrl(trackId), { cache: 'force-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') ?? 0);
    if (!res.body || !total) return res.arrayBuffer();
    const reader = res.body.getReader();
    const out = new Uint8Array(total);
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.length > out.length) throw new Error('Unexpected download size');
      out.set(value, received);
      received += value.length;
      onProgress(received / total);
    }
    if (received !== total) throw new Error('Download incomplete');
    return out.buffer;
  }

  /** Keep only the current and next tracks decoded (decoded audio is ~10 MB/min). */
  private evict(keep: Array<string | null>): void {
    for (const id of [...this.cache.keys()]) if (!keep.includes(id)) this.cache.delete(id);
  }

  /** Apply the host's transport state. */
  apply(state: PlaybackState): void {
    this.state = state;
    if (state.trackId) {
      this.load(state.trackId).catch(() => undefined);
      if (state.nextTrackId && state.nextTrackId !== state.trackId) {
        // Prefetch next once the current one is in.
        const next = state.nextTrackId;
        this.load(state.trackId).then(() => this.load(next)).catch(() => undefined);
      }
    }
    this.evict([state.trackId, state.nextTrackId]);
    this.reconcile();
  }

  private reconcile(): void {
    const s = this.state;
    if (!this.ctx || !s) return;
    if (s.status !== 'playing' || !s.trackId) return this.stopActive();
    const buffer = this.cache.get(s.trackId)?.buffer;
    if (!buffer) return this.stopActive();
    if (this.active && this.active.epoch === s.epoch && this.active.trackId === s.trackId) return;
    this.schedule(buffer, s);
  }

  /** Re-run scheduling (after resume from background, or calibration change). */
  resync(): void {
    if (this.active) this.active.epoch = -1;
    this.reconcile();
  }

  private stopActive(fade = 0.04): void {
    const a = this.active;
    if (!a || !this.ctx) return;
    this.active = null;
    const t = this.ctx.currentTime;
    a.gain.gain.cancelScheduledValues(t);
    a.gain.gain.setValueAtTime(a.gain.gain.value, t);
    a.gain.gain.linearRampToValueAtTime(0, t + fade);
    try {
      a.source.stop(t + fade + 0.01);
    } catch {
      /* already stopped */
    }
    setTimeout(() => a.gain.disconnect(), (fade + 0.1) * 1000);
  }

  /** Context time (audible timeline) that corresponds to a local performance.now() value. */
  private ctxTimeForPerf(perfMs: number): number {
    const ctx = this.ctx!;
    let ctxMinusPerf: number;
    const ts = typeof ctx.getOutputTimestamp === 'function' ? ctx.getOutputTimestamp() : null;
    if (ts && ts.contextTime && ts.performanceTime) {
      ctxMinusPerf = ts.contextTime - ts.performanceTime / 1000;
    } else {
      const lat = (ctx as AudioContext & { outputLatency?: number }).outputLatency || ctx.baseLatency || 0;
      ctxMinusPerf = ctx.currentTime - lat - performance.now() / 1000;
    }
    // Median filter: output timestamps jitter by a few ms between audio callbacks.
    this.mapSamples.push(ctxMinusPerf);
    if (this.mapSamples.length > 15) this.mapSamples.shift();
    const sorted = [...this.mapSamples].sort((a, b) => a - b);
    const med = sorted[sorted.length >> 1];
    if (Math.abs(med - ctxMinusPerf) > 0.25) this.mapSamples = [ctxMinusPerf]; // context was suspended/resumed
    return perfMs / 1000 + (Math.abs(med - ctxMinusPerf) > 0.25 ? ctxMinusPerf : med);
  }

  /** Context time at which track position 0 should be audible. */
  private targetZeroCtx(s: PlaybackState): number {
    return this.ctxTimeForPerf(this.clock.toLocal(s.startAtServer)) - this.latencyOffsetMs / 1000;
  }

  private schedule(buffer: AudioBuffer, s: PlaybackState): void {
    const ctx = this.ctx!;
    this.stopActive(0.03);
    const zero = this.targetZeroCtx(s);
    const now = ctx.currentTime;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    source.connect(gain).connect(this.duck);
    let when: number;
    let offset: number;
    if (zero >= now + 0.02) {
      when = zero;
      offset = 0;
      gain.gain.value = 1;
    } else {
      // Joined mid-track or resyncing: start a little ahead at the matching offset.
      when = now + 0.06;
      offset = when - zero;
      if (offset >= buffer.duration - 0.05) return; // track is over here; host will advance
      gain.gain.setValueAtTime(0, when);
      gain.gain.linearRampToValueAtTime(1, when + 0.02);
    }
    source.start(when, offset);
    this.active = { source, gain, trackId: s.trackId!, epoch: s.epoch, segCtx: when, segPos: offset, rate: 1, buffer };
    source.onended = () => {
      if (this.active?.source === source) this.active = null;
    };
  }

  /** Current position (s) of the active source at context time t. */
  private activePosition(t: number): number {
    const a = this.active!;
    return a.segPos + Math.max(0, t - a.segCtx) * a.rate;
  }

  private checkDrift(): void {
    const s = this.state;
    const a = this.active;
    if (!this.ctx || !s || !a || s.status !== 'playing' || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    if (t < a.segCtx + 0.3) return; // just started
    const expected = t - this.targetZeroCtx(s);
    const actual = this.activePosition(t);
    const error = actual - expected;
    this.lastErrorMs = error * 1000;
    const c = correctionFor(error);
    if (c.action === 'resync') {
      this.resync();
    } else if (c.rate !== a.rate) {
      a.segPos = actual;
      a.segCtx = t;
      a.rate = c.rate;
      a.source.playbackRate.setValueAtTime(c.rate, t);
    }
    this.emit('sync', { errorMs: this.lastErrorMs, rate: c.rate });
  }

  dispose(): void {
    window.clearInterval(this.driftTimer);
    this.stopActive(0.01);
    this.keepAliveEl?.pause();
    void this.ctx?.close();
    this.ctx = null;
  }
}
