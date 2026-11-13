import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { DeviceInfo, RepeatMode } from '../../shared/protocol.js';
import { Button, ConnBadge, IconButton, NowPlayingTitle, OnAirBanner, ProgressRow, Sheet, Slider, Toasts, Toggle } from './common.js';
import { SyncRing } from './SyncRing.js';
import { AdSlot } from './AdSlot.js';
import { PremiumSheet, QrSheet } from './sheets.js';
import { Icon } from './icons.js';
import { formatTime, useAppState, useSession } from './context.js';

type Tab = 'now' | 'music' | 'devices' | 'settings';

export function HostApp() {
  const st = useAppState();
  const [tab, setTab] = useState<Tab>('now');
  const [qr, setQr] = useState(false);
  const [premium, setPremium] = useState(false);
  const guests = st.devices.filter((d) => d.role === 'guest' && d.connected).length;

  return (
    <div className="app app--host">
      <header className="topbar">
        <div className="topbar__room">
          <strong>{st.settings.name || 'EchoLink'}</strong>
          <ConnBadge />
        </div>
        <div className="topbar__actions">
          {st.tier === 'premium' ? (
            <span className="badge badge--premium"><Icon name="crown" size={14} />Premium</span>
          ) : (
            <button type="button" className="badge badge--upgrade" onClick={() => setPremium(true)}>Upgrade</button>
          )}
          <button type="button" className="invite" onClick={() => setQr(true)}>
            <Icon name="qr" size={18} />
            <span>Invite</span>
          </button>
        </div>
      </header>
      <OnAirBanner />
      <main className="content">
        {tab === 'now' && <NowTab guests={guests} onInvite={() => setQr(true)} onPremium={() => setPremium(true)} />}
        {tab === 'music' && <MusicTab onPremium={() => setPremium(true)} />}
        {tab === 'devices' && <DevicesTab onPremium={() => setPremium(true)} onInvite={() => setQr(true)} />}
        {tab === 'settings' && <SettingsTab onPremium={() => setPremium(true)} />}
      </main>
      <TabBar tab={tab} setTab={setTab} guests={guests} />
      <QrSheet open={qr} onClose={() => setQr(false)} />
      <PremiumSheet open={premium} onClose={() => setPremium(false)} />
      <Toasts />
    </div>
  );
}

function TabBar({ tab, setTab, guests }: { tab: Tab; setTab: (t: Tab) => void; guests: number }) {
  const item = (id: Tab, icon: string, label: string, extra?: number) => (
    <button type="button" className={`tab${tab === id ? ' tab--on' : ''}`} onClick={() => setTab(id)} aria-current={tab === id ? 'page' : undefined}>
      <span className="tab__icon">
        <Icon name={icon} size={22} />
        {!!extra && <span className="tab__count">{extra}</span>}
      </span>
      <span>{label}</span>
    </button>
  );
  return (
    <nav className="tabbar" aria-label="Host sections">
      {item('now', 'now', 'Playing')}
      {item('music', 'music', 'Music')}
      <MicButton />
      {item('devices', 'devices', 'Phones', guests)}
      {item('settings', 'settings', 'Room')}
    </nav>
  );
}

/** Hold to talk; a quick tap toggles a hands-free announcement. */
function MicButton() {
  const session = useSession();
  const st = useAppState();
  const downAt = useRef(0);
  const holding = useRef(false);
  const onDown = (e: PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    (e.currentTarget as HTMLButtonElement).setPointerCapture?.(e.pointerId);
    downAt.current = performance.now();
    if (!st.announcing) {
      holding.current = true;
      void session.startAnnouncing();
    } else holding.current = false;
  };
  const onUp = () => {
    const held = performance.now() - downAt.current;
    if (holding.current) {
      holding.current = false;
      if (held > 450) session.stopAnnouncing(); // push-to-talk release
      // short tap: stay live until tapped again
    } else if (st.announcing) session.stopAnnouncing();
  };
  const scale = 1 + st.micLevel * 0.35;
  return (
    <button
      type="button"
      className={`mic${st.announcing ? ' mic--live' : ''}`}
      onPointerDown={onDown}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onKeyDown={(e) => {
        if ((e.key === ' ' || e.key === 'Enter') && !st.announcing) {
          e.preventDefault();
          void session.startAnnouncing();
        } else if ((e.key === ' ' || e.key === 'Enter') && st.announcing) {
          e.preventDefault();
          session.stopAnnouncing();
        }
      }}
      onContextMenu={(e) => e.preventDefault()}
      aria-pressed={st.announcing}
      aria-label={st.announcing ? 'Stop announcement' : 'Announce. Hold to talk, or tap to stay live'}
    >
      <span className="mic__halo" style={{ transform: `scale(${scale})` }} />
      <Icon name="mic" size={28} />
      <span className="mic__label">{st.announcing ? 'Live' : 'Talk'}</span>
    </button>
  );
}

function NowTab({ guests, onInvite, onPremium }: { guests: number; onInvite: () => void; onPremium: () => void }) {
  const session = useSession();
  const st = useAppState();
  const s = st.playback.status;
  const playing = s === 'playing' || s === 'preparing';
  const track = st.library.find((t) => t.id === st.playback.trackId);
  const progress = () => {
    const d = track?.durationMs || session.player.durationMs(st.playback.trackId);
    return d ? session.positionMs() / d : 0;
  };
  const repeatNext: Record<RepeatMode, RepeatMode> = { off: 'all', all: 'one', one: 'off' };
  return (
    <section className="now">
      <div className="now__ring">
        <SyncRing level={() => session.player.level()} progress={progress} devices={st.devices} selfId={st.deviceId} live={st.announcement.live} active={s === 'playing'} />
        <div className="now__ring-center">
          <span className="now__count">{guests}</span>
          <span className="now__count-label">{guests === 1 ? 'phone linked' : 'phones linked'}</span>
        </div>
      </div>
      <NowPlayingTitle />
      <ProgressRow seekable />
      <div className="transport">
        <IconButton icon="shuffle" label={st.settings.shuffle ? 'Shuffle on' : 'Shuffle off'} pressed={st.settings.shuffle} onClick={() => session.cmd({ k: 'settings', settings: { shuffle: !st.settings.shuffle } })} />
        <IconButton icon="prev" label="Previous" size="lg" onClick={() => session.cmd({ k: 'prev' })} disabled={!st.queue.length} />
        <IconButton
          icon={playing ? 'pause' : 'play'}
          label={playing ? 'Pause' : 'Play'}
          size="xl"
          variant="solid"
          disabled={!st.library.length}
          onClick={() => session.cmd(playing ? { k: 'pause' } : s === 'paused' ? { k: 'resume' } : { k: 'play' })}
        />
        <IconButton icon="next" label="Next" size="lg" onClick={() => session.cmd({ k: 'next' })} disabled={!st.queue.length} />
        <button
          type="button"
          className={`icon-btn icon-btn--md icon-btn--ghost repeat repeat--${st.settings.repeat}`}
          aria-label={`Repeat: ${st.settings.repeat}`}
          title={`Repeat: ${st.settings.repeat}`}
          aria-pressed={st.settings.repeat !== 'off'}
          onClick={() => session.cmd({ k: 'settings', settings: { repeat: repeatNext[st.settings.repeat] } })}
        >
          <Icon name="repeat" size={22} />
          {st.settings.repeat === 'one' && <span className="repeat__one">1</span>}
        </button>
      </div>
      {!st.library.length && <p className="hint">Open Music and add songs from this phone to get started.</p>}
      {st.library.length > 0 && guests === 0 && (
        <button type="button" className="hint hint--action" onClick={onInvite}>No phones linked yet. Show the invite code.</button>
      )}
      <AdSlot onPremium={onPremium} />
    </section>
  );
}

function MusicTab({ onPremium }: { onPremium: () => void }) {
  const session = useSession();
  const st = useAppState();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const byId = new Map(st.library.map((t) => [t.id, t]));
  const queued = new Set(st.queue);
  const notQueued = st.library.filter((t) => !queued.has(t.id));
  const confirmTrack = confirm ? byId.get(confirm) : undefined;

  return (
    <section className="music">
      <div className="section-head">
        <h2>Up next</h2>
        <Button icon="upload" onClick={() => fileRef.current?.click()}>Add songs</Button>
        <input
          ref={fileRef}
          type="file"
          accept="audio/*,.mp3,.m4a,.aac,.wav,.ogg,.flac"
          multiple
          hidden
          onChange={(e) => {
            const input = e.target as HTMLInputElement;
            if (input.files?.length) void session.uploadFiles(input.files);
            input.value = '';
          }}
        />
      </div>
      {st.uploads.length > 0 && (
        <ul className="uploads">
          {st.uploads.map((u) => (
            <li key={u.id} className={u.error ? 'upload upload--err' : 'upload'}>
              <span className="upload__name">{u.name}</span>
              <span className="upload__state">{u.error ?? `${Math.round(u.progress * 100)}%`}</span>
              <span className="upload__bar" style={{ width: `${u.progress * 100}%` }} />
            </li>
          ))}
        </ul>
      )}
      {st.queue.length === 0 && st.uploads.length === 0 ? (
        <div className="empty">
          <Icon name="music" size={36} />
          <p>Your queue is empty. Add MP3, M4A, WAV, OGG or FLAC files from this phone. Guests stream them straight from here.</p>
        </div>
      ) : (
        <ol className="tracks">
          {st.queue.map((id, i) => {
            const t = byId.get(id);
            if (!t) return null;
            const current = i === st.queueIndex;
            return (
              <li key={`${id}-${i}`} className={`track${current ? ' track--current' : ''}`}>
                <button type="button" className="track__main" onClick={() => session.cmd({ k: 'play', trackId: id })} aria-label={`Play ${t.title}`}>
                  <span className="track__idx">{current && st.playback.status === 'playing' ? <span className="eq" aria-hidden="true"><i /><i /><i /></span> : i + 1}</span>
                  <span className="track__text">
                    <strong>{t.title}</strong>
                    <small>{[t.artist, t.durationMs ? formatTime(t.durationMs) : ''].filter(Boolean).join('  ')}</small>
                  </span>
                </button>
                <span className="track__tools">
                  <IconButton icon="up" label="Move up" size="sm" disabled={i === 0} onClick={() => session.cmd({ k: 'queue-move', from: i, to: i - 1 })} />
                  <IconButton icon="down" label="Move down" size="sm" disabled={i === st.queue.length - 1} onClick={() => session.cmd({ k: 'queue-move', from: i, to: i + 1 })} />
                  <IconButton icon="close" label="Remove from queue" size="sm" onClick={() => session.cmd({ k: 'queue-remove', index: i })} />
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {st.library.length > 0 && (
        <>
          <div className="section-head section-head--sub">
            <h2>Library</h2>
            <span className="muted">{st.library.length} {st.library.length === 1 ? 'song' : 'songs'}</span>
          </div>
          <ul className="tracks tracks--lib">
            {st.library.map((t) => (
              <li key={t.id} className="track">
                <span className="track__main track__main--static">
                  <span className="track__text">
                    <strong>{t.title}</strong>
                    <small>{[t.artist, t.durationMs ? formatTime(t.durationMs) : '', `${(t.size / 1048576).toFixed(1)} MB`].filter(Boolean).join('  ')}</small>
                  </span>
                </span>
                <span className="track__tools">
                  {!queued.has(t.id) && <IconButton icon="plus" label="Add to queue" size="sm" onClick={() => session.cmd({ k: 'queue-add', trackId: t.id })} />}
                  <IconButton icon="trash" label="Delete from library" size="sm" onClick={() => setConfirm(t.id)} />
                </span>
              </li>
            ))}
          </ul>
          {notQueued.length > 0 && (
            <Button variant="quiet" onClick={() => session.cmd({ k: 'queue-set', queue: [...st.queue, ...notQueued.map((t) => t.id)] })}>
              Queue all {notQueued.length} remaining
            </Button>
          )}
        </>
      )}
      <AdSlot onPremium={onPremium} />
      <Sheet open={!!confirmTrack} onClose={() => setConfirm(null)} title="Delete song?">
        <p>“{confirmTrack?.title}” will be removed from this phone and from the queue.</p>
        <div className="row">
          <Button variant="quiet" onClick={() => setConfirm(null)}>Keep it</Button>
          <Button variant="danger" onClick={() => { session.cmd({ k: 'track-remove', trackId: confirm! }); setConfirm(null); }}>Delete song</Button>
        </div>
      </Sheet>
    </section>
  );
}

function syncLabel(d: DeviceInfo): { text: string; tone: 'good' | 'warn' | 'bad' | 'off' } {
  if (!d.connected) return { text: 'Offline, will rejoin automatically', tone: 'off' };
  const e = Math.abs(d.syncErrorMs);
  const tone = e <= 15 ? 'good' : e <= 40 ? 'warn' : 'bad';
  return { text: `${e} ms off  ·  ${d.rttMs} ms ping`, tone };
}

function DevicesTab({ onPremium, onInvite }: { onPremium: () => void; onInvite: () => void }) {
  const session = useSession();
  const st = useAppState();
  const [edit, setEdit] = useState<DeviceInfo | null>(null);
  const [name, setName] = useState('');
  const [kick, setKick] = useState<DeviceInfo | null>(null);
  const [vols, setVols] = useState<Record<string, number>>({});
  const guests = st.devices.filter((d) => d.role === 'guest');
  const online = guests.filter((d) => d.connected).length;
  useEffect(() => setVols({}), [st.devices]);

  return (
    <section className="devices">
      <div className="section-head">
        <h2>Linked phones</h2>
        <span className="muted">{online} of {st.maxGuests}</span>
      </div>
      {st.tier === 'free' && online >= st.maxGuests && (
        <button type="button" className="note note--upsell" onClick={onPremium}>Your room is full. Premium links up to 24 phones.</button>
      )}
      <ul className="device-list">
        {st.devices.map((d) => {
          const s = syncLabel(d);
          const isHost = d.role === 'host';
          return (
            <li key={d.id} className={`device${d.connected ? '' : ' device--off'}`}>
              <div className="device__top">
                <span className={`device__dot device__dot--${isHost ? 'good' : s.tone}`} />
                <div className="device__text">
                  <strong>{d.name}{isHost ? ' (this phone)' : ''}</strong>
                  <small>{[d.platform, isHost ? 'Host' : s.text].filter(Boolean).join('  ·  ')}</small>
                </div>
                {!isHost && (
                  <span className="device__tools">
                    <IconButton icon={d.muted ? 'mute' : 'volume'} label={d.muted ? `Unmute ${d.name}` : `Mute ${d.name}`} size="sm" pressed={d.muted} onClick={() => session.cmd({ k: 'device-mute', deviceId: d.id, muted: !d.muted })} />
                    <IconButton icon="edit" label={`Rename ${d.name}`} size="sm" onClick={() => { setEdit(d); setName(d.name); }} />
                    <IconButton icon="trash" label={`Remove ${d.name}`} size="sm" onClick={() => setKick(d)} />
                  </span>
                )}
              </div>
              {!isHost && (
                <div className="device__vol">
                  <Icon name="volume" size={16} />
                  <Slider
                    label={`${d.name} volume`}
                    value={vols[d.id] ?? d.volume}
                    onChange={(v) => setVols((x) => ({ ...x, [d.id]: v }))}
                    onCommit={(v) => session.cmd({ k: 'device-volume', deviceId: d.id, volume: v })}
                    disabled={d.muted}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {guests.length === 0 && (
        <div className="empty">
          <Icon name="devices" size={36} />
          <p>No phones linked yet. Guests join by scanning your invite code.</p>
          <Button icon="qr" onClick={onInvite}>Show invite code</Button>
        </div>
      )}
      <AdSlot onPremium={onPremium} />
      <Sheet open={!!edit} onClose={() => setEdit(null)} title="Rename phone">
        <form className="stack" onSubmit={(e) => { e.preventDefault(); if (edit) session.cmd({ k: 'device-rename', deviceId: edit.id, name }); setEdit(null); }}>
          <label className="field"><span>Name</span><input value={name} maxLength={32} onChange={(e) => setName((e.target as HTMLInputElement).value)} autoFocus /></label>
          <Button type="submit">Save name</Button>
        </form>
      </Sheet>
      <Sheet open={!!kick} onClose={() => setKick(null)} title="Remove phone?">
        <p>{kick?.name} will stop playing and can’t rejoin until you restart the room.</p>
        <div className="row">
          <Button variant="quiet" onClick={() => setKick(null)}>Cancel</Button>
          <Button variant="danger" onClick={() => { if (kick) session.cmd({ k: 'device-kick', deviceId: kick.id }); setKick(null); }}>Remove phone</Button>
        </div>
      </Sheet>
    </section>
  );
}

function SettingsTab({ onPremium }: { onPremium: () => void }) {
  const session = useSession();
  const st = useAppState();
  const [name, setName] = useState(st.settings.name);
  const [pin, setPin] = useState(st.settings.pin);
  useEffect(() => setName(st.settings.name), [st.settings.name]);
  useEffect(() => setPin(st.settings.pin), [st.settings.pin]);
  const pinValid = pin === '' || /^\d{4,8}$/.test(pin);
  return (
    <section className="settings">
      <h2>Room</h2>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); session.cmd({ k: 'settings', settings: { name } }); session.toast('Room name saved', 'success'); }}>
        <label className="field">
          <span>Room name</span>
          <input value={name} maxLength={32} onChange={(e) => setName((e.target as HTMLInputElement).value)} />
        </label>
        {name !== st.settings.name && <Button type="submit" variant="quiet">Save name</Button>}
      </form>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (!pinValid) return; session.cmd({ k: 'settings', settings: { pin } }); session.toast(pin ? 'PIN set. New guests will need it.' : 'PIN removed', 'success'); }}>
        <label className="field">
          <span>Room PIN (optional, 4–8 digits)</span>
          <input value={pin} inputMode="numeric" maxLength={8} onChange={(e) => setPin((e.target as HTMLInputElement).value.replace(/\D/g, ''))} aria-invalid={!pinValid} />
        </label>
        {!pinValid && <small className="field__err">Use 4 to 8 digits, or leave it empty.</small>}
        {pin !== st.settings.pin && pinValid && <Button type="submit" variant="quiet">{pin ? 'Set PIN' : 'Remove PIN'}</Button>}
      </form>
      <div className="card">
        <Toggle checked={st.settings.locked} onChange={(v) => session.cmd({ k: 'settings', settings: { locked: v } })} label="Lock room" hint="Only phones that already joined can reconnect." />
        <Toggle checked={st.playOnHost} onChange={(v) => session.setPlayOnHost(v)} label="Play music on this phone too" hint="Turn off if this phone is only the remote." />
      </div>
      <h2>Plan</h2>
      <button type="button" className="card plan-card" onClick={onPremium}>
        <Icon name="crown" size={22} />
        <span>
          <strong>{st.tier === 'premium' ? 'Premium is active' : 'Free plan'}</strong>
          <small>{st.tier === 'premium' ? 'Up to 24 phones, studio voice, no ads.' : `Up to ${st.maxGuests} guests. Tap to compare plans.`}</small>
        </span>
      </button>
      <p className="muted small">Room code {st.roomId}. Music stays on this phone and is never uploaded to the internet.</p>
    </section>
  );
}
