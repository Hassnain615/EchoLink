import { useEffect, useMemo, useRef, useState } from 'react';
import { AdManager, canShowAds, type AdCreative } from '../core/ads.js';
import { useAppState } from './context.js';

let manager: AdManager | null = null;

/**
 * Free-tier ad banner. Renders nothing while music plays or starts, during a live
 * announcement, or on Premium — checked on every render, so an ad disappears the
 * instant playback begins.
 */
export function AdSlot({ onPremium }: { onPremium?: () => void }) {
  const st = useAppState();
  const allowed = canShowAds({ tier: st.tier, playback: st.playback.status, announcementLive: st.announcement.live });
  const mgr = useMemo(() => (manager ??= new AdManager(st.info?.adEndpoint ?? '')), [st.info?.adEndpoint]);
  const [ad, setAd] = useState<AdCreative | null>(null);
  const ctxRef = useRef({ tier: st.tier, playback: st.playback.status, announcementLive: st.announcement.live });
  ctxRef.current = { tier: st.tier, playback: st.playback.status, announcementLive: st.announcement.live };

  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    const load = async () => {
      const next = await mgr.fetch(ctxRef.current);
      // Re-check: playback may have started while the request was in flight.
      if (cancelled || !next || !canShowAds(ctxRef.current)) return;
      setAd(next);
      mgr.markShown(next);
    };
    if (!ad || mgr.shouldRotate()) void load();
    const id = window.setInterval(() => void load(), 45000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [allowed, mgr]);

  if (!allowed || !ad) return null;
  const onClick = () => {
    if (ad.action === 'open-premium') return onPremium?.();
    if (ad.clickUrl) window.open(ad.clickUrl, '_blank', 'noopener,noreferrer');
  };
  return (
    <aside className="ad" aria-label={ad.sponsored ? 'Sponsored' : 'From EchoLink'}>
      {ad.imageUrl && <img src={ad.imageUrl} alt="" className="ad__img" />}
      <div className="ad__text">
        <small>{ad.sponsored ? 'Sponsored' : 'From EchoLink'}</small>
        <strong>{ad.title}</strong>
        <span>{ad.body}</span>
      </div>
      {(ad.clickUrl || ad.action) && (
        <button type="button" className="btn btn--quiet ad__cta" onClick={onClick}>
          {ad.cta}
        </button>
      )}
    </aside>
  );
}
