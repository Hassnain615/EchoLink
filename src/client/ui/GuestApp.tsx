import { useState } from 'react';
import { Button, ConnBadge, IconButton, NowPlayingTitle, OnAirBanner, ProgressRow, Sheet, Slider, Toasts } from './common.js';
import { SyncRing } from './SyncRing.js';
import { AdSlot } from './AdSlot.js';
import { Icon } from './icons.js';
import { useAppState, useSession } from './context.js';

export function JoinScreen() {
  const session = useSession();
  const st = useAppState();
  const host = st.role === 'host';
  const [name, setName] = useState(st.myName);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const needPin = !host && !!st.info?.pinRequired;
  return (
    <div className="app join">
      <div className="join__mark" aria-hidden="true">
        <span /><span /><span />
      </div>
      <h1 className="join__title">{host ? 'Start your room' : st.info?.name ?? 'EchoLink'}</h1>
      <p className="join__lede">
        {host
          ? 'This phone becomes the host. It plays music to every linked phone in sync and can make live announcements.'
          : 'Join to play the host’s music on this phone, in sync with everyone else.'}
      </p>
      <form
        className="join__form"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          void session.join({ name, pin: needPin ? pin : undefined }).finally(() => setBusy(false));
        }}
      >
        <label className="field">
          <span>{host ? 'Your name (shown to guests)' : 'Your name'}</span>
          <input value={name} maxLength={32} onChange={(e) => setName((e.target as HTMLInputElement).value)} placeholder={host ? 'Host' : 'e.g. Sara’s phone'} autoComplete="nickname" />
        </label>
        {needPin && (
          <label className="field">
            <span>Room PIN</span>
            <input value={pin} inputMode="numeric" maxLength={8} onChange={(e) => setPin((e.target as HTMLInputElement).value.replace(/\D/g, ''))} required />
          </label>
        )}
        <Button type="submit" wide disabled={busy || (needPin && pin.length < 4)}>{host ? 'Start room' : 'Join room'}</Button>
      </form>
      <p className="join__foot">{host ? 'Keep this screen open while the party runs.' : 'Turn your volume up and keep this screen on.'}</p>
    </div>
  );
}

export function FatalScreen() {
  const session = useSession();
  const st = useAppState();
  return (
    <div className="app join">
      <Icon name="wifi" size={44} />
      <h1 className="join__title">{st.fatal?.title}</h1>
      <p className="join__lede">{st.fatal?.message}</p>
      {st.fatal?.canRetry && <Button onClick={() => session.retry()}>Try again</Button>}
    </div>
  );
}

/** Shown when the connection failed for a reason that needs the guest to act. */
function ConnProblem() {
  const session = useSession();
  const st = useAppState();
  const [pin, setPin] = useState('');
  if (st.conn !== 'failed' || !st.connError) return null;
  const e = st.connError;
  return (
    <div className="problem" role="alert">
      <strong>{e.message}</strong>
      {e.code === 'bad-pin' ? (
        <form className="row" onSubmit={(ev) => { ev.preventDefault(); session.retry(pin); }}>
          <input aria-label="Room PIN" value={pin} inputMode="numeric" maxLength={8} onChange={(ev) => setPin((ev.target as HTMLInputElement).value.replace(/\D/g, ''))} />
          <Button type="submit" disabled={pin.length < 4}>Join</Button>
        </form>
      ) : e.code === 'version' ? (
        <Button onClick={() => location.reload()}>Reload</Button>
      ) : e.code === 'room-full' ? (
        <Button onClick={() => session.retry()}>Try again</Button>
      ) : null}
    </div>
  );
}

export function GuestApp() {
  const session = useSession();
  const st = useAppState();
  const [syncOpen, setSyncOpen] = useState(false);
  const [lat, setLat] = useState(st.latencyOffsetMs);
  const track = st.library.find((t) => t.id === st.playback.trackId);
  const progress = () => {
    const d = track?.durationMs || session.player.durationMs(st.playback.trackId);
    return d ? session.positionMs() / d : 0;
  };
  const err = Math.abs(Math.round(st.syncErrorMs));
  const syncText = st.conn !== 'open' ? '' : !st.clockSynced ? 'Syncing clock…' : st.playback.status === 'playing' ? `In sync, ${err} ms` : 'Clock synced';

  return (
    <div className="app app--guest">
      <header className="topbar">
        <div className="topbar__room">
          <strong>{st.settings.name || st.info?.name || 'EchoLink'}</strong>
          <ConnBadge />
        </div>
        <div className="topbar__actions">
          <IconButton icon="sync" label="Sync settings" onClick={() => setSyncOpen(true)} />
          <IconButton icon="leave" label="Leave room" onClick={() => session.leave()} />
        </div>
      </header>
      <OnAirBanner />
      <ConnProblem />
      <main className="content now">
        <div className="now__ring">
          <SyncRing level={() => session.player.level()} progress={progress} devices={st.devices} selfId={st.deviceId} live={st.announcement.live} active={st.playback.status === 'playing'} />
          <div className="now__ring-center">
            {st.hostMuted ? (
              <>
                <Icon name="mute" size={30} />
                <span className="now__count-label">Muted by host</span>
              </>
            ) : (
              <>
                <span className="now__sync">{syncText || '—'}</span>
                <span className="now__count-label">{st.devices.filter((d) => d.connected).length} phones linked</span>
              </>
            )}
          </div>
        </div>
        <NowPlayingTitle />
        <ProgressRow seekable={false} />
        <div className="guest-vol">
          <Icon name={st.localVolume === 0 ? 'mute' : 'volume'} size={20} />
          <Slider label="Volume on this phone" value={st.localVolume} onChange={(v) => session.setLocalVolume(v)} />
        </div>
        <AdSlot />
      </main>
      <Sheet open={syncOpen} onClose={() => setSyncOpen(false)} title="Sync settings">
        <div className="stack">
          <p className="muted">If this phone sounds early or late next to the others, nudge it here. Bluetooth speakers and headphones usually need +150 to +250 ms.</p>
          <div className="latency">
            <span className="latency__value">{lat > 0 ? '+' : ''}{lat} ms</span>
            <Slider label="Latency adjustment" value={lat} min={-300} max={500} step={5} onChange={setLat} onCommit={(v) => session.setLatencyOffset(v)} />
            <div className="latency__ends"><span>Play later</span><span>Play earlier</span></div>
          </div>
          <div className="row">
            <Button variant="quiet" onClick={() => { setLat(0); session.setLatencyOffset(0); }}>Reset</Button>
            <Button variant="quiet" icon="sync" onClick={() => { session.resync(); session.toast('Resynced', 'success'); }}>Resync now</Button>
          </div>
          <dl className="stats">
            <div><dt>Network ping</dt><dd>{st.rttMs} ms</dd></div>
            <div><dt>Sync accuracy</dt><dd>{st.playback.status === 'playing' ? `${err} ms` : '—'}</dd></div>
            <div><dt>Device</dt><dd>{st.myName}</dd></div>
          </dl>
        </div>
      </Sheet>
      <Toasts />
    </div>
  );
}
