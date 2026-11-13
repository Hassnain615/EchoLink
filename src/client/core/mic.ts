import { decodeMicFrame, encodeMicFrame, type MicFrame } from '../../shared/protocol.js';

/** Streaming linear resampler with state carried across chunks. */
export class Resampler {
  private pos = 0;
  private last = 0;
  constructor(private readonly inRate: number, private readonly outRate: number) {}
  process(input: Float32Array): Float32Array {
    const step = this.inRate / this.outRate;
    const out: number[] = [];
    // `pos` is the fractional read position relative to input[0]; -1 maps to `last`.
    while (this.pos < input.length - 1) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      const a = i < 0 ? this.last : input[i];
      const b = input[i + 1];
      out.push(a + (b - a) * frac);
      this.pos += step;
    }
    this.pos -= input.length;
    this.last = input[input.length - 1] ?? this.last;
    return Float32Array.from(out);
  }
}

export function floatToInt16(f: Float32Array): Int16Array {
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    const s = Math.max(-1, Math.min(1, f[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

export function int16ToFloat(i16: Int16Array): Float32Array {
  const out = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) out[i] = i16[i] / 0x8000;
  return out;
}

export type MicError = 'insecure' | 'denied' | 'no-device' | 'unsupported' | 'failed';

export class MicStartError extends Error {
  constructor(public readonly kind: MicError, message: string) {
    super(message);
  }
}

/**
 * Captures the host microphone and emits 20 ms PCM16 frames at the room's
 * announcement sample rate.
 */
export class MicBroadcaster {
  private stream: MediaStream | null = null;
  private nodes: AudioNode[] = [];
  private seq = 0;
  private pending: number[] = [];
  private resampler: Resampler | null = null;
  private _level = 0;
  private sending = false;

  constructor(private readonly ctx: AudioContext, private readonly sendFrame: (bytes: Uint8Array<ArrayBuffer>) => void) {}

  get level(): number {
    return this._level;
  }

  get active(): boolean {
    return !!this.stream;
  }

  async start(sampleRate: number): Promise<void> {
    if (this.stream) return;
    if (!window.isSecureContext) throw new MicStartError('insecure', 'Announcements need the host screen opened at http://localhost on the phone running EchoLink.');
    if (!navigator.mediaDevices?.getUserMedia) throw new MicStartError('unsupported', 'This browser can’t use the microphone.');
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (err) {
      const name = (err as DOMException).name;
      if (name === 'NotAllowedError' || name === 'SecurityError') throw new MicStartError('denied', 'Microphone access was blocked. Allow it in your browser’s site settings, then try again.');
      if (name === 'NotFoundError' || name === 'OverconstrainedError') throw new MicStartError('no-device', 'No microphone was found on this device.');
      throw new MicStartError('failed', 'The microphone couldn’t start. Close other apps using it and try again.');
    }
    if (this.ctx.state !== 'running') await this.ctx.resume();
    const ctx = this.ctx;
    const src = ctx.createMediaStreamSource(this.stream);
    // Anti-alias before downsampling.
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = Math.min(sampleRate * 0.45, ctx.sampleRate * 0.45);
    const sink = ctx.createGain();
    sink.gain.value = 0; // keep the graph pulling without making the mic audible locally
    src.connect(lp);
    this.resampler = new Resampler(ctx.sampleRate, sampleRate);
    this.pending = [];
    const frameLen = Math.round(sampleRate * 0.02);
    const onChunk = (chunk: Float32Array) => {
      let peak = 0;
      for (let i = 0; i < chunk.length; i++) peak = Math.max(peak, Math.abs(chunk[i]));
      this._level = Math.max(peak, this._level * 0.85);
      const res = this.resampler!.process(chunk);
      for (let i = 0; i < res.length; i++) this.pending.push(res[i]);
      while (this.pending.length >= frameLen) {
        const frame = Float32Array.from(this.pending.splice(0, frameLen));
        if (this.sending) this.sendFrame(encodeMicFrame(this.seq++, sampleRate, floatToInt16(frame)));
      }
    };

    let tap: AudioNode;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      await ctx.audioWorklet.addModule('/mic-worklet.js');
      const node = new AudioWorkletNode(ctx, 'echolink-mic', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
      node.port.onmessage = (e: MessageEvent<Float32Array>) => onChunk(e.data);
      tap = node;
    } else {
      const sp = ctx.createScriptProcessor(1024, 1, 1);
      sp.onaudioprocess = (e) => onChunk(new Float32Array(e.inputBuffer.getChannelData(0)));
      tap = sp;
    }
    lp.connect(tap);
    tap.connect(sink).connect(ctx.destination);
    this.nodes = [src, lp, tap, sink];
    this.sending = true;
  }

  stop(): void {
    this.sending = false;
    for (const n of this.nodes) {
      try {
        n.disconnect();
      } catch {
        /* ignore */
      }
      if (n instanceof AudioWorkletNode) n.port.onmessage = null;
    }
    this.nodes = [];
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this._level = 0;
  }
}

/** Jitter-buffer target from observed inter-arrival jitter (ms). */
export function jitterTarget(jitterMs: number): number {
  return Math.min(250, Math.max(60, 2.5 * jitterMs + 40));
}

/**
 * Plays incoming announcement frames with a small adaptive jitter buffer.
 * Typical mouth-to-speaker delay on a home network: 100–180 ms.
 */
export class AnnouncementReceiver {
  private nextTime = 0;
  private lastArrival = 0;
  private jitter = 10;
  private sources = new Set<AudioBufferSourceNode>();
  framesReceived = 0;
  bufferedMs = 0;

  constructor(private readonly ctx: AudioContext, private readonly out: AudioNode) {}

  push(data: ArrayBuffer): MicFrame | null {
    const frame = decodeMicFrame(data);
    if (!frame || !frame.samples.length) return null;
    this.framesReceived++;
    const nowMs = performance.now();
    const frameMs = (frame.samples.length / frame.sampleRate) * 1000;
    if (this.lastArrival) {
      const dev = Math.abs(nowMs - this.lastArrival - frameMs);
      this.jitter += (dev - this.jitter) / 16;
    }
    this.lastArrival = nowMs;
    const ctx = this.ctx;
    const buf = ctx.createBuffer(1, frame.samples.length, frame.sampleRate);
    buf.getChannelData(0).set(int16ToFloat(frame.samples));
    const target = jitterTarget(this.jitter) / 1000;
    const now = ctx.currentTime;
    if (this.nextTime < now + 0.005) this.nextTime = now + target; // underrun or first frame
    else if (this.nextTime - now > target + 0.25) this.nextTime = now + target; // drifted too far behind live
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.out);
    src.start(this.nextTime);
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
    this.nextTime += buf.duration;
    this.bufferedMs = Math.max(0, (this.nextTime - now) * 1000);
    return frame;
  }

  /** Short two-tone chime so people look up before the host speaks. */
  chime(): void {
    const ctx = this.ctx;
    const t = ctx.currentTime + 0.02;
    [880, 1318.5].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0, t + i * 0.16);
      g.gain.linearRampToValueAtTime(0.25, t + i * 0.16 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.16 + 0.5);
      o.connect(g).connect(this.out);
      o.start(t + i * 0.16);
      o.stop(t + i * 0.16 + 0.55);
    });
  }

  reset(): void {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* ended */
      }
    }
    this.sources.clear();
    this.nextTime = 0;
    this.lastArrival = 0;
  }
}
