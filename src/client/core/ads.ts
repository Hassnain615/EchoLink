import type { PlaybackStatus, Tier } from '../../shared/protocol.js';

/**
 * Ad policy and providers for the free tier.
 *
 * Hard rule: no ad is ever visible while music is playing (or starting) or while
 * a live announcement is on air. Every render path goes through canShowAds().
 */
export interface AdContext {
  tier: Tier;
  playback: PlaybackStatus;
  announcementLive: boolean;
}

export function canShowAds(c: AdContext): boolean {
  if (c.tier !== 'free') return false;
  if (c.announcementLive) return false;
  return c.playback === 'stopped' || c.playback === 'paused';
}

export interface AdCreative {
  id: string;
  title: string;
  body: string;
  cta: string;
  clickUrl: string;
  imageUrl?: string;
  /** House ads can trigger in-app actions instead of opening a link. */
  action?: 'open-premium';
  sponsored: boolean;
}

export interface AdProvider {
  readonly name: string;
  next(placement: 'banner'): Promise<AdCreative | null>;
  impression?(ad: AdCreative): void;
}

const HOUSE: AdCreative[] = [
  { id: 'h-premium-guests', title: 'Bring the whole party', body: 'Premium connects up to 24 phones at once instead of 3.', cta: 'See Premium', clickUrl: '', action: 'open-premium', sponsored: false },
  { id: 'h-premium-voice', title: 'Studio-clear announcements', body: 'Premium broadcasts your voice at 48 kHz, with no ads anywhere.', cta: 'See Premium', clickUrl: '', action: 'open-premium', sponsored: false },
  { id: 'h-tip-bt', title: 'Using a Bluetooth speaker?', body: 'Bluetooth adds delay. Guests can fix it under Sync settings.', cta: 'Got it', clickUrl: '', sponsored: false },
];

/** Built-in promotions; works fully offline on a hotspot. */
export class HouseAdProvider implements AdProvider {
  readonly name = 'house';
  private i = Math.floor(Math.random() * HOUSE.length);
  async next(): Promise<AdCreative | null> {
    return HOUSE[this.i++ % HOUSE.length];
  }
}

/**
 * Generic network ad provider. The endpoint returns JSON:
 *   { "id", "title", "body", "cta", "clickUrl", "imageUrl"?, "impressionUrl"? }
 * Used only when the device has internet; falls back to house ads otherwise.
 */
export class NetworkAdProvider implements AdProvider {
  readonly name = 'network';
  private impressionUrls = new Map<string, string>();
  constructor(private readonly endpoint: string, private readonly timeoutMs = 3000) {}

  async next(placement: 'banner'): Promise<AdCreative | null> {
    if (!navigator.onLine) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const url = new URL(this.endpoint);
      url.searchParams.set('placement', placement);
      url.searchParams.set('app', 'echolink');
      const res = await fetch(url, { signal: ctrl.signal, mode: 'cors', credentials: 'omit' });
      if (!res.ok) return null;
      const j = (await res.json()) as Partial<AdCreative> & { impressionUrl?: string };
      if (!j.id || !j.title || !j.clickUrl || !/^https:\/\//.test(j.clickUrl)) return null;
      if (j.impressionUrl) this.impressionUrls.set(j.id, j.impressionUrl);
      return {
        id: String(j.id), title: String(j.title).slice(0, 60), body: String(j.body ?? '').slice(0, 140),
        cta: String(j.cta ?? 'Learn more').slice(0, 24), clickUrl: j.clickUrl,
        imageUrl: j.imageUrl && /^https:\/\//.test(j.imageUrl) ? j.imageUrl : undefined, sponsored: true,
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  impression(ad: AdCreative): void {
    const u = this.impressionUrls.get(ad.id);
    if (u && /^https:\/\//.test(u)) void fetch(u, { mode: 'no-cors', credentials: 'omit', keepalive: true }).catch(() => undefined);
  }
}

/** Chooses a provider, rotates creatives, and enforces the frequency cap. */
export class AdManager {
  private readonly providers: AdProvider[];
  private lastShown = 0;
  constructor(adEndpoint: string, private readonly minIntervalMs = 45000) {
    this.providers = adEndpoint ? [new NetworkAdProvider(adEndpoint), new HouseAdProvider()] : [new HouseAdProvider()];
  }

  async fetch(ctx: AdContext): Promise<AdCreative | null> {
    if (!canShowAds(ctx)) return null;
    for (const p of this.providers) {
      const ad = await p.next('banner');
      if (ad) return ad;
    }
    return null;
  }

  shouldRotate(now = Date.now()): boolean {
    return now - this.lastShown >= this.minIntervalMs;
  }

  markShown(ad: AdCreative, now = Date.now()): void {
    this.lastShown = now;
    for (const p of this.providers) p.impression?.(ad);
  }
}
