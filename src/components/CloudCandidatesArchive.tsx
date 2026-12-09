import React, { useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  XCircle,
} from 'lucide-react';
import type { CloudCandidateRecord } from '../lib/cloudPersistence';

interface CloudCandidatesArchiveProps {
  candidates: CloudCandidateRecord[];
  onReviewCandidate: (
    candidateId: string,
    status: 'verified' | 'false_positive',
    notes: string
  ) => Promise<void>;
}

const STATUS_LABELS: Record<
  CloudCandidateRecord['status'],
  { text: string; className: string }
> = {
  pending: { text: 'Pendiente de revisión', className: 'text-amber-400' },
  verified: { text: 'Candidato verificado', className: 'text-emerald-400' },
  false_positive: { text: 'Descartado (falso positivo)', className: 'text-slate-400' },
};

export const CloudCandidatesArchive: React.FC<CloudCandidatesArchiveProps> = ({
  candidates,
  onReviewCandidate,
}) => {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleExportJson = () => {
    const blob = new Blob([JSON.stringify(candidates, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `observatorio-tno-candidatos-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyMpc = async (id: string, mpcText: string) => {
    try {
      await navigator.clipboard.writeText(mpcText);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 2000);
    } catch {
      // Clipboard unavailable in restricted iframe
    }
  };

  const submitReview = async (
    candidateId: string,
    status: 'verified' | 'false_positive'
  ) => {
    setSavingId(candidateId);
    try {
      await onReviewCandidate(candidateId, status, noteDrafts[candidateId] ?? '');
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="border-b border-slate-800 bg-[#0A0E16] px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div>
          <h3 className="text-xs font-semibold text-slate-100">
            Archivo permanente de hallazgos en la nube ({candidates.length})
          </h3>
          <p className="mt-0.5 text-[11px] text-slate-400">
            Cada candidato confirmado se guarda automáticamente en Firestore con coordenadas J2000, cinemática, métricas H1/H2/Rev/Fija y reporte IAU MPC de 80 columnas.
          </p>
        </div>

        {candidates.length > 0 && (
          <button
            type="button"
            onClick={handleExportJson}
            className="inline-flex items-center gap-1.5 border border-slate-700 bg-[#07090E] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-amber-500/60 hover:text-amber-300 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5" />
            Exportar archivo JSON
          </button>
        )}
      </div>

      {candidates.length === 0 ? (
        <div className="border border-slate-800/80 bg-[#07090E] px-4 py-3 text-xs text-slate-400">
          Todavía no hay candidatos archivados en la nube. En cuanto el cazador detecte un candidato limpio (o guardes manualmente un escaneo), quedará registrado aquí de forma permanente aunque cierres el navegador.
        </div>
      ) : (
        <div className="space-y-2.5">
          {candidates.map((cand) => {
            const isExpanded = expandedId === cand.id;
            const statusMeta = STATUS_LABELS[cand.status];
            return (
              <div
                key={cand.id}
                className="border border-slate-800 bg-[#07090E] p-3.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-amber-300">
                        {cand.label}
                      </span>
                      <span aria-hidden="true" className="text-slate-600">·</span>
                      <span className="font-mono text-slate-300">
                        S{cand.sector} Cam {cand.camera} CCD {cand.ccd}
                      </span>
                      <span aria-hidden="true" className="text-slate-600">·</span>
                      <span className={`font-medium ${statusMeta.className}`}>
                        {statusMeta.text}
                      </span>
                    </div>

                    <div className="font-mono text-[11px] tabular-nums text-slate-300 flex flex-wrap items-center gap-x-4 gap-y-1">
                      <span>
                        RA {cand.raSexagesimal} ({cand.detectedRa.toFixed(5)}°)
                      </span>
                      <span>
                        Dec {cand.decSexagesimal} ({cand.detectedDec >= 0 ? '+' : ''}
                        {cand.detectedDec.toFixed(5)}°)
                      </span>
                      <span className="text-cyan-300">
                        ~{cand.estDistanceAU.toFixed(1)} UA
                      </span>
                      <span className="text-slate-400">
                        v = ({cand.bestVra.toFixed(2)}, {cand.bestVdec >= 0 ? '+' : ''}
                        {cand.bestVdec.toFixed(2)})″/h
                      </span>
                    </div>

                    <div className="font-mono text-[11px] tabular-nums text-slate-400 flex flex-wrap items-center gap-x-4 gap-y-1">
                      <span>
                        SNR <strong className="text-amber-300">{cand.bestSnr.toFixed(2)}σ</strong>
                      </span>
                      <span>H1 {cand.snrH1.toFixed(1)}σ</span>
                      <span>H2 {cand.snrH2.toFixed(1)}σ</span>
                      <span>Rev {cand.reverseSnr.toFixed(1)}σ</span>
                      <span>Fija {cand.stationarySnr.toFixed(1)}σ</span>
                      <span>Flujo {cand.fluxElectronsPerSec.toFixed(2)} e⁻/s</span>
                      <span>{cand.rawCadences.toLocaleString('es-ES')} exp.</span>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setExpandedId(isExpanded ? null : cand.id)}
                    className="inline-flex items-center gap-1 border border-slate-700 bg-[#0D111A] px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:border-amber-500/60 cursor-pointer shrink-0"
                  >
                    {isExpanded ? (
                      <>
                        <ChevronUp className="h-3.5 w-3.5" />
                        Ocultar expediente
                      </>
                    ) : (
                      <>
                        <ChevronDown className="h-3.5 w-3.5" />
                        Ver expediente completo
                      </>
                    )}
                  </button>
                </div>

                {isExpanded && (
                  <div className="mt-3 pt-3 border-t border-slate-800 space-y-3">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono text-[11px] tabular-nums">
                      <div>
                        <div className="font-sans text-[10px] text-slate-500">
                          Época FITS (DATE-OBS)
                        </div>
                        <div className="text-slate-200 mt-0.5">
                          {cand.dateObs || '—'}
                        </div>
                      </div>
                      <div>
                        <div className="font-sans text-[10px] text-slate-500">
                          Fecha Juliana Media (JD)
                        </div>
                        <div className="text-slate-200 mt-0.5">
                          {cand.midEpochJd > 0 ? cand.midEpochJd.toFixed(5) : '—'}
                        </div>
                      </div>
                      <div>
                        <div className="font-sans text-[10px] text-slate-500">
                          Centro de tesela (RA, Dec)
                        </div>
                        <div className="text-slate-200 mt-0.5">
                          {cand.ra.toFixed(3)}°, {cand.dec >= 0 ? '+' : ''}
                          {cand.dec.toFixed(3)}°
                        </div>
                      </div>
                      <div>
                        <div className="font-sans text-[10px] text-slate-500">
                          Clave única de tesela
                        </div>
                        <div className="text-slate-300 mt-0.5 truncate">
                          {cand.tileKey}
                        </div>
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <span className="text-[11px] font-medium text-slate-300">
                          Reporte IAU MPC 80 columnas (TESS · Cód. C57)
                        </span>
                        <button
                          type="button"
                          onClick={() => handleCopyMpc(cand.id, cand.mpcReport)}
                          className="inline-flex items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200 cursor-pointer"
                        >
                          {copiedId === cand.id ? (
                            <>
                              <Check className="h-3 w-3" />
                              Copiado
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              Copiar MPC
                            </>
                          )}
                        </button>
                      </div>
                      <pre className="overflow-x-auto border border-slate-800 bg-[#05070B] p-2.5 font-mono text-[11px] leading-relaxed text-slate-300">
                        {cand.mpcReport}
                      </pre>
                    </div>

                    {cand.status === 'pending' ? (
                      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
                        <input
                          type="text"
                          value={noteDrafts[cand.id] ?? ''}
                          onChange={(e) =>
                            setNoteDrafts((prev) => ({
                              ...prev,
                              [cand.id]: e.target.value,
                            }))
                          }
                          maxLength={600}
                          placeholder="Nota científica opcional (ej. verificado en Sector 43 / artefacto de halo)..."
                          className="flex-1 border border-slate-800 bg-[#0D111A] px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-500 focus:outline-none"
                        />
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={savingId === cand.id}
                            onClick={() => submitReview(cand.id, 'verified')}
                            className="inline-flex items-center gap-1.5 border border-emerald-500/60 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Confirmar candidato
                          </button>
                          <button
                            type="button"
                            disabled={savingId === cand.id}
                            onClick={() => submitReview(cand.id, 'false_positive')}
                            className="inline-flex items-center gap-1.5 border border-slate-700 bg-[#0D111A] px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-rose-500/60 hover:text-rose-300 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            Falso positivo
                          </button>
                        </div>
                      </div>
                    ) : (
                      cand.notes && (
                        <div className="text-xs text-slate-400">
                          <span className="text-slate-500">Nota registrada:</span>{' '}
                          {cand.notes}
                        </div>
                      )
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
