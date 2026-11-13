import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Track } from '../shared/protocol.js';

export const ALLOWED_MIME: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/ogg': '.ogg',
  'audio/webm': '.webm',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
};

export const MAX_TRACK_BYTES = 200 * 1024 * 1024;

export class LibraryError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Stores uploaded audio files on disk and serves them with HTTP range support. */
export class Library {
  private tracks = new Map<string, Track>();
  private readonly dir: string;
  private readonly indexFile: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'tracks');
    this.indexFile = path.join(dataDir, 'library.json');
  }

  async init(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    try {
      const raw = JSON.parse(await fs.readFile(this.indexFile, 'utf8')) as Track[];
      for (const t of raw) {
        try {
          await fs.access(this.filePath(t));
          this.tracks.set(t.id, t);
        } catch {
          /* file vanished; drop entry */
        }
      }
    } catch {
      /* first run */
    }
  }

  list(): Track[] {
    return [...this.tracks.values()].sort((a, b) => a.addedAt - b.addedAt);
  }

  get(id: string): Track | undefined {
    return this.tracks.get(id);
  }

  private filePath(t: Pick<Track, 'id' | 'mime'>): string {
    return path.join(this.dir, t.id + (ALLOWED_MIME[t.mime] ?? '.bin'));
  }

  private async persist(): Promise<void> {
    const tmp = this.indexFile + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(this.list(), null, 1));
    await fs.rename(tmp, this.indexFile);
  }

  /** Streams a request body to disk. Metadata comes from headers set by the host UI. */
  async addFromRequest(req: IncomingMessage): Promise<Track> {
    const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_MIME[mime]) throw new LibraryError(415, `Unsupported audio type "${mime || 'unknown'}". Use MP3, M4A, AAC, WAV, OGG, FLAC or WebM.`);
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > MAX_TRACK_BYTES) throw new LibraryError(413, 'File is larger than 200 MB.');
    const decode = (h: string | string[] | undefined) => {
      try {
        return decodeURIComponent(String(h ?? '')).slice(0, 200);
      } catch {
        return String(h ?? '').slice(0, 200);
      }
    };
    const track: Track = {
      id: randomBytes(8).toString('hex'),
      title: decode(req.headers['x-track-title']) || 'Untitled',
      artist: decode(req.headers['x-track-artist']),
      durationMs: Math.max(0, Math.round(Number(req.headers['x-track-duration'] ?? 0)) || 0),
      size: 0,
      mime,
      addedAt: Date.now(),
    };
    const dest = this.filePath(track);
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(dest);
      let size = 0;
      let failed = false;
      const fail = (err: Error) => {
        if (failed) return;
        failed = true;
        out.destroy();
        fs.unlink(dest).catch(() => undefined);
        reject(err);
      };
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_TRACK_BYTES) {
          req.destroy();
          fail(new LibraryError(413, 'File is larger than 200 MB.'));
        }
      });
      req.on('aborted', () => fail(new LibraryError(400, 'Upload was interrupted.')));
      req.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => {
        if (failed) return;
        if (size === 0) return fail(new LibraryError(400, 'The file is empty.'));
        track.size = size;
        resolve();
      });
      req.pipe(out);
    });
    this.tracks.set(track.id, track);
    await this.persist();
    return track;
  }

  async updateDuration(id: string, durationMs: number): Promise<boolean> {
    const t = this.tracks.get(id);
    if (!t || !(durationMs > 0) || Math.abs(t.durationMs - durationMs) < 50) return false;
    t.durationMs = Math.round(durationMs);
    await this.persist();
    return true;
  }

  async remove(id: string): Promise<boolean> {
    const t = this.tracks.get(id);
    if (!t) return false;
    this.tracks.delete(id);
    await fs.unlink(this.filePath(t)).catch(() => undefined);
    await this.persist();
    return true;
  }

  /** Serves a track with Range support so clients can fetch progressively. */
  serve(id: string, req: IncomingMessage, res: ServerResponse): void {
    const t = this.tracks.get(id);
    if (!t) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Track not found');
      return;
    }
    const total = t.size;
    const headers: Record<string, string | number> = {
      'content-type': t.mime,
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=86400, immutable',
    };
    const range = req.headers.range;
    let start = 0;
    let end = total - 1;
    let status = 200;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m || (m[1] === '' && m[2] === '')) {
        res.writeHead(416, { 'content-range': `bytes */${total}` }).end();
        return;
      }
      if (m[1] === '') {
        start = Math.max(0, total - Number(m[2]));
      } else {
        start = Number(m[1]);
        if (m[2] !== '') end = Math.min(total - 1, Number(m[2]));
      }
      if (start > end || start >= total) {
        res.writeHead(416, { 'content-range': `bytes */${total}` }).end();
        return;
      }
      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${total}`;
    }
    headers['content-length'] = end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(this.filePath(t), { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }
}
