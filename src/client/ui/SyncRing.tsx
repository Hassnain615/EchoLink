import { useEffect, useRef } from 'react';
import type { DeviceInfo } from '../../shared/protocol.js';
import { prefersReducedMotion } from './context.js';

interface Props {
  level: () => number;
  progress: () => number; // 0..1
  devices: DeviceInfo[];
  selfId: string;
  live: boolean; // announcement on air
  active: boolean; // playing
  label?: string;
}

const VOLT = [47, 123, 255];
const GLOW = [70, 224, 255];
const AIR = [255, 61, 94];

function syncColor(d: DeviceInfo): string {
  if (!d.connected) return 'rgba(127,141,171,0.45)';
  const e = Math.abs(d.syncErrorMs);
  if (e <= 15) return 'rgb(70,224,255)';
  if (e <= 40) return 'rgb(255,196,77)';
  return 'rgb(255,61,94)';
}

/**
 * The sync ring: a progress arc that breathes with the music, with every phone in
 * the room orbiting it. Dot colour shows how tightly that phone is in sync.
 */
export function SyncRing({ level, progress, devices, selfId, live, active, label }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Everything the draw loop reads lives in a ref, so re-renders never restart the animation.
  const propsRef = useRef({ devices, selfId, live, active, level, progress });
  propsRef.current = { devices, selfId, live, active, level, progress };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const reduced = prefersReducedMotion();
    let raf = 0;
    let smooth = 0;
    let rot = 0;
    const born = performance.now();

    const draw = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const size = canvas.clientWidth;
      if (canvas.width !== Math.round(size * dpr)) {
        canvas.width = Math.round(size * dpr);
        canvas.height = Math.round(size * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);
      const { devices: devs, selfId: me, live: onAir, active: playing, level: getLevel, progress: getProgress } = propsRef.current;
      const c = size / 2;
      const R = size * 0.36;
      const lv = playing || onAir ? getLevel() : 0;
      smooth += (lv - smooth) * 0.25;
      const ignite = reduced ? 1 : Math.min(1, (performance.now() - born) / 900);
      const ease = 1 - Math.pow(1 - ignite, 3);
      const col = onAir ? AIR : GLOW;

      // Breathing core
      const core = R * (0.62 + smooth * (reduced ? 0.05 : 0.22));
      const g = ctx.createRadialGradient(c, c, core * 0.1, c, c, core * 1.25);
      g.addColorStop(0, `rgba(${col.join(',')},${0.28 + smooth * 0.5})`);
      g.addColorStop(0.55, `rgba(${VOLT.join(',')},${0.12 + smooth * 0.25})`);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(c, c, core * 1.25, 0, Math.PI * 2);
      ctx.fill();

      // Track
      ctx.lineWidth = Math.max(3, size * 0.012);
      ctx.strokeStyle = 'rgba(47,123,255,0.14)';
      ctx.beginPath();
      ctx.arc(c, c, R, 0, Math.PI * 2);
      ctx.stroke();

      // Progress arc with glow
      const p = Math.max(0, Math.min(1, getProgress()));
      const start = -Math.PI / 2;
      const sweep = Math.max(0.001, p * Math.PI * 2 * ease);
      ctx.save();
      ctx.shadowColor = `rgba(${col.join(',')},0.9)`;
      ctx.shadowBlur = 18 + smooth * 30;
      const arcGrad = ctx.createLinearGradient(c - R, c - R, c + R, c + R);
      arcGrad.addColorStop(0, `rgb(${VOLT.join(',')})`);
      arcGrad.addColorStop(1, `rgb(${col.join(',')})`);
      ctx.strokeStyle = arcGrad;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(c, c, R, start, start + sweep);
      ctx.stroke();
      ctx.restore();

      // Orbiting devices
      if (!reduced && playing) rot += 0.0018;
      const orbit = R * 1.2;
      const n = Math.max(1, devs.length);
      devs.forEach((d, i) => {
        const a = start + rot + (i / n) * Math.PI * 2;
        const x = c + Math.cos(a) * orbit * ease;
        const y = c + Math.sin(a) * orbit * ease;
        const r = d.id === me ? size * 0.022 : size * 0.016;
        ctx.save();
        ctx.fillStyle = syncColor(d);
        if (d.connected) {
          ctx.shadowColor = syncColor(d);
          ctx.shadowBlur = 12;
        }
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        if (d.id === me) {
          ctx.shadowBlur = 0;
          ctx.strokeStyle = 'rgba(234,242,255,0.9)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(x, y, r + 3, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      });
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  return <canvas ref={canvasRef} className="sync-ring" role="img" aria-label={label ?? 'Playback progress and connected devices'} />;
}
