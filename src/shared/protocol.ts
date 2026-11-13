// EchoLink wire protocol shared by the Host Engine and the PWA client.
// JSON messages travel as WebSocket text frames; live microphone audio
// travels as binary frames (see encodeMicFrame / decodeMicFrame).

export const PROTOCOL_VERSION = 2;

export type Role = 'host' | 'guest';
export type Tier = 'free' | 'premium';
export type PlaybackStatus = 'stopped' | 'preparing' | 'playing' | 'paused';
export type RepeatMode = 'off' | 'all' | 'one';

export interface Track {
  id: string;
  title: string;
  artist: string;
  durationMs: number;
  size: number;
  mime: string;
  addedAt: number;
}

export interface PlaybackState {
  status: PlaybackStatus;
  trackId: string | null;
  /** Server time (ms) at which track position 0 is/was audible. Valid while playing. */
  startAtServer: number;
  /** Position in ms while paused/preparing. */
  positionMs: number;
  /** Increments on every transport change so clients can discard stale schedules. */
  epoch: number;
  nextTrackId: string | null;
}

export interface DeviceInfo {
  id: string;
  name: string;
  role: Role;
  platform: string;
  connected: boolean;
  muted: boolean;
  volume: number; // 0..1, host-controlled per-device
  rttMs: number;
  syncErrorMs: number;
  ready: boolean;
  joinedAt: number;
  lastSeen: number;
}

export interface RoomSettings {
  name: string;
  locked: boolean;
  pin: string; // '' = no pin
  shuffle: boolean;
  repeat: RepeatMode;
}

export interface AnnouncementState {
  live: boolean;
  sampleRate: number;
  startedAt: number;
}

export interface RoomSnapshot {
  roomId: string;
  settings: RoomSettings;
  tier: Tier;
  maxGuests: number;
  library: Track[];
  queue: string[]; // track ids in play order
  queueIndex: number;
  playback: PlaybackState;
  devices: DeviceInfo[];
  announcement: AnnouncementState;
  joinUrls: string[];
}

// ---------- client -> server ----------
export type ClientMessage =
  | { t: 'hello'; v: number; deviceId: string; name: string; platform: string; hostToken?: string; pin?: string }
  | { t: 'ping'; c: number }
  | { t: 'status'; ready: boolean; trackId: string | null; syncErrorMs: number; rttMs: number; durationMs?: number }
  | { t: 'cmd'; cmd: HostCommand };

export type HostCommand =
  | { k: 'play'; trackId?: string }
  | { k: 'pause' }
  | { k: 'resume' }
  | { k: 'stop' }
  | { k: 'seek'; positionMs: number }
  | { k: 'next' }
  | { k: 'prev' }
  | { k: 'queue-set'; queue: string[] }
  | { k: 'queue-add'; trackId: string }
  | { k: 'queue-remove'; index: number }
  | { k: 'queue-move'; from: number; to: number }
  | { k: 'track-remove'; trackId: string }
  | { k: 'device-kick'; deviceId: string }
  | { k: 'device-mute'; deviceId: string; muted: boolean }
  | { k: 'device-volume'; deviceId: string; volume: number }
  | { k: 'device-rename'; deviceId: string; name: string }
  | { k: 'settings'; settings: Partial<RoomSettings> }
  | { k: 'announce-start'; sampleRate: number }
  | { k: 'announce-stop' };

// ---------- server -> client ----------
export type ServerMessage =
  | { t: 'welcome'; deviceId: string; role: Role; snapshot: RoomSnapshot; serverTime: number }
  | { t: 'pong'; c: number; s: number }
  | { t: 'snapshot'; snapshot: RoomSnapshot }
  | { t: 'playback'; playback: PlaybackState; queueIndex: number }
  | { t: 'devices'; devices: DeviceInfo[] }
  | { t: 'library'; library: Track[]; queue: string[]; queueIndex: number }
  | { t: 'announcement'; announcement: AnnouncementState }
  | { t: 'you'; muted: boolean; volume: number; name: string }
  | { t: 'error'; code: ErrorCode; message: string }
  | { t: 'kicked'; reason: string };

export type ErrorCode =
  | 'bad-request'
  | 'not-host'
  | 'room-full'
  | 'room-locked'
  | 'bad-pin'
  | 'version'
  | 'not-found'
  | 'host-taken';

// ---------- binary mic frames ----------
// [0]      u8  frame type (1 = mic pcm16)
// [1..4]   u32 sequence number (LE)
// [5..8]   u32 sample rate (LE)
// [9..]    i16 mono PCM samples (LE)
export const MIC_FRAME_TYPE = 1;
export const MIC_HEADER_BYTES = 9;

export function encodeMicFrame(seq: number, sampleRate: number, samples: Int16Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(MIC_HEADER_BYTES + samples.length * 2));
  const view = new DataView(out.buffer);
  view.setUint8(0, MIC_FRAME_TYPE);
  view.setUint32(1, seq >>> 0, true);
  view.setUint32(5, sampleRate >>> 0, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(MIC_HEADER_BYTES + i * 2, samples[i], true);
  return out;
}

export interface MicFrame {
  seq: number;
  sampleRate: number;
  samples: Int16Array;
}

export function decodeMicFrame(buf: ArrayBuffer | Uint8Array): MicFrame | null {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength < MIC_HEADER_BYTES || (bytes.byteLength - MIC_HEADER_BYTES) % 2 !== 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== MIC_FRAME_TYPE) return null;
  const seq = view.getUint32(1, true);
  const sampleRate = view.getUint32(5, true);
  if (sampleRate < 8000 || sampleRate > 96000) return null;
  const n = (bytes.byteLength - MIC_HEADER_BYTES) / 2;
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) samples[i] = view.getInt16(MIC_HEADER_BYTES + i * 2, true);
  return { seq, sampleRate, samples };
}

/** Current track position (ms) for a playback state at a given server time. */
export function positionAt(p: PlaybackState, serverNow: number): number {
  if (p.status === 'playing') return Math.max(0, serverNow - p.startAtServer);
  return p.positionMs;
}

export const FREE_MAX_GUESTS = 3;
export const PREMIUM_MAX_GUESTS = 24;
export const MIC_RATE_FREE = 16000;
export const MIC_RATE_PREMIUM = 48000;
