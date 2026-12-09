import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  Pause,
  Play,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import type { ShiftStackResult, StretchMode, ViewportMode } from '../types/astronomy';
import { decToSexagesimal, raToSexagesimal } from '../lib/astronomyMath';

interface FitsViewportProps {
  result: ShiftStackResult;
  activeStack: Float32Array;
  activeVx: number;
  activeVy: number;
  activeSnr: number;
  activePeakX: number;
  activePeakY: number;
  isManualVelocity: boolean;
  onResetVelocity: () => void;
}

function stretchPixel(value: number, minVal: number, maxVal: number, mode: StretchMode): number {
  const norm = Math.max(0, Math.min(1, (value - minVal) / Math.max(1e-6, maxVal - minVal)));
  if (mode === 'linear') return norm;
  if (mode === 'log') return Math.log1p(norm * 60) / Math.log1p(60);
  if (mode === 'asinh') {
    const a = 0.08;
    return Math.asinh(norm / a) / Math.asinh(1 / a);
  }
  // zscale: emphasizes faint 1-6 sigma structure near the noise floor
  return Math.pow(norm, 0.72);
}

export const FitsViewport: React.FC<FitsViewportProps> = ({
  result,
  activeStack,
  activeVx,
  activeVy,
  activeSnr,
  activePeakX,
  activePeakY,
  isManualVelocity,
  onResetVelocity,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [viewMode, setViewMode] = useState<ViewportMode>('stacked');
  const [stretch, setStretch] = useState<StretchMode>('asinh');
  const [invert, setInvert] = useState(false);
  const [showReticle, setShowReticle] = useState(true);
  const [blendStars, setBlendStars] = useState(true);
  const [blinkPlaying, setBlinkPlaying] = useState(false);
  const [blinkIndex, setBlinkIndex] = useState(0);
  const [hoverInfo, setHoverInfo] = useState<{
    x: number;
    y: number;
    ra: string;
    dec: string;
    val: number;
  } | null>(null);

  // Reset blink index when a new field is loaded
  useEffect(() => {
    setBlinkIndex(0);
    setBlinkPlaying(false);
  }, [result.field.id]);

  // Blink playback timer
  useEffect(() => {
    if (!blinkPlaying || viewMode !== 'blink') return;
    const id = window.setInterval(() => {
      setBlinkIndex((prev) => (prev + 1) % result.frames.length);
    }, 180);
    return () => window.clearInterval(id);
  }, [blinkPlaying, viewMode, result.frames.length]);

  // Build active display buffer (Float32Array)
  const displayBuffer = useMemo(() => {
    const size = result.width * result.height;
    if (viewMode === 'decam') {
      return result.rawMedianStack;
    }
    if (viewMode === 'blink') {
      return result.frames[blinkIndex]?.data ?? result.frames[0].data;
    }
    if (viewMode === 'residual') {
      return result.subtractedFrames[blinkIndex] ?? result.subtractedFrames[0];
    }
    // Stacked view: optionally show subtle reference starfield context (like real discovery plates)
    if (!blendStars) return activeStack;
    const combined = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      // Keep the shifted detection prominent while gently retaining real nearby reference stars
      const starContext = Math.max(0, result.rawMedianStack[i]) * 0.22;
      combined[i] = activeStack[i] + starContext;
    }
    return combined;
  }, [
    viewMode,
    result.width,
    result.height,
    result.rawMedianStack,
    result.frames,
    result.subtractedFrames,
    blinkIndex,
    activeStack,
    blendStars,
  ]);

  // Render Float32Array onto Canvas with authentic astronomical stretch
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = result.width;
    const h = result.height;
    const buf = displayBuffer;

    // Robust percentile bounds (ZScale-like)
    const sample: number[] = [];
    for (let i = 0; i < buf.length; i += 2) {
      sample.push(buf[i]);
    }
    sample.sort((a, b) => a - b);
    const med = sample[Math.floor(sample.length * 0.5)] ?? 0;
    const p16 = sample[Math.floor(sample.length * 0.16)] ?? med - 1;
    const p84 = sample[Math.floor(sample.length * 0.84)] ?? med + 1;
    const sigma = Math.max(0.25, (p84 - p16) * 0.5);

    const minVal = viewMode === 'decam' ? med - 1.2 * sigma : med - 1.8 * sigma;
    const maxVal =
      viewMode === 'decam'
        ? med + 11 * sigma
        : viewMode === 'stacked'
          ? med + 8.5 * sigma
          : med + 5.5 * sigma;

    const imgData = ctx.createImageData(w, h);
    const pixels = imgData.data;

    for (let i = 0; i < w * h; i++) {
      let intensity = stretchPixel(buf[i], minVal, maxVal, stretch);
      if (invert) intensity = 1 - intensity;
      const g = Math.max(0, Math.min(255, Math.round(intensity * 255)));
      const idx = i * 4;
      // Subtle cool obsidian tint on dark backgrounds for authentic observatory phosphor feel
      pixels[idx] = g;
      pixels[idx + 1] = g;
      pixels[idx + 2] = Math.min(255, Math.round(g * 1.02));
      pixels[idx + 3] = 255;
    }

    ctx.putImageData(imgData, 0, 0);
  }, [displayBuffer, result.width, result.height, stretch, invert, viewMode]);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = Math.floor(((e.clientX - rect.left) / rect.width) * result.width);
    const py = Math.floor(((e.clientY - rect.top) / rect.height) * result.height);
    if (px < 0 || px >= result.width || py < 0 || py >= result.height) {
      setHoverInfo(null);
      return;
    }
    const cosDec = Math.max(0.1, Math.cos((result.field.decDeg * Math.PI) / 180));
    const raDeg =
      result.field.raDeg - ((px - result.width / 2) * result.field.pixscale) / (3600 * cosDec);
    const decDeg =
      result.field.decDeg - ((py - result.height / 2) * result.field.pixscale) / 3600;
    const val = displayBuffer[py * result.width + px] ?? 0;

    setHoverInfo({
      x: px,
      y: py,
      ra: raToSexagesimal(raDeg),
      dec: decToSexagesimal(decDeg),
      val,
    });
  };

  // Compute physical 5 arcsec scale bar width as percentage of frame width
  const scaleBarPct = ((5 / result.field.pixscale) / result.width) * 100;

  // Compute reticle position in percent
  // In blink mode, track where the object sits at the active frame epoch
  const reticlePos = useMemo(() => {
    if (viewMode === 'blink' || viewMode === 'residual') {
      const dt = result.frames[blinkIndex]?.dtHours ?? 0;
      const vxPxHr = -activeVx / result.field.pixscale;
      const vyPxHr = -activeVy / result.field.pixscale;
      const x = activePeakX + vxPxHr * dt;
      const y = activePeakY + vyPxHr * dt;
      return {
        xPct: (x / result.width) * 100,
        yPct: (y / result.height) * 100,
      };
    }
    return {
      xPct: (activePeakX / result.width) * 100,
      yPct: (activePeakY / result.height) * 100,
    };
  }, [
    viewMode,
    blinkIndex,
    result.frames,
    activeVx,
    activeVy,
    result.field.pixscale,
    activePeakX,
    activePeakY,
    result.width,
    result.height,
  ]);

  const activeEpochLabel =
    viewMode === 'blink' || viewMode === 'residual'
      ? `Cuadro ${blinkIndex + 1}/${result.frames.length} · ${result.frames[blinkIndex]?.utcLabel ?? ''}`
      : `${result.field.epochUtc} · ${result.frames.length} épocas apiladas`;

  return (
    <div className="flex flex-col border border-slate-800 bg-[#0D111A]">
      {/* Viewport Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
        <div className="flex items-center gap-1 bg-[#07090E] p-1 border border-slate-800/80">
          {(
            [
              { id: 'stacked', label: 'Apilado Shift-and-Stack' },
              { id: 'blink', label: 'Blink (Crudos)' },
              { id: 'decam', label: 'Fondo DECam' },
              { id: 'residual', label: 'Residual' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setViewMode(tab.id)}
              className={`px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                viewMode === tab.id
                  ? 'bg-amber-500 text-slate-950 font-semibold'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3 text-xs">
          <div className="flex items-center gap-1.5 text-slate-400">
            <SlidersHorizontal className="h-3.5 w-3.5 text-slate-500" />
            <select
              aria-label="Curva de contraste fotométrico"
              value={stretch}
              onChange={(e) => setStretch(e.target.value as StretchMode)}
              className="bg-[#07090E] border border-slate-800 px-2 py-1 text-xs text-slate-200 focus:border-amber-500 focus:outline-none"
            >
              <option value="asinh">Estiramiento Asinh</option>
              <option value="zscale">ZScale astronómico</option>
              <option value="log">Logarítmico</option>
              <option value="linear">Lineal</option>
            </select>
          </div>

          <button
            type="button"
            onClick={() => setInvert((v) => !v)}
            className={`border px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              invert
                ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                : 'border-slate-800 bg-[#07090E] text-slate-400 hover:text-slate-100'
            }`}
          >
            Negativo
          </button>

          <button
            type="button"
            onClick={() => setShowReticle((v) => !v)}
            className={`inline-flex items-center gap-1 border px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              showReticle
                ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                : 'border-slate-800 bg-[#07090E] text-slate-400 hover:text-slate-100'
            }`}
          >
            <Crosshair className="h-3.5 w-3.5" />
            Retícula
          </button>
        </div>
      </div>

      {/* Main Scientific Canvas Frame */}
      <div className="relative aspect-square w-full max-h-[540px] bg-black overflow-hidden">
        <canvas
          ref={canvasRef}
          width={result.width}
          height={result.height}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverInfo(null)}
          className="h-full w-full cursor-crosshair object-contain"
          style={{ imageRendering: 'pixelated' }}
        />

        {/* Top-Left Epoch & Telemetry Overlay */}
        <div className="pointer-events-none absolute left-3 top-3 bg-[#07090E]/85 px-2.5 py-1.5 border border-slate-800/90 backdrop-blur-[2px]">
          <div className="font-mono text-[11px] tabular-nums text-slate-200">
            {activeEpochLabel}
          </div>
          <div className="mt-0.5 font-mono text-[11px] tabular-nums text-slate-400">
            vα {activeVx.toFixed(2)}″/h · vδ {activeVy >= 0 ? '+' : ''}
            {activeVy.toFixed(2)}″/h · SNR{' '}
            <span className={activeSnr >= 6 ? 'text-amber-400 font-semibold' : 'text-slate-300'}>
              {activeSnr.toFixed(2)}σ
            </span>
          </div>
        </div>

        {/* Top-Right Calibrated 5 arcsec Scale Bar (classic astronomical plate motif) */}
        <div className="pointer-events-none absolute right-3 top-3 flex flex-col items-end bg-[#07090E]/80 px-2.5 py-1.5 border border-slate-800/80">
          <span className="font-mono text-[11px] text-slate-200">5 arcsec</span>
          <div
            className="mt-1 h-[2px] bg-slate-100"
            style={{ width: `${Math.max(44, scaleBarPct * 3.4)}px` }}
          />
          <span className="mt-1 font-mono text-[10px] text-slate-400">N ↑ · E ←</span>
        </div>

        {/* Discovery Vertical Reticle Markers (exact astronomical plate convention) */}
        {showReticle && viewMode !== 'decam' && (
          <div
            className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
            style={{
              left: `${reticlePos.xPct}%`,
              top: `${reticlePos.yPct}%`,
            }}
          >
            {/* Upper vertical tick */}
            <div className="mx-auto h-4 w-[1.5px] -translate-y-4 bg-amber-400 shadow-[0_0_6px_rgba(245,158,11,0.7)]" />
            {/* Lower vertical tick */}
            <div className="mx-auto h-4 w-[1.5px] translate-y-4 bg-amber-400 shadow-[0_0_6px_rgba(245,158,11,0.7)]" />
          </div>
        )}

        {/* Manual Velocity Override Notice */}
        {isManualVelocity && viewMode === 'stacked' && (
          <div className="absolute bottom-3 right-3 flex items-center gap-2 bg-[#07090E]/92 border border-amber-500/50 px-2.5 py-1.5 text-xs">
            <span className="text-amber-300">Velocidad manual activa</span>
            <button
              type="button"
              onClick={onResetVelocity}
              className="inline-flex items-center gap-1 text-slate-200 hover:text-amber-300 underline underline-offset-2 cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              Volver al pico óptimo
            </button>
          </div>
        )}

        {/* Bottom-Left Live Crosshair Astrometric Readout */}
        <div className="pointer-events-none absolute bottom-3 left-3 bg-[#07090E]/88 border border-slate-800/90 px-2.5 py-1 font-mono text-[11px] tabular-nums text-slate-300">
          {hoverInfo ? (
            <span>
              RA {hoverInfo.ra} · Dec {hoverInfo.dec} · ({hoverInfo.x}, {hoverInfo.y}) ·{' '}
              {hoverInfo.val.toFixed(1)} ADU
            </span>
          ) : (
            <span>
              Detección: RA {raToSexagesimal(result.detectedRaDeg)} · Dec{' '}
              {decToSexagesimal(result.detectedDecDeg)}
            </span>
          )}
        </div>
      </div>

      {/* Bottom Viewport Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-slate-800 px-4 py-2.5 text-xs text-slate-400">
        {viewMode === 'blink' || viewMode === 'residual' ? (
          <div className="flex flex-1 items-center gap-3 min-w-[240px]">
            <button
              type="button"
              onClick={() => setBlinkPlaying((p) => !p)}
              className="inline-flex items-center gap-1.5 border border-slate-700 bg-[#07090E] px-2.5 py-1 text-xs font-medium text-slate-200 hover:border-amber-500/60 cursor-pointer"
            >
              {blinkPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              {blinkPlaying ? 'Pausar' : 'Reproducir'}
            </button>
            <input
              type="range"
              min={0}
              max={result.frames.length - 1}
              value={blinkIndex}
              onChange={(e) => {
                setBlinkPlaying(false);
                setBlinkIndex(Number(e.target.value));
              }}
              aria-label="Seleccionar exposición individual"
              className="astro-slider flex-1"
            />
            <span className="font-mono tabular-nums text-slate-300 whitespace-nowrap">
              Época {blinkIndex + 1}/{result.frames.length}
            </span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-4">
            <span>
              Fuente de fondo:{' '}
              <strong className="font-medium text-slate-200">
                {result.usedRealLegacyCutout
                  ? 'DESI Legacy DR10 (DECam 4m real)'
                  : 'Campo estelar calibrado'}
              </strong>
            </span>
            {viewMode === 'stacked' && (
              <label className="inline-flex items-center gap-2 cursor-pointer text-slate-300">
                <input
                  type="checkbox"
                  checked={blendStars}
                  onChange={(e) => setBlendStars(e.target.checked)}
                  className="accent-amber-500"
                />
                Mostrar estrellas de referencia
              </label>
            )}
          </div>
        )}

        <div className="font-mono tabular-nums text-[11px] text-slate-400">
          Escala {result.field.pixscale.toFixed(3)}″/px · FOV{' '}
          {(result.width * result.field.pixscale).toFixed(1)}″ ×{' '}
          {(result.height * result.field.pixscale).toFixed(1)}″
        </div>
      </div>
    </div>
  );
};
