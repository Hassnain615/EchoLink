import { PROTOCOL_VERSION, type ClientMessage, type ErrorCode, type ServerMessage } from '../../shared/protocol.js';
import { ClockSync } from './clockSync.js';
import { Emitter } from './emitter.js';

export type ConnState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'failed';

export interface ConnectionOptions {
  url: string;
  deviceId: string;
  name: string;
  platform: string;
  hostToken?: string;
  pin?: string;
}

interface ConnEvents extends Record<string, unknown> {
  state: { state: ConnState; attempt: number; error?: { code: ErrorCode | 'network'; message: string } };
  message: ServerMessage;
  binary: ArrayBuffer;
}

/** Errors after which retrying cannot succeed without user action. */
const FATAL: ReadonlySet<string> = new Set(['bad-pin', 'version', 'room-locked', 'not-host', 'room-full', 'kicked']);

export function backoffDelay(attempt: number, random = Math.random): number {
  const base = Math.min(8000, 400 * 2 ** Math.min(attempt, 5));
  return Math.round(base * (0.75 + random() * 0.5));
}

/**
 * WebSocket session with the host: hello handshake, clock pings,
 * and automatic reconnection with backoff (Wi-Fi drops, screen-off, host restarts).
 */
export class Connection extends Emitter<ConnEvents> {
  readonly clock = new ClockSync();
  private ws: WebSocket | null = null;
  private opts: ConnectionOptions;
  private attempt = 0;
  private retryTimer: number | undefined;
  private pingTimer: number | undefined;
  private watchdog: number | undefined;
  private lastRx = 0;
  private stopped = true;
  private fatal: { code: ErrorCode | 'network'; message: string } | null = null;
  private _state: ConnState = 'idle';
  private pingSeq = 0;
  private inflight = new Map<number, number>();

  constructor(opts: ConnectionOptions) {
    super();
    this.opts = { ...opts };
    this.onOnline = this.onOnline.bind(this);
    this.onVisible = this.onVisible.bind(this);
  }

  get state(): ConnState {
    return this._state;
  }

  update(patch: Partial<ConnectionOptions>): void {
    this.opts = { ...this.opts, ...patch };
  }

  start(): void {
    this.stopped = false;
    this.fatal = null;
    this.attempt = 0;
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onVisible);
    this.open();
  }

  stop(): void {
    this.stopped = true;
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.clearTimers();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close(1000, 'bye');
      this.ws = null;
    }
    this.setState('idle');
  }

  send(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  sendBinary(data: Uint8Array<ArrayBuffer>): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    if (this.ws.bufferedAmount > 256 * 1024) return false; // stay real-time; drop frame
    this.ws.send(data);
    return true;
  }

  /** Retry now (e.g. user pressed "Try again" after a fatal error). */
  retry(patch?: Partial<ConnectionOptions>): void {
    if (patch) this.update(patch);
    this.stop();
    this.start();
  }

  private setState(state: ConnState, error?: { code: ErrorCode | 'network'; message: string }): void {
    this._state = state;
    this.emit('state', { state, attempt: this.attempt, error });
  }

  private open(): void {
    if (this.stopped) return;
    this.clearTimers();
    this.setState(this.attempt === 0 ? 'connecting' : 'reconnecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.url);
    } catch (err) {
      this.scheduleRetry();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.lastRx = performance.now();
      this.send({
        t: 'hello', v: PROTOCOL_VERSION, deviceId: this.opts.deviceId, name: this.opts.name,
        platform: this.opts.platform, hostToken: this.opts.hostToken, pin: this.opts.pin,
      });
    };
    ws.onmessage = (ev) => {
      this.lastRx = performance.now();
      if (typeof ev.data !== 'string') return this.emit('binary', ev.data as ArrayBuffer);
      let msg: ServerMessage;
      try {
        msg = JSON.parse(ev.data) as ServerMessage;
      } catch {
        return;
      }
      if (msg.t === 'pong') {
        const t0 = this.inflight.get(msg.c);
        this.inflight.delete(msg.c);
        if (t0 !== undefined) this.clock.addSample(t0, msg.s, performance.now());
        return;
      }
      if (msg.t === 'welcome') {
        this.attempt = 0;
        this.setState('open');
        this.startPings();
      }
      if (msg.t === 'error' && FATAL.has(msg.code)) this.fatal = { code: msg.code, message: msg.message };
      if (msg.t === 'kicked') this.fatal = { code: 'room-locked', message: msg.reason };
      this.emit('message', msg);
    };
    ws.onclose = () => {
      this.ws = null;
      this.clearTimers();
      if (this.stopped) return;
      if (this.fatal) {
        this.stopped = true;
        this.setState('failed', this.fatal);
        return;
      }
      this.scheduleRetry();
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    this.attempt++;
    this.setState('reconnecting');
    this.retryTimer = window.setTimeout(() => this.open(), backoffDelay(this.attempt));
  }

  private startPings(): void {
    this.clock.reset();
    let burst = 10; // fast burst to converge, then steady
    const tick = () => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const c = ++this.pingSeq;
      this.inflight.set(c, performance.now());
      if (this.inflight.size > 20) this.inflight.delete(this.inflight.keys().next().value as number);
      this.send({ t: 'ping', c });
      this.pingTimer = window.setTimeout(tick, burst-- > 0 ? 120 : 2000);
    };
    tick();
    // No traffic for 8s on an open socket means the link is dead (Wi-Fi roam, sleep).
    this.watchdog = window.setInterval(() => {
      if (this.ws && performance.now() - this.lastRx > 8000) {
        this.ws.onclose = null;
        this.ws.close();
        this.ws = null;
        this.clearTimers();
        this.scheduleRetry();
      }
    }, 2000);
  }

  private clearTimers(): void {
    window.clearTimeout(this.retryTimer);
    window.clearTimeout(this.pingTimer);
    window.clearInterval(this.watchdog);
  }

  private onOnline(): void {
    if (!this.stopped && this._state === 'reconnecting') {
      this.attempt = 0;
      this.open();
    }
  }

  private onVisible(): void {
    if (document.visibilityState !== 'visible' || this.stopped) return;
    if (this._state === 'reconnecting') {
      this.attempt = 0;
      this.open();
    } else if (this._state === 'open' && performance.now() - this.lastRx > 4000) {
      // Phone just woke up; the socket may be a zombie.
      this.ws?.close();
    }
  }
}
