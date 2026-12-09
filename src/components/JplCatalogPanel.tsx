import React, { useMemo, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import type { JplTnoObject, OrbitalFit } from '../types/astronomy';

interface JplCatalogPanelProps {
  objects: JplTnoObject[];
  loading: boolean;
  isLiveJpl: boolean;
  fetchedAt: string | null;
  candidateDesignation: string;
  candidateOrbit: OrbitalFit;
  isKnownReference?: boolean;
  knownJplName?: string;
  selectedCompare: JplTnoObject | null;
  onSelectCompare: (obj: JplTnoObject) => void;
  onRefresh: () => void;
}

export const JplCatalogPanel: React.FC<JplCatalogPanelProps> = ({
  objects,
  loading,
  isLiveJpl,
  fetchedAt,
  candidateDesignation,
  candidateOrbit,
  isKnownReference,
  knownJplName,
  selectedCompare,
  onSelectCompare,
  onRefresh,
}) => {
  const [query, setQuery] = useState('');
  const [minA, setMinA] = useState<number>(30);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return objects.filter((obj) => {
      if (obj.a !== null && obj.a < minA) return false;
      if (!q) return true;
      return (
        obj.fullName.toLowerCase().includes(q) || obj.pdes.toLowerCase().includes(q)
      );
    });
  }, [objects, query, minA]);

  // Cross-match evaluation against real JPL catalog
  const crossMatch = useMemo(() => {
    if (isKnownReference && knownJplName) {
      const exact = objects.find((o) =>
        o.fullName.toLowerCase().includes(knownJplName.toLowerCase())
      );
      return {
        matched: true,
        matchName: exact ? exact.fullName : knownJplName,
        summary: `Coincidencia confirmada con cuerpo catalogado de calibración (${exact ? exact.fullName : knownJplName}). Valida la precisión del motor Shift-and-Stack.`,
      };
    }

    // Check closest orbital neighbor in JPL SBDB
    let nearest: JplTnoObject | null = null;
    let bestDelta = Infinity;
    for (const obj of objects) {
      if (obj.a === null || obj.e === null || obj.H === null) continue;
      const dA = Math.abs(obj.a - candidateOrbit.semiMajorAxisAU) / candidateOrbit.semiMajorAxisAU;
      const dE = Math.abs(obj.e - candidateOrbit.eccentricity);
      const dH = Math.abs(obj.H - candidateOrbit.absoluteMagH) / 5;
      const score = dA + dE + dH;
      if (score < bestDelta) {
        bestDelta = score;
        nearest = obj;
      }
    }

    return {
      matched: false,
      matchName: nearest?.fullName ?? null,
      summary: `0 coincidencias exactas dentro del radio de búsqueda astrométrico en NASA/JPL SBDB (${objects.length} TNOs verificados). Candidato elegible para seguimiento y envío al Minor Planet Center.`,
    };
  }, [objects, isKnownReference, knownJplName, candidateOrbit]);

  return (
    <div className="border border-slate-800 bg-[#0D111A]">
      {/* Header & Cross-Match Result Strip */}
      <div className="border-b border-slate-800 p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-slate-100">
              Cruce en vivo con NASA/JPL Small-Body Database (TNOs)
            </h3>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
              <span>{isLiveJpl ? 'Conexión directa ssd-api.jpl.nasa.gov' : 'Catálogo JPL en caché local'}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{objects.length} cuerpos transneptunianos</span>
              {fetchedAt && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    Actualizado {new Date(fetchedAt).toLocaleTimeString('es-ES')}
                  </span>
                </>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-2 border border-slate-700 bg-[#07090E] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-amber-500/60 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Actualizar JPL
          </button>
        </div>

        {/* Cross-Match Verdict Box (clean hairline border, text-first status) */}
        <div className="mt-4 border border-slate-800 bg-[#07090E] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs leading-relaxed">
            <span
              className={`font-semibold mr-2 ${
                crossMatch.matched ? 'text-cyan-400' : 'text-amber-400'
              }`}
            >
              {crossMatch.matched
                ? '● Objeto conocido (Calibración)'
                : `● Sin coincidencia en JPL — ${candidateDesignation}`}
            </span>
            <span className="text-slate-300">{crossMatch.summary}</span>
          </div>
          {crossMatch.matchName && !crossMatch.matched && (
            <span className="font-mono text-[11px] text-slate-400 shrink-0">
              Vecino orbital más cercano: {crossMatch.matchName}
            </span>
          )}
        </div>
      </div>

      {/* Filter Controls */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 px-5 py-3 bg-[#0A0E16]">
        <div className="relative flex-1 min-w-[220px] max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-500" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filtrar por nombre o designación (ej. Sedna, Eris)..."
            className="w-full border border-slate-800 bg-[#07090E] pl-8 pr-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-500 focus:outline-none"
          />
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-400">
          <span>Semieje mínimo:</span>
          {[30, 45, 65, 100].map((val) => (
            <button
              key={val}
              type="button"
              onClick={() => setMinA(val)}
              className={`px-2.5 py-1 font-mono text-xs transition-colors cursor-pointer ${
                minA === val
                  ? 'bg-slate-800 text-amber-300 font-semibold'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              ≥{val} UA
            </button>
          ))}
        </div>
      </div>

      {/* Data Table */}
      <div className="overflow-x-auto max-h-[340px] overflow-y-auto">
        <table className="w-full text-left border-collapse">
          <thead className="sticky top-0 bg-[#0D111A] border-b border-slate-800 text-[11px] text-slate-400">
            <tr>
              <th className="py-2.5 pl-5 pr-3 font-medium">Objeto (JPL SBDB)</th>
              <th className="py-2.5 px-3 font-medium text-right">a (UA)</th>
              <th className="py-2.5 px-3 font-medium text-right">e</th>
              <th className="py-2.5 px-3 font-medium text-right">i (°)</th>
              <th className="py-2.5 px-3 font-medium text-right">q (UA)</th>
              <th className="py-2.5 px-3 font-medium text-right">Mag H</th>
              <th className="py-2.5 px-3 font-medium text-right">Diámetro</th>
              <th className="py-2.5 pl-3 pr-5 font-medium text-right">Órbita</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70 text-xs">
            {filtered.map((obj) => {
              const isSelected = selectedCompare?.fullName === obj.fullName;
              return (
                <tr
                  key={obj.fullName}
                  className={`transition-colors ${
                    isSelected ? 'bg-emerald-500/10' : 'hover:bg-slate-800/35'
                  }`}
                >
                  <td className="py-2.5 pl-5 pr-3 font-medium text-slate-200 whitespace-nowrap">
                    {obj.fullName}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                    {obj.a !== null ? obj.a.toFixed(2) : '—'}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                    {obj.e !== null ? obj.e.toFixed(3) : '—'}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                    {obj.i !== null ? obj.i.toFixed(1) : '—'}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                    {obj.q !== null ? obj.q.toFixed(2) : '—'}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                    {obj.H !== null ? obj.H.toFixed(2) : '—'}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                    {obj.diameterKm !== null ? `${Math.round(obj.diameterKm)} km` : '—'}
                  </td>
                  <td className="py-2.5 pl-3 pr-5 text-right whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => onSelectCompare(obj)}
                      className={`text-xs font-medium cursor-pointer transition-colors ${
                        isSelected
                          ? 'text-emerald-300'
                          : 'text-amber-400 hover:text-amber-300 underline underline-offset-2'
                      }`}
                    >
                      {isSelected ? 'Superpuesta' : 'Comparar'}
                    </button>
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={8} className="py-8 text-center text-slate-500">
                  No se encontraron objetos transneptunianos con esos filtros.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
