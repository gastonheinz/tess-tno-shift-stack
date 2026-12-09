import React, { useState } from 'react';
import type { ShiftStackResult, VelocityCell } from '../types/astronomy';

interface VelocityHeatmapProps {
  result: ShiftStackResult;
  activeVx: number;
  activeVy: number;
  onSelectVelocity: (vx: number, vy: number) => void;
}

/**
 * Calibrated astronomical SNR colormap: Obsidian -> Deep Slate -> Cyan -> Telemetry Amber.
 */
function snrToColor(snr: number, minSnr: number, maxSnr: number): string {
  const t = Math.max(0, Math.min(1, (snr - minSnr) / Math.max(0.5, maxSnr - minSnr)));
  if (t < 0.45) {
    const k = t / 0.45;
    const r = Math.round(11 + k * 14);
    const g = Math.round(16 + k * 34);
    const b = Math.round(28 + k * 62);
    return `rgb(${r}, ${g}, ${b})`;
  }
  if (t < 0.78) {
    const k = (t - 0.45) / 0.33;
    const r = Math.round(25 - k * 19);
    const g = Math.round(50 + k * 132);
    const b = Math.round(90 + k * 122);
    return `rgb(${r}, ${g}, ${b})`;
  }
  const k = (t - 0.78) / 0.22;
  const r = Math.round(6 + k * 245);
  const g = Math.round(182 - k * 12);
  const b = Math.round(212 - k * 195);
  return `rgb(${r}, ${g}, ${b})`;
}

export const VelocityHeatmap: React.FC<VelocityHeatmapProps> = ({
  result,
  activeVx,
  activeVy,
  onSelectVelocity,
}) => {
  const [hovered, setHovered] = useState<VelocityCell | null>(null);

  const snrValues = result.velocityGrid.map((c) => c.snr);
  const minSnr = Math.min(...snrValues, 2.2);
  const maxSnr = Math.max(...snrValues, 6.0);

  const estDistanceFromCell = (cell: VelocityCell) => {
    const rate = Math.max(0.25, Math.hypot(cell.vx, cell.vy));
    return (148 / rate).toFixed(1);
  };

  return (
    <div className="border border-slate-800 bg-[#0D111A] p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-100">
            Mapa de búsqueda en espacio de velocidades (vα, vδ)
          </h3>
          <p className="mt-0.5 text-xs text-slate-400">
            Haz clic en cualquier vector para re-apilar las {result.frames.length} exposiciones a esa velocidad
          </p>
        </div>
        <div className="font-mono text-xs tabular-nums text-slate-300">
          {hovered ? (
            <span>
              vα {hovered.vx.toFixed(2)}″/h · vδ {hovered.vy >= 0 ? '+' : ''}
              {hovered.vy.toFixed(2)}″/h ·{' '}
              <span className="text-amber-400">{hovered.snr.toFixed(2)}σ</span> · ~
              {estDistanceFromCell(hovered)} UA
            </span>
          ) : (
            <span>
              Pico: vα {result.bestVx.toFixed(2)}″/h · vδ {result.bestVy >= 0 ? '+' : ''}
              {result.bestVy.toFixed(2)}″/h ·{' '}
              <span className="text-amber-400">{result.bestSnr.toFixed(2)}σ</span>
            </span>
          )}
        </div>
      </div>

      <div className="flex items-stretch gap-3">
        {/* Y-Axis Label */}
        <div className="flex flex-col justify-between py-1 text-right font-mono text-[10px] tabular-nums text-slate-500 w-10 shrink-0">
          <span>+{result.vyMax.toFixed(1)}</span>
          <span>vδ</span>
          <span>{result.vyMin.toFixed(1)}</span>
        </div>

        {/* Heatmap Matrix */}
        <div className="flex-1">
          <div
            className="grid gap-[1px] bg-slate-900 border border-slate-800"
            style={{
              gridTemplateColumns: `repeat(${result.gridCols}, minmax(0, 1fr))`,
            }}
          >
            {/* Render top row (vyMax) down to bottom row (vyMin) */}
            {Array.from({ length: result.gridRows }).map((_, revRow) => {
              const row = result.gridRows - 1 - revRow;
              return Array.from({ length: result.gridCols }).map((__, col) => {
                const cell = result.velocityGrid[row * result.gridCols + col];
                if (!cell) return null;
                const isSelected =
                  Math.abs(cell.vx - activeVx) < 0.16 && Math.abs(cell.vy - activeVy) < 0.16;
                const isPeak = cell.snr >= maxSnr - 0.05;
                return (
                  <button
                    key={`${row}-${col}`}
                    type="button"
                    onClick={() => onSelectVelocity(cell.vx, cell.vy)}
                    onMouseEnter={() => setHovered(cell)}
                    onMouseLeave={() => setHovered(null)}
                    aria-label={`Vector vα ${cell.vx.toFixed(2)}, vδ ${cell.vy.toFixed(2)}, SNR ${cell.snr.toFixed(2)}`}
                    className={`aspect-[1.35/1] w-full transition-transform cursor-pointer focus-visible:outline focus-visible:outline-amber-400 ${
                      isSelected
                        ? 'ring-2 ring-amber-300 z-10'
                        : isPeak
                          ? 'ring-1 ring-white/70'
                          : ''
                    }`}
                    style={{ backgroundColor: snrToColor(cell.snr, minSnr, maxSnr) }}
                  />
                );
              });
            })}
          </div>

          {/* X-Axis Labels */}
          <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] tabular-nums text-slate-500">
            <span>{result.vxMin.toFixed(1)}″/h (~41 UA)</span>
            <span>Velocidad en ascensión recta vα</span>
            <span>{result.vxMax.toFixed(1)}″/h (~245 UA)</span>
          </div>
        </div>
      </div>

      {/* Discrete Colorbar Legend */}
      <div className="mt-3 flex items-center justify-between gap-4 border-t border-slate-800/80 pt-2.5 text-[11px] font-mono tabular-nums text-slate-400">
        <span>Ruido ({minSnr.toFixed(1)}σ)</span>
        <div
          className="h-2 flex-1 max-w-xs border border-slate-800"
          style={{
            background:
              'linear-gradient(90deg, rgb(11,16,28) 0%, rgb(25,50,90) 45%, rgb(6,182,212) 78%, rgb(245,170,17) 100%)',
          }}
        />
        <span className="text-amber-400">Detección ({maxSnr.toFixed(1)}σ)</span>
      </div>
    </div>
  );
};
