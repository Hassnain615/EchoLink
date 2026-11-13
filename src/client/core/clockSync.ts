/**
 * NTP-style clock estimation between this device (performance.now) and the host.
 * Keeps a window of samples and trusts those with the lowest round-trip time,
 * because their one-way delay is most symmetric.
 */
export interface ClockSample {
  offset: number; // serverTime - localTime (ms)
  rtt: number;
  at: number;
}

export class ClockSync {
  private samples: ClockSample[] = [];
  private _offset = 0;
  private _rtt = 0;
  private _synced = false;
  constructor(private readonly windowSize = 16) {}

  /** t0/t1: local send/receive times; server: server timestamp in the pong. */
  addSample(t0: number, server: number, t1: number): void {
    const rtt = Math.max(0, t1 - t0);
    if (rtt > 2000) return; // useless sample
    const offset = server - (t0 + t1) / 2;
    this.samples.push({ offset, rtt, at: t1 });
    if (this.samples.length > this.windowSize) this.samples.shift();
    const best = [...this.samples].sort((a, b) => a.rtt - b.rtt).slice(0, Math.max(1, Math.ceil(this.samples.length / 4)));
    const estimate = best.reduce((s, x) => s + x.offset, 0) / best.length;
    // Glide toward the estimate once synced so playback isn't jolted by noise.
    if (!this._synced || Math.abs(estimate - this._offset) > 50) this._offset = estimate;
    else this._offset += (estimate - this._offset) * 0.3;
    this._rtt = best[0].rtt;
    this._synced = this.samples.length >= 3;
  }

  reset(): void {
    this.samples = [];
    this._synced = false;
  }

  get offset(): number {
    return this._offset;
  }
  get rtt(): number {
    return this._rtt;
  }
  get synced(): boolean {
    return this._synced;
  }
  get sampleCount(): number {
    return this.samples.length;
  }
  serverNow(localNow: number = performance.now()): number {
    return localNow + this._offset;
  }
  toLocal(serverTime: number): number {
    return serverTime - this._offset;
  }
}
