import { useMemo, useState } from 'react';
import { qrToSvg } from '../../shared/qr.js';
import { FREE_MAX_GUESTS, PREMIUM_MAX_GUESTS } from '../../shared/protocol.js';
import { Button, Sheet } from './common.js';
import { Icon } from './icons.js';
import { useAppState, useSession } from './context.js';

/** Where the "Get Premium" button sends people. Set to your store / checkout page. */
export const PREMIUM_PURCHASE_URL = 'https://echolink.app/premium';

export function QrSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const st = useAppState();
  const session = useSession();
  const [idx, setIdx] = useState(0);
  const url = st.joinUrls[idx] ?? st.joinUrls[0] ?? '';
  const svg = useMemo(() => (url ? qrToSvg(url, { fg: '#000814', bg: '#ffffff', margin: 3 }) : ''), [url]);
  return (
    <Sheet open={open} onClose={onClose} title="Invite phones">
      {url ? (
        <div className="qr">
          <div className="qr__tile" dangerouslySetInnerHTML={{ __html: svg }} />
          <p className="qr__hint">Guests open their camera, point it at the code, and tap the link. Everyone has to be on the same Wi-Fi or this phone’s hotspot.</p>
          <code className="qr__url">{url}</code>
          {st.joinUrls.length > 1 && (
            <div className="qr__alts">
              <span>Code not working? Try another network address:</span>
              <div className="chips">
                {st.joinUrls.map((u, i) => (
                  <button key={u} type="button" className={`chip${i === idx ? ' chip--on' : ''}`} onClick={() => setIdx(i)}>
                    {new URL(u).hostname}
                  </button>
                ))}
              </div>
            </div>
          )}
          {st.settings.pin && <p className="qr__pin">Room PIN: <strong>{st.settings.pin}</strong></p>}
          <Button variant="quiet" icon="link" onClick={() => {
              if (navigator.clipboard) void navigator.clipboard.writeText(url).then(() => session.toast('Link copied', 'success'), () => session.toast('Copy isn’t allowed here. Long-press the link instead.', 'error'));
              else session.toast('Copy isn’t allowed here. Long-press the link instead.', 'error');
            }}>
            Copy link
          </Button>
        </div>
      ) : (
        <div className="empty">
          <Icon name="wifi" size={36} />
          <p>No Wi-Fi or hotspot address found. Turn on Wi-Fi or your phone’s hotspot. The code appears here automatically.</p>
        </div>
      )}
    </Sheet>
  );
}

export function PremiumSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const session = useSession();
  const st = useAppState();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const premium = st.tier === 'premium';
  const rows: Array<[string, string, string]> = [
    ['Connected phones', `${FREE_MAX_GUESTS} guests`, `${PREMIUM_MAX_GUESTS} guests`],
    ['Announcement quality', '16 kHz voice', '48 kHz studio'],
    ['Ads', 'When music is stopped', 'Never'],
    ['Sync, queue, reconnect', 'Included', 'Included'],
  ];
  const activate = async () => {
    setBusy(true);
    const r = await session.activateLicense(key);
    setBusy(false);
    setMsg({ ok: r.ok, text: r.message });
    if (r.ok) setKey('');
  };
  return (
    <Sheet open={open} onClose={onClose} title={premium ? 'EchoLink Premium' : 'Upgrade to Premium'}>
      <table className="plans">
        <thead>
          <tr>
            <th />
            <th className={!premium ? 'plans__current' : undefined}>Free</th>
            <th className={premium ? 'plans__current' : undefined}>Premium</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([k, a, b]) => (
            <tr key={k}>
              <th scope="row">{k}</th>
              <td>{a}</td>
              <td>{b}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {premium ? (
        <div className="stack">
          <p className="muted">Premium is active on this host. Everyone in your room gets it.</p>
          <Button variant="quiet" onClick={() => void session.activateLicense('').then((r) => setMsg({ ok: r.ok, text: r.message }))}>Remove license from this phone</Button>
        </div>
      ) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void activate(); }}>
          <Button onClick={() => window.open(PREMIUM_PURCHASE_URL, '_blank', 'noopener')} icon="crown" wide>Get Premium</Button>
          <label className="field">
            <span>Already have a license key?</span>
            <input value={key} onChange={(e) => setKey((e.target as HTMLInputElement).value)} placeholder="ELK1.…" autoComplete="off" spellCheck={false} />
          </label>
          <Button type="submit" variant="quiet" disabled={!key.trim() || busy}>{busy ? 'Activating…' : 'Activate'}</Button>
        </form>
      )}
      {msg && <p className={msg.ok ? 'note note--ok' : 'note note--err'} role="status">{msg.text}</p>}
    </Sheet>
  );
}
