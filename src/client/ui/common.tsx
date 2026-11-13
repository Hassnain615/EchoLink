import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons.js';
import { formatTime, useAppState, useSession } from './context.js';
import type { ConnState } from '../core/connection.js';

export function IconButton(props: {
  icon: string;
  label: string;
  onClick?: () => void;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  variant?: 'ghost' | 'solid' | 'danger';
  disabled?: boolean;
  pressed?: boolean;
}) {
  const { icon, label, onClick, size = 'md', variant = 'ghost', disabled, pressed } = props;
  const px = { sm: 18, md: 22, lg: 28, xl: 34 }[size];
  return (
    <button
      type="button"
      className={`icon-btn icon-btn--${size} icon-btn--${variant}`}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
    >
      <Icon name={icon} size={px} />
    </button>
  );
}

export function Button(props: { children: ReactNode; onClick?: () => void; variant?: 'primary' | 'quiet' | 'danger'; type?: 'button' | 'submit'; disabled?: boolean; wide?: boolean; icon?: string }) {
  const { children, onClick, variant = 'primary', type = 'button', disabled, wide, icon } = props;
  return (
    <button type={type} className={`btn btn--${variant}${wide ? ' btn--wide' : ''}`} onClick={onClick} disabled={disabled}>
      {icon && <Icon name={icon} size={18} />}
      <span>{children}</span>
    </button>
  );
}

export function Slider(props: { value: number; min?: number; max?: number; step?: number; onChange: (v: number) => void; label: string; onCommit?: (v: number) => void; disabled?: boolean }) {
  const { value, min = 0, max = 1, step = 0.01, onChange, label, onCommit, disabled } = props;
  const pct = ((value - min) / (max - min || 1)) * 100;
  return (
    <input
      type="range"
      className="slider"
      min={min}
      max={max}
      step={step}
      value={value}
      aria-label={label}
      disabled={disabled}
      style={{ '--pct': `${pct}%` }}
      onChange={(e) => onChange(Number((e.target as HTMLInputElement).value))}
      onPointerUp={(e) => onCommit?.(Number((e.currentTarget as HTMLInputElement).value))}
      onKeyUp={(e) => onCommit?.(Number((e.currentTarget as HTMLInputElement).value))}
    />
  );
}

export function Toggle(props: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="toggle-row">
      <span className="toggle-row__text">
        <span>{props.label}</span>
        {props.hint && <small>{props.hint}</small>}
      </span>
      <input type="checkbox" role="switch" checked={props.checked} onChange={(e) => props.onChange((e.target as HTMLInputElement).checked)} />
      <span className="toggle" aria-hidden="true" />
    </label>
  );
}

export function Sheet(props: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!props.open) return;
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      prev?.focus?.();
    };
  }, [props.open]);
  if (!props.open) return null;
  return (
    <div className="sheet-backdrop" onClick={props.onClose}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label={props.title} tabIndex={-1} ref={ref} onClick={(e) => e.stopPropagation()}>
        <header className="sheet__head">
          <h2>{props.title}</h2>
          <IconButton icon="close" label="Close" onClick={props.onClose} size="sm" />
        </header>
        <div className="sheet__body">{props.children}</div>
      </div>
    </div>
  );
}

export function Toasts() {
  const { toasts } = useAppState();
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast--${t.kind}`}>{t.text}</div>
      ))}
    </div>
  );
}

const CONN_TEXT: Record<ConnState, string> = {
  idle: 'Not connected',
  connecting: 'Connecting…',
  open: 'Connected',
  reconnecting: 'Reconnecting…',
  failed: 'Disconnected',
};

export function ConnBadge() {
  const { conn, connAttempt, clockSynced } = useAppState();
  const text = conn === 'open' && !clockSynced ? 'Syncing clock…' : conn === 'reconnecting' && connAttempt > 1 ? `Reconnecting (try ${connAttempt})…` : CONN_TEXT[conn];
  return (
    <span className={`conn conn--${conn}`} role="status">
      <span className="conn__dot" />
      {text}
    </span>
  );
}

/** Re-renders `fn` on animation frames while mounted (for live positions). */
export function useTicker(fps = 4): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setN((x) => x + 1), 1000 / fps);
    return () => window.clearInterval(id);
  }, [fps]);
  return n;
}

export function ProgressRow({ seekable }: { seekable: boolean }) {
  const session = useSession();
  const st = useAppState();
  useTicker(4);
  const track = st.library.find((t) => t.id === st.playback.trackId);
  const dur = track?.durationMs || session.player.durationMs(st.playback.trackId) || 0;
  const [drag, setDrag] = useState<number | null>(null);
  const pos = drag ?? Math.min(dur || Infinity, session.positionMs());
  return (
    <div className="progress">
      {seekable && dur > 0 ? (
        <Slider
          label="Seek"
          value={pos}
          min={0}
          max={dur}
          step={500}
          onChange={setDrag}
          onCommit={(v) => {
            session.cmd({ k: 'seek', positionMs: v });
            setDrag(null);
          }}
        />
      ) : (
        <div className="progress__bar" aria-hidden="true">
          <div style={{ width: `${dur ? (pos / dur) * 100 : 0}%` }} />
        </div>
      )}
      <div className="progress__times">
        <span>{formatTime(pos)}</span>
        <span>{dur ? formatTime(dur) : '--:--'}</span>
      </div>
    </div>
  );
}

export function NowPlayingTitle() {
  const st = useAppState();
  const t = st.library.find((x) => x.id === st.playback.trackId);
  const status = st.playback.status;
  const sub =
    st.trackError ??
    (status === 'preparing'
      ? st.loadProgress < 1
        ? `Loading on this phone… ${Math.round(st.loadProgress * 100)}%`
        : 'Waiting for every phone to be ready…'
      : status === 'paused'
        ? 'Paused'
        : status === 'stopped'
          ? t ? 'Ready to play' : 'Nothing queued yet'
          : t?.artist || st.settings.name);
  return (
    <div className="np-title">
      <h1 title={t?.title}>{t?.title ?? (st.role === 'host' ? 'Add music to start' : 'Waiting for the host')}</h1>
      <p className={st.trackError ? 'np-title__error' : undefined}>{sub}</p>
    </div>
  );
}

export function OnAirBanner() {
  const st = useAppState();
  if (!st.announcement.live) return null;
  return (
    <div className="on-air" role="alert">
      <span className="on-air__dot" />
      {st.role === 'host' ? (st.announcing ? 'You’re live to every phone' : 'Announcement live') : 'Live announcement from the host'}
    </div>
  );
}
