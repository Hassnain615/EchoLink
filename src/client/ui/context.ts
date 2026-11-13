import { useSyncExternalStore } from 'react';
import type { AppState, Session } from '../core/session.js';

let current: Session | null = null;

export function setSession(s: Session): void {
  current = s;
}

export function useSession(): Session {
  if (!current) throw new Error('Session not initialised');
  return current;
}

export function useAppState(): AppState {
  const s = useSession();
  return useSyncExternalStore(s.subscribe, s.getState);
}

export function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const prefersReducedMotion = (): boolean =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
