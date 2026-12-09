import React, { useState } from 'react';
import type { JplTnoObject, OrbitalFit } from '../types/astronomy';
import { estimateDiameterKm } from '../lib/astronomyMath';

interface OrbitalViewerProps {
  designation: string;
  orbit: OrbitalFit;
  albedo: number;
  onAlbedoChange: (albedo: number) => void;
  compareJplObject: JplTnoObject | null;
  onClearCompare: () => void;
}

/** Computes an SVG ellipse centered on the focus (Sun at cx, cy) rotated by omegaDeg */
function ellipseParams(
  aAU: number,
  e: number,
  rotDeg: number,
  scalePxPerAU: number,
  cx: number,
  cy: number
) {
  const rx = aAU * scalePxPerAU;
  const ry = aAU * Math.sqrt(Math.max(0.05, 1 - e * e)) * scalePxPerAU;
  const cFocus = aAU * e * scalePxPerAU;
  const rad = (rotDeg * Math.PI) / 180;
  // Center of ellipse displaced opposite perihelion from Sun
  const ex = cx - Math.cos(rad) * cFocus;
  const ey = cy - Math.sin(rad) * cFocus;
  return { ex, ey, rx, ry, rotDeg };
}

/** Point on orbit at true anomaly nuDeg relative to Sun at (cx, cy) */
function orbitPoint(
  aAU: number,
  e: number,
  rotDeg: number,
  nuDeg: number,
  scalePxPerAU: number,
  cx: number,
  cy: number
) {
  const nu = (nuDeg * Math.PI) / 180;
  const r = (aAU * (1 - e * e)) / (1 + e * Math.cos(nu));
  const angle = ((rotDeg + nuDeg) * Math.PI) / 180;
  return {
    x: cx + Math.cos(angle) * r * scalePxPerAU,
    y: cy + Math.sin(angle) * r * scalePxPerAU,
  };
}

export const OrbitalViewer: React.FC<OrbitalViewerProps> = ({
  designation,
  orbit,
  albedo,
  onAlbedoChange,
  compareJplObject,
  onClearCompare,
}) => {
  const [maxScaleAU, setMaxScaleAU] = useState<number>(130);

  const svgSize = 420;
  const cx = svgSize / 2;
  const cy = svgSize / 2;
  const radiusPx = 182;
  const scale = radiusPx / maxScaleAU;

  // Reference bodies
  const neptuneR = 30.07 * scale;
  const pluto = ellipseParams(39.48, 0.249, 224, scale, cx, cy);
  const plutoDot = orbitPoint(39.48, 0.249, 224, 155, scale, cx, cy);

  // Reference TESS TNO-2 approximate orbit (~68 UA, mild eccentricity)
  const tessRef = ellipseParams(68.0, 0.16, 48, scale, cx, cy);
  const tessDot = orbitPoint(68.0, 0.16, 48, 228, scale, cx, cy);

  // Discovered candidate orbit
  const cand = ellipseParams(
    orbit.semiMajorAxisAU,
    orbit.eccentricity,
    orbit.longitudeNodeDeg,
    scale,
    cx,
    cy
  );
  const candDot = orbitPoint(
    orbit.semiMajorAxisAU,
    orbit.eccentricity,
    orbit.longitudeNodeDeg,
    108,
    scale,
    cx,
    cy
  );

  // Optional JPL comparison orbit
  const jplComp =
    compareJplObject && compareJplObject.a && compareJplObject.e !== null
      ? ellipseParams(
          Math.min(compareJplObject.a, maxScaleAU * 1.4),
          Math.min(compareJplObject.e, 0.92),
          15,
          scale,
          cx,
          cy
        )
      : null;

  const currentDiameterKm = estimateDiameterKm(orbit.absoluteMagH, albedo);

  // Calibrated physical size comparison items (max reference = Pluto 2377 km)
  const maxRefKm = Math.max(2377, currentDiameterKm);
  const sizeComparisons = [
    {
      name: 'Plutón',
      km: 2377,
      year: '1930',
      tone: 'bg-stone-300',
      highlight: false,
    },
    {
      name: '90377 Sedna',
      km: 995,
      year: '2003',
      tone: 'bg-orange-400/80',
      highlight: false,
    },
    {
      name: designation,
      km: Math.round(currentDiameterKm),
      year: '2026',
      tone: 'bg-amber-400 ring-2 ring-amber-300/60',
      highlight: true,
    },
    {
      name: 'TESS TNO-2',
      km: 700,
      year: '2026',
      tone: 'bg-amber-200/70',
      highlight: false,
    },
    {
      name: 'Hygiea',
      km: 434,
      year: '1849',
      tone: 'bg-slate-400',
      highlight: false,
    },
  ];

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      {/* Left 7 cols: Heliocentric Orbital Projection */}
      <div className="xl:col-span-7 border border-slate-800 bg-[#0D111A] p-5 flex flex-col">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <h3 className="text-base font-semibold text-slate-100">
              Proyección orbital heliocéntrica (plano eclíptico)
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Órbita preliminar kepleriana comparada con Neptuno, Plutón y TESS TNO-2
            </p>
          </div>

          <div className="flex items-center gap-1 bg-[#07090E] p-1 border border-slate-800">
            {[
              { label: '70 UA', val: 70 },
              { label: '130 UA', val: 130 },
              { label: '280 UA', val: 280 },
            ].map((opt) => (
              <button
                key={opt.val}
                type="button"
                onClick={() => setMaxScaleAU(opt.val)}
                className={`px-2.5 py-1 text-xs font-mono tabular-nums transition-colors cursor-pointer ${
                  maxScaleAU === opt.val
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="relative flex items-center justify-center bg-[#07090E] border border-slate-800/80 py-3">
          <svg
            viewBox={`0 0 ${svgSize} ${svgSize}`}
            className="w-full max-w-[400px] h-auto"
            role="img"
            aria-label={`Diagrama orbital heliocéntrico de ${designation}`}
          >
            {/* Distance Reference Rings */}
            {[0.25, 0.5, 0.75, 1.0].map((frac) => {
              const r = radiusPx * frac;
              const au = Math.round(maxScaleAU * frac);
              return (
                <g key={frac}>
                  <circle
                    cx={cx}
                    cy={cy}
                    r={r}
                    fill="none"
                    stroke="#1E293B"
                    strokeWidth="0.75"
                    strokeDasharray="2 4"
                  />
                  <text
                    x={cx + 4}
                    y={cy - r + 10}
                    fill="#475569"
                    fontSize="9"
                    fontFamily="IBM Plex Mono, monospace"
                  >
                    {au} UA
                  </text>
                </g>
              );
            })}

            {/* Subtle Kuiper Belt Annulus (30 - 50 UA) */}
            <circle
              cx={cx}
              cy={cy}
              r={40 * scale}
              fill="none"
              stroke="#334155"
              strokeWidth={Math.max(4, 18 * scale)}
              strokeOpacity="0.18"
            />

            {/* Neptune Orbit (30.1 UA) */}
            <circle
              cx={cx}
              cy={cy}
              r={neptuneR}
              fill="none"
              stroke="#06B6D4"
              strokeWidth="1.2"
              strokeDasharray="4 3"
              strokeOpacity="0.85"
            />
            <circle cx={cx + neptuneR} cy={cy} r="5.5" fill="#06B6D4" />
            <text
              x={cx + neptuneR + 9}
              y={cy + 3}
              fill="#67E8F9"
              fontSize="10"
              fontFamily="IBM Plex Sans, sans-serif"
            >
              Neptuno
            </text>

            {/* Pluto Orbit */}
            <ellipse
              cx={pluto.ex}
              cy={pluto.ey}
              rx={pluto.rx}
              ry={pluto.ry}
              transform={`rotate(${pluto.rotDeg} ${pluto.ex} ${pluto.ey})`}
              fill="none"
              stroke="#94A3B8"
              strokeWidth="1"
              strokeOpacity="0.65"
            />
            <circle cx={plutoDot.x} cy={plutoDot.y} r="3.2" fill="#CBD5E1" />
            <text
              x={plutoDot.x + 7}
              y={plutoDot.y + 3}
              fill="#CBD5E1"
              fontSize="10"
              fontFamily="IBM Plex Sans, sans-serif"
            >
              Plutón
            </text>

            {/* TESS TNO-2 Reference Orbit */}
            <ellipse
              cx={tessRef.ex}
              cy={tessRef.ey}
              rx={tessRef.rx}
              ry={tessRef.ry}
              transform={`rotate(${tessRef.rotDeg} ${tessRef.ex} ${tessRef.ey})`}
              fill="none"
              stroke="#94A3B8"
              strokeWidth="1"
              strokeDasharray="2 3"
              strokeOpacity="0.45"
            />
            <circle cx={tessDot.x} cy={tessDot.y} r="2.8" fill="#94A3B8" />
            <text
              x={tessDot.x - 58}
              y={tessDot.y - 7}
              fill="#94A3B8"
              fontSize="9.5"
              fontFamily="IBM Plex Mono, monospace"
            >
              TESS TNO-2
            </text>

            {/* Optional Selected Real JPL Comparison Orbit */}
            {jplComp && compareJplObject && (
              <ellipse
                cx={jplComp.ex}
                cy={jplComp.ey}
                rx={jplComp.rx}
                ry={jplComp.ry}
                transform={`rotate(${jplComp.rotDeg} ${jplComp.ex} ${jplComp.ey})`}
                fill="none"
                stroke="#34D399"
                strokeWidth="1.25"
                strokeDasharray="5 3"
                strokeOpacity="0.85"
              />
            )}

            {/* Discovered Candidate Orbit (Amber Focal Accent) */}
            <ellipse
              cx={cand.ex}
              cy={cand.ey}
              rx={cand.rx}
              ry={cand.ry}
              transform={`rotate(${cand.rotDeg} ${cand.ex} ${cand.ey})`}
              fill="none"
              stroke="#F59E0B"
              strokeWidth="2"
            />
            <circle cx={candDot.x} cy={candDot.y} r="4.5" fill="#FBBF24" stroke="#07090E" strokeWidth="1.5" />
            <text
              x={Math.min(svgSize - 104, Math.max(12, candDot.x + 8))}
              y={Math.min(svgSize - 12, Math.max(18, candDot.y - 8))}
              fill="#FCD34D"
              fontSize="10.5"
              fontWeight="600"
              fontFamily="IBM Plex Mono, monospace"
            >
              {designation}
            </text>

            {/* Sun & Earth center */}
            <circle cx={cx} cy={cy} r="2.8" fill="#FDE047" />
            <text
              x={cx}
              y={cy - 9}
              textAnchor="middle"
              fill="#94A3B8"
              fontSize="9.5"
              fontFamily="IBM Plex Sans, sans-serif"
            >
              Sol y Tierra
            </text>
          </svg>
        </div>

        {/* Orbital Legend & Active JPL Comparison Bar */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
          <div className="flex flex-wrap items-center gap-4">
            <span className="inline-flex items-center gap-1.5 text-amber-300 font-medium">
              <span className="h-[2px] w-4 bg-amber-400 inline-block" />
              {designation}
            </span>
            <span className="inline-flex items-center gap-1.5 text-cyan-300">
              <span className="h-[2px] w-4 border-t border-dashed border-cyan-400 inline-block" />
              Neptuno (30.1 UA)
            </span>
            <span className="inline-flex items-center gap-1.5 text-slate-300">
              <span className="h-[2px] w-4 bg-slate-400 inline-block" />
              Plutón (39.5 UA)
            </span>
          </div>
          {compareJplObject && (
            <div className="flex items-center gap-2 text-emerald-300">
              <span className="h-[2px] w-4 border-t border-dashed border-emerald-400 inline-block" />
              <span>JPL: {compareJplObject.fullName}</span>
              <button
                type="button"
                onClick={onClearCompare}
                className="text-slate-400 hover:text-slate-100 underline cursor-pointer"
              >
                Quitar
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Right 5 cols: Keplerian Elements + True-to-Scale Diameter Comparator */}
      <div className="xl:col-span-5 flex flex-col gap-5">
        {/* Orbital Parameters Table */}
        <div className="border border-slate-800 bg-[#0D111A] p-5">
          <h3 className="text-sm font-semibold text-slate-100 mb-3">
            Elementos orbitales preliminares
          </h3>
          <div className="grid grid-cols-2 gap-x-5 gap-y-3 text-xs">
            <div className="border-b border-slate-800/80 pb-2">
              <div className="text-slate-400">Distancia heliocéntrica (r)</div>
              <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-amber-400">
                {orbit.heliocentricDistAU.toFixed(1)}{' '}
                <span className="text-xs font-normal text-slate-400">UA</span>
              </div>
            </div>
            <div className="border-b border-slate-800/80 pb-2">
              <div className="text-slate-400">Semieje mayor (a)</div>
              <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-slate-100">
                {orbit.semiMajorAxisAU.toFixed(1)}{' '}
                <span className="text-xs font-normal text-slate-400">UA</span>
              </div>
            </div>
            <div className="border-b border-slate-800/80 pb-2">
              <div className="text-slate-400">Perihelio / Afelio (q – Q)</div>
              <div className="mt-0.5 font-mono text-sm font-medium tabular-nums text-slate-200">
                {orbit.perihelionAU.toFixed(1)} – {orbit.aphelionAU.toFixed(1)} UA
              </div>
            </div>
            <div className="border-b border-slate-800/80 pb-2">
              <div className="text-slate-400">Excentricidad (e) / Incl. (i)</div>
              <div className="mt-0.5 font-mono text-sm font-medium tabular-nums text-slate-200">
                {orbit.eccentricity.toFixed(3)} · {orbit.inclinationDeg.toFixed(1)}°
              </div>
            </div>
            <div>
              <div className="text-slate-400">Período orbital (P)</div>
              <div className="mt-0.5 font-mono text-sm font-medium tabular-nums text-slate-200">
                {Math.round(orbit.periodYears).toLocaleString('es-ES')} años
              </div>
            </div>
            <div>
              <div className="text-slate-400">Magnitud V / Absoluta H</div>
              <div className="mt-0.5 font-mono text-sm font-medium tabular-nums text-slate-200">
                {orbit.apparentMagV.toFixed(2)} · H = {orbit.absoluteMagH.toFixed(2)}
              </div>
            </div>
          </div>
        </div>

        {/* Physical Diameter Scale Comparator */}
        <div className="border border-slate-800 bg-[#0D111A] p-5 flex-1 flex flex-col justify-between">
          <div>
            <div className="flex items-baseline justify-between gap-2 mb-1">
              <h3 className="text-sm font-semibold text-slate-100">
                Comparativa física de diámetro
              </h3>
              <span className="font-mono text-xs tabular-nums text-amber-400">
                ≈ {Math.round(currentDiameterKm)} km
              </span>
            </div>
            <p className="text-xs text-slate-400 mb-4">
              Calculado desde magnitud absoluta H = {orbit.absoluteMagH.toFixed(2)} con albedo geométrico pᵥ
            </p>

            {/* True-to-scale planetary disks */}
            <div className="flex items-end justify-between gap-2 bg-[#07090E] border border-slate-800/80 px-4 py-5 min-h-[144px]">
              {sizeComparisons.map((body) => {
                const px = Math.max(14, Math.round((body.km / maxRefKm) * 76));
                return (
                  <div
                    key={body.name}
                    className="flex flex-col items-center text-center min-w-0 flex-1"
                  >
                    <div className="flex items-center justify-center h-[82px]">
                      <div
                        className={`rounded-full ${body.tone} transition-all duration-150`}
                        style={{ width: `${px}px`, height: `${px}px` }}
                      />
                    </div>
                    <div
                      className={`mt-2 text-[11px] font-medium truncate max-w-full ${
                        body.highlight ? 'text-amber-300' : 'text-slate-200'
                      }`}
                    >
                      {body.name}
                    </div>
                    <div className="font-mono text-[10px] tabular-nums text-slate-400">
                      {body.km} km · {body.year}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Albedo Calibration Scrubber */}
          <div className="mt-4 pt-3 border-t border-slate-800/80">
            <div className="flex items-center justify-between text-xs mb-1.5">
              <label htmlFor="albedo-slider" className="text-slate-300">
                Albedo geométrico supuesto (pᵥ)
              </label>
              <span className="font-mono tabular-nums text-amber-300">
                {albedo.toFixed(2)} ({albedo < 0.09 ? 'superficie muy oscura' : albedo > 0.22 ? 'hielo brillante' : 'TNO frío típico'})
              </span>
            </div>
            <input
              id="albedo-slider"
              type="range"
              min={0.04}
              max={0.4}
              step={0.01}
              value={albedo}
              onChange={(e) => onAlbedoChange(Number(e.target.value))}
              className="astro-slider w-full"
            />
          </div>
        </div>
      </div>
    </div>
  );
};
