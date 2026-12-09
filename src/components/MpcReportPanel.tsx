import React, { useMemo, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import type { ShiftStackResult } from '../types/astronomy';

interface MpcReportPanelProps {
  result: ShiftStackResult;
}

export const MpcReportPanel: React.FC<MpcReportPanelProps> = ({ result }) => {
  const [copied, setCopied] = useState(false);

  const reportText = useMemo(() => {
    const header = [
      'COD W84',
      'CON Observatorio TNO — Reducción Shift-and-Stack',
      'OBS Pipeline Automatizado DECam / DESI Legacy DR10',
      'MEA Astrometría PSF Shift-and-Stack (vα/vδ)',
      'TEL 4.0-m Victor M. Blanco + DECam',
      'NET Gaia-DR3',
      `ACK Detección ${result.field.designation} · SNR=${result.bestSnr.toFixed(2)}σ · r≈${result.orbit.heliocentricDistAU.toFixed(1)} UA`,
      'AC2 astrometria@observatorio-tno.local',
    ];
    const obsLines = result.observations.map((o) => o.mpcLine);
    return [...header, ...obsLines, '----- end -----'].join('\n');
  }, [result]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(reportText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard fallback ignored cleanly
    }
  };

  const handleDownload = () => {
    const blob = new Blob([reportText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${result.field.designation.replace(/\s+/g, '_')}_MPC80.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="border border-slate-800 bg-[#0D111A] p-5">
      <div className="flex flex-wrap items-start justify-between gap-4 mb-4">
        <div>
          <h3 className="text-base font-semibold text-slate-100">
            Reporte astrométrico IAU Minor Planet Center (formato 80 columnas)
          </h3>
          <p className="mt-0.5 text-xs text-slate-400">
            Posiciones multi-época listas para verificación de órbita y envío al Minor Planet Center (código observatorio W84 · Cerro Tololo DECam)
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 border border-slate-700 bg-[#07090E] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-amber-500/60 cursor-pointer whitespace-nowrap"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? 'Copiado' : 'Copiar bloque'}
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-1.5 bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 cursor-pointer whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5" />
            Descargar .txt
          </button>
        </div>
      </div>

      <pre className="overflow-x-auto border border-slate-800 bg-[#07090E] p-4 font-mono text-xs leading-relaxed text-slate-200 tabular-nums">
        {reportText}
      </pre>
    </div>
  );
};
