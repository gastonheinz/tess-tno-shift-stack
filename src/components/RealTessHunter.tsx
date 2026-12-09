import React, { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  BookmarkPlus,
  Cloud,
  CloudOff,
  Loader2,
  LogOut,
  Pause,
  Play,
  Radar,
  RefreshCw,
  Telescope,
} from 'lucide-react';
import { decToSexagesimal, raToSexagesimal } from '../lib/astronomyMath';
import { auth, googleProvider } from '../lib/firebase';
import {
  buildTileKey,
  loadCloudHuntState,
  reviewCandidateInCloud,
  saveCandidateToCloud,
  saveScannedTileToCloud,
  upsertCloudCampaign,
  type CloudCandidateRecord,
} from '../lib/cloudPersistence';
import { CloudCandidatesArchive } from './CloudCandidatesArchive';

interface TessRealScanResult {
  source: string;
  sector: number;
  camera: number;
  ccd: number;
  dateObs: string;
  midEpochJd: number;
  nx: number;
  ny: number;
  rawCadences: number;
  cleanHourlyBins: number;
  centerRa: number;
  centerDec: number;
  bestSnr: number;
  snrH1: number;
  snrH2: number;
  reverseSnr: number;
  stationarySnr?: number;
  passedSplitHalf: boolean;
  bestVra: number;
  bestVdec: number;
  estDistanceAU: number;
  detectedRa: number;
  detectedDec: number;
  peakX: number;
  peakY: number;
  fluxElectronsPerSec: number;
  framesUsed: number;
  computeMs: number;
  bestMap: number[];
  half1Map: number[];
  half2Map: number[];
  starTemplate: number[];
}

interface HuntTileTarget {
  index: number;
  tileKey?: string;
  label: string;
  sector: number;
  ra: number;
  dec: number;
  size: number;
}

interface HuntTileSummary {
  index: number;
  tileKey?: string;
  label: string;
  sector: number;
  camera: number;
  ccd: number;
  dateObs?: string;
  midEpochJd?: number;
  ra: number;
  dec: number;
  detectedRa: number;
  detectedDec: number;
  bestSnr: number;
  snrH1: number;
  snrH2: number;
  reverseSnr: number;
  stationarySnr?: number;
  passed: boolean;
  estDistanceAU: number;
  bestVra: number;
  bestVdec: number;
  fluxElectronsPerSec: number;
  rawCadences: number;
  scannedAt: string;
  error?: string;
}

interface OvernightHuntState {
  campaignVersion?: number;
  running: boolean;
  startedAt: string;
  updatedAt: string;
  currentTile: HuntTileTarget | null;
  nextIndex: number;
  totalQueue: number;
  tilesCompleted: number;
  totalRawCadences: number;
  areaScannedArcmin2: number;
  cloudSyncedCount?: number;
  latestScan: TessRealScanResult | null;
  latestScanLabel: string | null;
  confirmedDetections: HuntTileSummary[];
  recentLog: HuntTileSummary[];
}

const TESS_PRESETS = [
  {
    id: 'real-eris',
    label: '136199 Eris (Real · 94.8 UA)',
    subtitle: 'Sector 70 · V = 18.6 · Prueba de recuperación real',
    ra: 26.7466,
    dec: -0.859,
    sector: 70,
    size: 21,
  },
  {
    id: 'real-sedna',
    label: '90377 Sedna (Real · 82.7 UA)',
    subtitle: 'Sector 71 · V = 20.8 · Límite extremo TESS',
    ra: 60.2452,
    dec: 8.3685,
    sector: 71,
    size: 21,
  },
];

function renderTessStamp(
  canvas: HTMLCanvasElement | null,
  data: number[],
  nx: number,
  ny: number,
  mode: 'snr' | 'stars',
  peakX?: number,
  peakY?: number
) {
  if (!canvas || data.length !== nx * ny) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const img = ctx.createImageData(nx, ny);
  const out = img.data;

  let minV = -2;
  let maxV = 7.5;
  if (mode === 'stars') {
    const sorted = [...data].sort((a, b) => a - b);
    minV = sorted[Math.floor(sorted.length * 0.08)] ?? 0;
    maxV = sorted[Math.floor(sorted.length * 0.96)] ?? 100;
  } else {
    const peak = Math.max(...data, 6.0);
    maxV = Math.max(6.5, Math.min(18, peak));
  }

  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const srcIdx = (ny - 1 - y) * nx + x;
      const dstIdx = (y * nx + x) * 4;
      const raw = data[srcIdx] ?? 0;
      const t = Math.max(0, Math.min(1, (raw - minV) / Math.max(1e-5, maxV - minV)));
      const s = mode === 'stars' ? Math.log1p(t * 25) / Math.log1p(25) : Math.pow(t, 0.85);
      const g = Math.round(s * 255);
      if (mode === 'snr' && raw >= 5.2) {
        out[dstIdx] = Math.min(255, Math.round(g * 1.08));
        out[dstIdx + 1] = Math.round(g * 0.84);
        out[dstIdx + 2] = Math.round(g * 0.25);
      } else {
        out[dstIdx] = g;
        out[dstIdx + 1] = g;
        out[dstIdx + 2] = Math.min(255, Math.round(g * 1.03));
      }
      out[dstIdx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  if (peakX !== undefined && peakY !== undefined) {
    const drawY = ny - 1 - peakY;
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.9)';
    ctx.lineWidth = 0.7;
    ctx.strokeRect(peakX - 0.5, drawY - 0.5, 2, 2);
  }
}

export const RealTessHunter: React.FC = () => {
  const [huntState, setHuntState] = useState<OvernightHuntState | null>(null);
  const [manualScan, setManualScan] = useState<{
    label: string;
    result: TessRealScanResult;
  } | null>(null);
  const [manualLoading, setManualLoading] = useState<boolean>(false);
  const [controlBusy, setControlBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // Firebase Auth & Cloud Persistence state
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [cloudLoading, setCloudLoading] = useState<boolean>(false);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [cloudCandidates, setCloudCandidates] = useState<CloudCandidateRecord[]>([]);
  const [cloudTilesCount, setCloudTilesCount] = useState<number>(0);
  const [lastSyncedTime, setLastSyncedTime] = useState<string | null>(null);
  const [bookmarking, setBookmarking] = useState<boolean>(false);
  const [bookmarkMessage, setBookmarkMessage] = useState<string | null>(null);

  const cloudInitializedRef = useRef<boolean>(false);
  const campaignDocExistsRef = useRef<boolean>(false);
  const lastSyncedTilesCountRef = useRef<number>(-1);
  const syncedTileKeysRef = useRef<Set<string>>(new Set());
  const syncedCandidateIdsRef = useRef<Set<string>>(new Set());
  const syncInFlightRef = useRef<boolean>(false);

  const [raInput, setRaInput] = useState<string>('26.7466');
  const [decInput, setDecInput] = useState<string>('-0.8590');
  const [sectorInput, setSectorInput] = useState<string>('70');

  const fullCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const h1CanvasRef = useRef<HTMLCanvasElement | null>(null);
  const h2CanvasRef = useRef<HTMLCanvasElement | null>(null);
  const starCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Listen to Firebase Auth session
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      if (!nextUser) {
        cloudInitializedRef.current = false;
        campaignDocExistsRef.current = false;
        lastSyncedTilesCountRef.current = -1;
        syncedTileKeysRef.current.clear();
        syncedCandidateIdsRef.current.clear();
        setCloudCandidates([]);
        setCloudTilesCount(0);
      }
    });
    return () => unsubscribe();
  }, []);

  // Poll the autonomous 24/7 server-side overnight hunter every 4 seconds
  const fetchHuntStatus = useCallback(async () => {
    try {
      const resp = await fetch('/api/tess/hunt/status');
      if (!resp.ok) return;
      const data = (await resp.json()) as OvernightHuntState;
      setHuntState(data);
    } catch {
      // Transient polling hiccup ignored
    }
  }, []);

  useEffect(() => {
    fetchHuntStatus();
    const timer = window.setInterval(fetchHuntStatus, 4000);
    return () => window.clearInterval(timer);
  }, [fetchHuntStatus]);

  // Reusable full two-way sync between Firestore and the Express server hunter
  const performFullCloudSync = useCallback(async (activeUser: User) => {
    if (syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    setCloudLoading(true);
    setCloudError(null);
    try {
      const loaded = await loadCloudHuntState(activeUser.uid);

      campaignDocExistsRef.current = loaded.campaign !== null;
      syncedTileKeysRef.current = new Set(loaded.scannedTileKeys);
      syncedCandidateIdsRef.current = new Set(loaded.candidates.map((c) => c.id));
      lastSyncedTilesCountRef.current = loaded.campaign?.tilesCompleted ?? -1;
      setCloudCandidates(loaded.candidates);
      setCloudTilesCount(loaded.scannedTileKeys.length);

      // Push saved explored tiles & cloud counters to backend so restarts never repeat tiles
      const syncResp = await fetch('/api/tess/hunt/sync-cloud', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scannedTileKeys: loaded.scannedTileKeys,
          tilesCompleted: loaded.campaign?.tilesCompleted,
          totalRawCadences: loaded.campaign?.totalRawCadences,
          areaScannedArcmin2: loaded.campaign?.areaScannedArcmin2,
          nextIndex: loaded.campaign?.nextIndex,
        }),
      });

      let merged: OvernightHuntState | null = null;
      if (syncResp.ok) {
        merged = (await syncResp.json()) as OvernightHuntState;
        setHuntState(merged);
      }

      // Immediately flush any newer server progress / tiles / detections back up to Firestore
      if (merged) {
        if (
          !campaignDocExistsRef.current ||
          merged.tilesCompleted > lastSyncedTilesCountRef.current
        ) {
          await upsertCloudCampaign(activeUser.uid, campaignDocExistsRef.current, {
            campaignVersion: merged.campaignVersion ?? 3,
            tilesCompleted: merged.tilesCompleted,
            totalRawCadences: merged.totalRawCadences,
            areaScannedArcmin2: merged.areaScannedArcmin2,
            nextIndex: merged.nextIndex,
            lastTileLabel: merged.latestScanLabel ?? merged.currentTile?.label ?? '',
          });
          campaignDocExistsRef.current = true;
          lastSyncedTilesCountRef.current = merged.tilesCompleted;
        }

        const newTiles = merged.recentLog.filter((entry) => {
          if (entry.error || entry.rawCadences <= 0) return false;
          const key = entry.tileKey || buildTileKey(entry.sector, entry.ra, entry.dec);
          return !syncedTileKeysRef.current.has(key);
        });

        for (const tile of newTiles) {
          const tileKey = tile.tileKey || buildTileKey(tile.sector, tile.ra, tile.dec);
          syncedTileKeysRef.current.add(tileKey);
          await saveScannedTileToCloud(activeUser.uid, {
            tileKey,
            label: tile.label,
            sector: tile.sector,
            ra: tile.ra,
            dec: tile.dec,
            bestSnr: tile.bestSnr,
            snrH1: tile.snrH1,
            snrH2: tile.snrH2,
            reverseSnr: tile.reverseSnr,
            stationarySnr: tile.stationarySnr ?? 0,
            passed: tile.passed,
            rawCadences: tile.rawCadences,
          });
          setCloudTilesCount(syncedTileKeysRef.current.size);
        }

        for (const det of merged.confirmedDetections) {
          const tileKey = det.tileKey || buildTileKey(det.sector, det.ra, det.dec);
          const candId = `cand_${tileKey}`;
          if (syncedCandidateIdsRef.current.has(candId)) continue;
          syncedCandidateIdsRef.current.add(candId);

          const saved = await saveCandidateToCloud(activeUser.uid, {
            tileKey,
            label: det.label,
            sector: det.sector,
            camera: det.camera,
            ccd: det.ccd,
            dateObs: det.dateObs ?? '',
            midEpochJd: det.midEpochJd ?? 0,
            ra: det.ra,
            dec: det.dec,
            detectedRa: det.detectedRa,
            detectedDec: det.detectedDec,
            bestSnr: det.bestSnr,
            snrH1: det.snrH1,
            snrH2: det.snrH2,
            reverseSnr: det.reverseSnr,
            stationarySnr: det.stationarySnr ?? 0,
            bestVra: det.bestVra,
            bestVdec: det.bestVdec,
            estDistanceAU: det.estDistanceAU,
            fluxElectronsPerSec: det.fluxElectronsPerSec,
            rawCadences: det.rawCadences,
          });
          if (saved) {
            setCloudCandidates((prev) => [saved, ...prev.filter((c) => c.id !== saved.id)]);
          }
        }
      }

      cloudInitializedRef.current = true;
      setLastSyncedTime(new Date().toLocaleTimeString('es-ES'));
    } catch (err) {
      setCloudError(
        err instanceof Error
          ? 'No se pudo sincronizar con Firestore. Revisa tu conexión e inténtalo de nuevo.'
          : 'Error sincronizando respaldo en la nube.'
      );
    } finally {
      setCloudLoading(false);
      syncInFlightRef.current = false;
    }
  }, []);

  // Step 1 of Cloud Sync: on Google Sign-In, run initial two-way sync
  useEffect(() => {
    if (!user) return;
    void performFullCloudSync(user);
  }, [user, performFullCloudSync]);

  // Step 2 of Cloud Sync: whenever new server tiles or confirmed detections arrive, archive them once to Firestore
  // Also auto-recovers if the server restarted behind an open tab (server tilesCompleted dropped below cloud count)
  useEffect(() => {
    if (!user || !huntState || !cloudInitializedRef.current || syncInFlightRef.current) {
      return;
    }

    if (
      lastSyncedTilesCountRef.current > 0 &&
      huntState.tilesCompleted < lastSyncedTilesCountRef.current
    ) {
      void performFullCloudSync(user);
      return;
    }

    const syncDelta = async () => {
      syncInFlightRef.current = true;
      try {
        // 1. Ensure /campaigns/{uid} exists and update counters only when progress advances
        if (
          !campaignDocExistsRef.current ||
          huntState.tilesCompleted > lastSyncedTilesCountRef.current
        ) {
          await upsertCloudCampaign(user.uid, campaignDocExistsRef.current, {
            campaignVersion: huntState.campaignVersion ?? 3,
            tilesCompleted: huntState.tilesCompleted,
            totalRawCadences: huntState.totalRawCadences,
            areaScannedArcmin2: huntState.areaScannedArcmin2,
            nextIndex: huntState.nextIndex,
            lastTileLabel: huntState.latestScanLabel ?? huntState.currentTile?.label ?? '',
          });
          campaignDocExistsRef.current = true;
          lastSyncedTilesCountRef.current = huntState.tilesCompleted;
          setLastSyncedTime(new Date().toLocaleTimeString('es-ES'));
        }

        // 2. Persist newly completed non-error tiles once each so they are never re-scanned
        const newTiles = huntState.recentLog.filter((entry) => {
          if (entry.error || entry.rawCadences <= 0) return false;
          const key = entry.tileKey || buildTileKey(entry.sector, entry.ra, entry.dec);
          return !syncedTileKeysRef.current.has(key);
        });

        for (const tile of newTiles) {
          const tileKey = tile.tileKey || buildTileKey(tile.sector, tile.ra, tile.dec);
          syncedTileKeysRef.current.add(tileKey);
          await saveScannedTileToCloud(user.uid, {
            tileKey,
            label: tile.label,
            sector: tile.sector,
            ra: tile.ra,
            dec: tile.dec,
            bestSnr: tile.bestSnr,
            snrH1: tile.snrH1,
            snrH2: tile.snrH2,
            reverseSnr: tile.reverseSnr,
            stationarySnr: tile.stationarySnr ?? 0,
            passed: tile.passed,
            rawCadences: tile.rawCadences,
          });
          setCloudTilesCount(syncedTileKeysRef.current.size);
        }

        // 3. Persist any newly confirmed candidate with full scientific dossier + 80-col MPC report
        for (const det of huntState.confirmedDetections) {
          const tileKey = det.tileKey || buildTileKey(det.sector, det.ra, det.dec);
          const candId = `cand_${tileKey}`;
          if (syncedCandidateIdsRef.current.has(candId)) continue;
          syncedCandidateIdsRef.current.add(candId);

          const saved = await saveCandidateToCloud(user.uid, {
            tileKey,
            label: det.label,
            sector: det.sector,
            camera: det.camera,
            ccd: det.ccd,
            dateObs: det.dateObs ?? '',
            midEpochJd: det.midEpochJd ?? 0,
            ra: det.ra,
            dec: det.dec,
            detectedRa: det.detectedRa,
            detectedDec: det.detectedDec,
            bestSnr: det.bestSnr,
            snrH1: det.snrH1,
            snrH2: det.snrH2,
            reverseSnr: det.reverseSnr,
            stationarySnr: det.stationarySnr ?? 0,
            bestVra: det.bestVra,
            bestVdec: det.bestVdec,
            estDistanceAU: det.estDistanceAU,
            fluxElectronsPerSec: det.fluxElectronsPerSec,
            rawCadences: det.rawCadences,
          });

          if (saved) {
            setCloudCandidates((prev) => [saved, ...prev.filter((c) => c.id !== saved.id)]);
          }
        }
      } catch {
        setCloudError('No se pudo sincronizar el último lote con Firestore.');
      } finally {
        syncInFlightRef.current = false;
      }
    };

    void syncDelta();
  }, [user, huntState, performFullCloudSync]);

  const handleGoogleSignIn = async () => {
    setAuthBusy(true);
    setCloudError(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (!msg.includes('popup-closed-by-user')) {
        setCloudError('No se pudo iniciar sesión con Google. Intenta nuevamente.');
      }
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    setAuthBusy(true);
    try {
      await signOut(auth);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleReviewCandidate = async (
    candidateId: string,
    status: 'verified' | 'false_positive',
    notes: string
  ) => {
    if (!user) return;
    await reviewCandidateInCloud(user.uid, candidateId, status, notes);
    setCloudCandidates((prev) =>
      prev.map((c) =>
        c.id === candidateId
          ? { ...c, status, notes: notes.trim(), updatedAtMs: Date.now() }
          : c
      )
    );
  };

  const handleBookmarkCurrentScan = async () => {
    if (!user || !displayedScan) return;
    setBookmarking(true);
    setBookmarkMessage(null);
    try {
      // Ensure campaign doc exists first (Master Gate in Firestore rules)
      if (!campaignDocExistsRef.current && huntState) {
        await upsertCloudCampaign(user.uid, false, {
          campaignVersion: huntState.campaignVersion ?? 3,
          tilesCompleted: huntState.tilesCompleted,
          totalRawCadences: huntState.totalRawCadences,
          areaScannedArcmin2: huntState.areaScannedArcmin2,
          nextIndex: huntState.nextIndex,
          lastTileLabel: displayedLabel,
        });
        campaignDocExistsRef.current = true;
      }

      const tileKey = buildTileKey(
        displayedScan.sector,
        displayedScan.centerRa,
        displayedScan.centerDec
      );
      const saved = await saveCandidateToCloud(user.uid, {
        tileKey,
        label: displayedLabel,
        sector: displayedScan.sector,
        camera: displayedScan.camera,
        ccd: displayedScan.ccd,
        dateObs: displayedScan.dateObs,
        midEpochJd: displayedScan.midEpochJd,
        ra: displayedScan.centerRa,
        dec: displayedScan.centerDec,
        detectedRa: displayedScan.detectedRa,
        detectedDec: displayedScan.detectedDec,
        bestSnr: displayedScan.bestSnr,
        snrH1: displayedScan.snrH1,
        snrH2: displayedScan.snrH2,
        reverseSnr: displayedScan.reverseSnr,
        stationarySnr: displayedScan.stationarySnr ?? 0,
        bestVra: displayedScan.bestVra,
        bestVdec: displayedScan.bestVdec,
        estDistanceAU: displayedScan.estDistanceAU,
        fluxElectronsPerSec: displayedScan.fluxElectronsPerSec,
        rawCadences: displayedScan.rawCadences,
      });

      if (saved) {
        syncedCandidateIdsRef.current.add(saved.id);
        setCloudCandidates((prev) => [saved, ...prev.filter((c) => c.id !== saved.id)]);
        setBookmarkMessage('Guardado permanentemente en Firestore');
      } else {
        setBookmarkMessage('Esta tesela ya está en tu archivo permanente');
      }
      window.setTimeout(() => setBookmarkMessage(null), 3500);
    } catch {
      setCloudError('No se pudo archivar este escaneo en Firestore.');
    } finally {
      setBookmarking(false);
    }
  };

  const toggleServerHunt = async (action: 'start' | 'pause') => {
    setControlBusy(true);
    try {
      const resp = await fetch('/api/tess/hunt/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (resp.ok) {
        const data = (await resp.json()) as OvernightHuntState;
        setHuntState(data);
      }
    } finally {
      setControlBusy(false);
    }
  };

  const runManualScan = async (
    ra: number,
    dec: number,
    sector: number,
    size: number,
    label: string
  ) => {
    setManualLoading(true);
    setError(null);
    try {
      const resp = await fetch(
        `/api/tess/scan?ra=${encodeURIComponent(ra)}&dec=${encodeURIComponent(
          dec
        )}&sector=${encodeURIComponent(sector)}&size=${encodeURIComponent(size)}`
      );
      const data = (await resp.json()) as TessRealScanResult & { error?: string };
      if (!resp.ok || data.error) {
        throw new Error(data.error || 'Error ejecutando escaneo FITS real de TESS.');
      }
      setManualScan({ label, result: data });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No se pudo descargar el cubo FITS desde NASA MAST.'
      );
    } finally {
      setManualLoading(false);
    }
  };

  const handleCustomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const ra = Number(raInput);
    const dec = Number(decInput);
    const sector = Number(sectorInput);
    if (!Number.isFinite(ra) || !Number.isFinite(dec) || !Number.isFinite(sector)) {
      setError('Introduce RA, Dec y número de sector TESS válidos.');
      return;
    }
    runManualScan(
      ra,
      dec,
      Math.round(sector),
      19,
      `TESS S${Math.round(sector)} (${ra.toFixed(2)}°, ${dec >= 0 ? '+' : ''}${dec.toFixed(2)}°)`
    );
  };

  // Show manual scan if user clicked Eris/Sedna/custom, otherwise live latest scan from overnight server worker
  const displayedScan = manualScan?.result ?? huntState?.latestScan ?? null;
  const displayedLabel = manualScan?.label ?? huntState?.latestScanLabel ?? 'Caza nocturna autónoma';

  useEffect(() => {
    if (!displayedScan) return;
    renderTessStamp(
      fullCanvasRef.current,
      displayedScan.bestMap,
      displayedScan.nx,
      displayedScan.ny,
      'snr',
      displayedScan.peakX,
      displayedScan.peakY
    );
    renderTessStamp(
      h1CanvasRef.current,
      displayedScan.half1Map,
      displayedScan.nx,
      displayedScan.ny,
      'snr',
      displayedScan.peakX,
      displayedScan.peakY
    );
    renderTessStamp(
      h2CanvasRef.current,
      displayedScan.half2Map,
      displayedScan.nx,
      displayedScan.ny,
      'snr',
      displayedScan.peakX,
      displayedScan.peakY
    );
    renderTessStamp(
      starCanvasRef.current,
      displayedScan.starTemplate,
      displayedScan.nx,
      displayedScan.ny,
      'stars'
    );
  }, [displayedScan]);

  return (
    <div className="border border-slate-800 bg-[#0D111A]">
      {/* Autonomous Overnight Server Hunt Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 p-5">
        <div className="max-w-3xl">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span
              className={`font-medium ${
                huntState?.running ? 'text-amber-400' : 'text-slate-400'
              }`}
            >
              {huntState?.running
                ? '● Caza nocturna autónoma en servidor activa'
                : '● Caza autónoma en pausa'}
            </span>
            <span aria-hidden="true">·</span>
            <span>Expansión Eclíptica 360°: Sectores 92, 91, 72+, 45, 46 y bandas inclinadas ±1.15°</span>
            <span aria-hidden="true">·</span>
            <span>Máscara halo 2 px + H1/H2 + Anti-Rev + Anti-Estática</span>
          </div>
          <h2 className="mt-1.5 text-xl font-semibold tracking-tight text-slate-50">
            Cazador Autónomo 24/7 sobre fotones reales de NASA TESS
          </h2>
          <p className="mt-1 text-xs text-slate-400 leading-relaxed max-w-2xl">
            Descarga cubos FITS reales (~10.000 exposiciones de 200 s por tesela), aplica resta de plano 2D y Shift-and-Stack calibrado, y sincroniza cada tesela explorada y cada hallazgo completo con Firestore para no perder progreso si se cierra o reinicia la sesión.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {manualScan && (
            <button
              type="button"
              onClick={() => setManualScan(null)}
              className="border border-slate-700 bg-[#07090E] px-3 py-2 text-xs font-medium text-slate-200 hover:border-amber-500/60 whitespace-nowrap cursor-pointer"
            >
              Ver flujo nocturno en vivo
            </button>
          )}
          <button
            type="button"
            disabled={controlBusy}
            onClick={() => toggleServerHunt(huntState?.running ? 'pause' : 'start')}
            className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              huntState?.running
                ? 'border border-amber-500/70 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
                : 'bg-amber-500 text-slate-950 hover:bg-amber-400'
            }`}
          >
            {huntState?.running ? (
              <>
                <Pause className="h-3.5 w-3.5" />
                Detener caza autónoma
              </>
            ) : (
              <>
                <Radar className="h-3.5 w-3.5" />
                Reanudar caza autónoma
              </>
            )}
          </button>
        </div>
      </div>

      {/* Live Overnight Campaign Metrics Bar */}
      {huntState && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4 border-b border-slate-800 bg-[#0A0E16] px-5 py-3.5">
          <div>
            <div className="text-[11px] text-slate-400">Teselas reales barridas</div>
            <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-slate-100">
              {huntState.tilesCompleted}
              <span className="text-xs font-normal text-slate-500">
                {' '}
                / {huntState.totalQueue}
              </span>
            </div>
          </div>
          <div>
            <div className="text-[11px] text-slate-400">Exposiciones espaciales</div>
            <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-slate-100">
              {huntState.totalRawCadences.toLocaleString('es-ES')}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-slate-400">Área eclíptica cubierta</div>
            <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-slate-100">
              {huntState.areaScannedArcmin2.toFixed(1)}
              <span className="ml-1 text-xs font-normal text-slate-400">arcmin²</span>
            </div>
          </div>
          <div>
            <div className="text-[11px] text-slate-400">Candidatos archivados</div>
            <div
              className={`mt-0.5 font-mono text-lg font-semibold tabular-nums ${
                Math.max(huntState.confirmedDetections.length, cloudCandidates.length) > 0
                  ? 'text-amber-400'
                  : 'text-slate-300'
              }`}
            >
              {user
                ? cloudCandidates.length
                : huntState.confirmedDetections.length}
            </div>
          </div>
          <div className="col-span-2 lg:col-span-1">
            <div className="text-[11px] text-slate-400">Analizando ahora en servidor</div>
            <div className="mt-0.5 font-mono text-xs tabular-nums text-amber-300 truncate">
              {huntState.currentTile
                ? `${huntState.currentTile.label} (${huntState.currentTile.ra.toFixed(1)}°, ${huntState.currentTile.dec >= 0 ? '+' : ''}${huntState.currentTile.dec.toFixed(1)}°)`
                : huntState.running
                  ? 'Preparando siguiente cubo FITS...'
                  : 'En pausa por orden tuya'}
            </div>
          </div>
        </div>
      )}

      {/* Permanent Cloud Persistence Bar (Firebase Firestore + Google Auth) */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-[#07090E] px-5 py-3">
        <div className="flex items-start sm:items-center gap-2.5 text-xs">
          {user ? (
            <Cloud className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5 sm:mt-0" />
          ) : (
            <CloudOff className="h-4 w-4 text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
          )}
          <div>
            {user ? (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-semibold text-emerald-300">
                  Respaldo permanente activo en Firestore
                </span>
                <span aria-hidden="true" className="text-slate-600">·</span>
                <span className="text-slate-300">{user.email}</span>
                <span aria-hidden="true" className="text-slate-600">·</span>
                <span className="font-mono tabular-nums text-slate-400">
                  {cloudLoading
                    ? 'Sincronizando con Firestore...'
                    : `${cloudTilesCount} teselas en nube · ${cloudCandidates.length} hallazgos guardados${lastSyncedTime ? ` · Última sync ${lastSyncedTime}` : ''}`}
                </span>
              </div>
            ) : (
              <div className="text-slate-300">
                <span className="font-semibold text-amber-300">
                  Guarda tus hallazgos y teselas fuera del navegador:
                </span>{' '}
                inicia sesión con Google para activar el respaldo permanente en Firestore y evitar volver a barrer zonas ya exploradas.
              </div>
            )}
            {cloudError && (
              <div className="mt-1 text-[11px] text-rose-400">{cloudError}</div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {!authReady ? (
            <Loader2 className="h-4 w-4 animate-spin text-slate-400" />
          ) : user ? (
            <>
              <button
                type="button"
                disabled={cloudLoading || authBusy}
                onClick={() => void performFullCloudSync(user)}
                className="inline-flex items-center gap-1.5 border border-emerald-500/60 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${cloudLoading ? 'animate-spin' : ''}`}
                />
                {cloudLoading ? 'Sincronizando...' : 'Sincronizar ahora'}
              </button>
              <button
                type="button"
                disabled={authBusy}
                onClick={handleSignOut}
                className="inline-flex items-center gap-1.5 border border-slate-700 bg-[#0D111A] px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-slate-500 hover:text-slate-100 cursor-pointer whitespace-nowrap"
              >
                <LogOut className="h-3.5 w-3.5" />
                Cerrar sesión
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={authBusy}
              onClick={handleGoogleSignIn}
              className="inline-flex items-center gap-2 bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
            >
              {authBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Cloud className="h-3.5 w-3.5" />
              )}
              Conectar Google para guardar en la nube
            </button>
          )}
        </div>
      </div>

      {/* Permanent Cloud Archive of Saved Candidates */}
      {user && (
        <CloudCandidatesArchive
          candidates={cloudCandidates}
          onReviewCandidate={handleReviewCandidate}
        />
      )}

      {/* Session Confirmed Discoveries Alert Box (visible even before signing in) */}
      {huntState && huntState.confirmedDetections.length > 0 && (
        <div className="border-b border-amber-500/40 bg-amber-500/10 px-5 py-4">
          <div className="text-xs font-semibold text-amber-300 mb-2">
            ● Detecciones reales confirmadas en esta sesión ({huntState.confirmedDetections.length})
          </div>
          <div className="space-y-1.5 font-mono text-xs tabular-nums text-amber-100">
            {huntState.confirmedDetections.map((det) => (
              <div key={`${det.label}-${det.scannedAt}`} className="flex flex-wrap items-center gap-3">
                <span className="font-sans font-semibold text-amber-300">{det.label}</span>
                <span>SNR {det.bestSnr.toFixed(2)}σ (H1 {det.snrH1.toFixed(1)}σ · H2 {det.snrH2.toFixed(1)}σ · Rev {det.reverseSnr.toFixed(1)}σ)</span>
                <span>RA {raToSexagesimal(det.detectedRa)} · Dec {decToSexagesimal(det.detectedDec)}</span>
                <span>~{det.estDistanceAU.toFixed(1)} UA</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Manual Verification Presets & Custom Pointing */}
      <div className="grid grid-cols-1 lg:grid-cols-12 border-b border-slate-800 bg-[#0A0E16]">
        <div className="lg:col-span-7 p-4 border-b lg:border-b-0 lg:border-r border-slate-800">
          <div className="text-[11px] font-medium text-slate-400 mb-2">
            Pruebas rápidas sobre planetas enanos reales en NASA MAST (no interrumpe la caza nocturna)
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {TESS_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={manualLoading}
                onClick={() => {
                  setRaInput(String(preset.ra));
                  setDecInput(String(preset.dec));
                  setSectorInput(String(preset.sector));
                  runManualScan(
                    preset.ra,
                    preset.dec,
                    preset.sector,
                    preset.size,
                    preset.label
                  );
                }}
                className="text-left border border-slate-800 bg-[#07090E] px-3 py-2 hover:border-amber-500/60 disabled:opacity-50 transition-colors cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-100">
                    {preset.label}
                  </span>
                  <Play className="h-3 w-3 text-amber-400 shrink-0" />
                </div>
                <div className="mt-0.5 text-[11px] text-slate-400">
                  {preset.subtitle}
                </div>
              </button>
            ))}
          </div>
        </div>

        <form onSubmit={handleCustomSubmit} className="lg:col-span-5 p-4 flex flex-col justify-between gap-2.5">
          <div className="text-[11px] font-medium text-slate-400">
            Inspeccionar coordenada manual en NASA TESSCut
          </div>
          <div className="grid grid-cols-4 gap-2 items-end">
            <div>
              <label htmlFor="tess-ra" className="block text-[10px] text-slate-500 mb-1">
                RA (°)
              </label>
              <input
                id="tess-ra"
                type="text"
                value={raInput}
                onChange={(e) => setRaInput(e.target.value)}
                className="w-full border border-slate-800 bg-[#07090E] px-2 py-1.5 font-mono text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="tess-dec" className="block text-[10px] text-slate-500 mb-1">
                Dec (°)
              </label>
              <input
                id="tess-dec"
                type="text"
                value={decInput}
                onChange={(e) => setDecInput(e.target.value)}
                className="w-full border border-slate-800 bg-[#07090E] px-2 py-1.5 font-mono text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="tess-sec" className="block text-[10px] text-slate-500 mb-1">
                Sector
              </label>
              <input
                id="tess-sec"
                type="text"
                value={sectorInput}
                onChange={(e) => setSectorInput(e.target.value)}
                className="w-full border border-slate-800 bg-[#07090E] px-2 py-1.5 font-mono text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={manualLoading}
              className="inline-flex items-center justify-center gap-1.5 border border-slate-700 bg-[#07090E] px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-amber-500/60 hover:text-amber-300 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <Telescope className="h-3.5 w-3.5" />
              Escanear
            </button>
          </div>
        </form>
      </div>

      {/* Live Visual Stamps & Server Log */}
      <div className="p-5">
        {error && (
          <div className="mb-4 border border-rose-500/40 bg-rose-950/25 px-4 py-3 text-xs text-rose-200">
            {error}
          </div>
        )}

        {(manualLoading || (!displayedScan && huntState?.running)) && (
          <div className="flex flex-col items-center justify-center border border-slate-800 bg-[#07090E] py-10 px-6 text-center mb-4">
            <Loader2 className="h-6 w-6 animate-spin text-amber-400 mb-3" />
            <div className="text-sm font-medium text-slate-100">
              {manualLoading
                ? 'Descargando cubo FITS real de NASA MAST...'
                : `Procesando siguiente tesela real (${huntState?.currentTile?.label ?? 'S92 Eclíptica #569'})...`}
            </div>
            <div className="mt-1 font-mono text-xs text-slate-400">
              ~10.000 exposiciones 200 s → resta de plano 2D → Shift-and-Stack → prueba H1/H2/Rev
            </div>
          </div>
        )}

        {displayedScan && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4 border border-slate-800 bg-[#07090E] px-4 py-3">
              <div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span
                    className={`font-semibold ${
                      displayedScan.passedSplitHalf ? 'text-amber-400' : 'text-slate-300'
                    }`}
                  >
                    {displayedScan.passedSplitHalf
                      ? `● Detección real verificada H1 + H2 + Anti-Rev (${displayedScan.bestSnr.toFixed(2)}σ)`
                      : `● Solo fondo de ruido en esta tesela (${displayedScan.bestSnr.toFixed(2)}σ)`}
                  </span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span className="text-slate-200 font-medium">{displayedLabel}</span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span className="font-mono text-slate-400">
                    S{displayedScan.sector} Cam {displayedScan.camera} CCD {displayedScan.ccd}
                  </span>
                </div>
                <div className="mt-1 font-mono text-[11px] tabular-nums text-slate-400">
                  {displayedScan.rawCadences.toLocaleString('es-ES')} exposiciones 200 s ({displayedScan.cleanHourlyBins} bloques 1 h) · v = ({displayedScan.bestVra.toFixed(2)}, {displayedScan.bestVdec >= 0 ? '+' : ''}{displayedScan.bestVdec.toFixed(2)})″/h · RA {raToSexagesimal(displayedScan.detectedRa)} · Dec {decToSexagesimal(displayedScan.detectedDec)}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 font-mono text-xs tabular-nums shrink-0">
                <div>
                  <span className="text-slate-500">Total</span>{' '}
                  <strong className={displayedScan.passedSplitHalf ? 'text-amber-400' : 'text-slate-200'}>
                    {displayedScan.bestSnr.toFixed(2)}σ
                  </strong>
                </div>
                <div>
                  <span className="text-slate-500">H1</span>{' '}
                  <strong className="text-slate-200">{displayedScan.snrH1.toFixed(1)}σ</strong>
                </div>
                <div>
                  <span className="text-slate-500">H2</span>{' '}
                  <strong className="text-slate-200">{displayedScan.snrH2.toFixed(1)}σ</strong>
                </div>
                <div>
                  <span className="text-slate-500">Rev</span>{' '}
                  <strong className="text-slate-400">{(displayedScan.reverseSnr ?? 0).toFixed(1)}σ</strong>
                </div>
                <div>
                  <span className="text-slate-500">Fija</span>{' '}
                  <strong className="text-slate-400">{(displayedScan.stationarySnr ?? 0).toFixed(1)}σ</strong>
                </div>
                <div>
                  <span className="text-slate-500">Dist.</span>{' '}
                  <strong className="text-cyan-300">~{displayedScan.estDistanceAU.toFixed(1)} UA</strong>
                </div>

                {user && (
                  <button
                    type="button"
                    disabled={bookmarking}
                    onClick={handleBookmarkCurrentScan}
                    className="inline-flex items-center gap-1.5 border border-slate-700 bg-[#0D111A] px-2.5 py-1.5 font-sans text-[11px] font-medium text-slate-200 hover:border-amber-500/60 hover:text-amber-300 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    <BookmarkPlus className="h-3.5 w-3.5" />
                    {bookmarking ? 'Archivando...' : 'Guardar en nube'}
                  </button>
                )}
              </div>
            </div>

            {bookmarkMessage && (
              <div className="border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-300">
                {bookmarkMessage}
              </div>
            )}

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              {[
                {
                  title: 'Apilado Completo (25 días)',
                  sub: `Pico ${displayedScan.bestSnr.toFixed(2)}σ · ${displayedScan.fluxElectronsPerSec.toFixed(2)} e⁻/s`,
                  ref: fullCanvasRef,
                },
                {
                  title: 'Validación Mitad 1 (Días 1–12)',
                  sub: `En pico: ${displayedScan.snrH1.toFixed(1)}σ`,
                  ref: h1CanvasRef,
                },
                {
                  title: 'Validación Mitad 2 (Días 13–25)',
                  sub: `En pico: ${displayedScan.snrH2.toFixed(1)}σ`,
                  ref: h2CanvasRef,
                },
                {
                  title: 'Estrellas fijas (restadas)',
                  sub: `Mediana estática ${displayedScan.nx}×${displayedScan.ny} px (21″/px)`,
                  ref: starCanvasRef,
                },
              ].map((stamp) => (
                <div
                  key={stamp.title}
                  className="border border-slate-800 bg-[#07090E] p-3 flex flex-col"
                >
                  <div className="text-xs font-medium text-slate-200">{stamp.title}</div>
                  <div className="text-[11px] font-mono tabular-nums text-slate-400 mb-2">
                    {stamp.sub}
                  </div>
                  <div className="aspect-square w-full bg-black border border-slate-800/80 flex items-center justify-center overflow-hidden">
                    <canvas
                      ref={stamp.ref}
                      width={displayedScan.nx}
                      height={displayedScan.ny}
                      className="h-full w-full object-contain"
                      style={{ imageRendering: 'pixelated' }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Persistent Server Overnight Scan Log */}
        {huntState && huntState.recentLog.length > 0 && (
          <div className="mt-5 border-t border-slate-800 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2 text-xs">
              <span className="font-semibold text-slate-200">
                Bitácora del servidor (últimas {huntState.recentLog.length} teselas reales)
              </span>
              <span className="font-mono tabular-nums text-slate-400">
                Actualizado {new Date(huntState.updatedAt).toLocaleTimeString('es-ES')}
              </span>
            </div>
            <div className="overflow-x-auto max-h-52 overflow-y-auto border border-slate-800 bg-[#07090E]">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="sticky top-0 border-b border-slate-800 text-[11px] text-slate-400 bg-[#0D111A]">
                  <tr>
                    <th className="py-2 px-3 font-medium">Tesela</th>
                    <th className="py-2 px-3 font-medium text-right">RA / Dec</th>
                    <th className="py-2 px-3 font-medium text-right">SNR</th>
                    <th className="py-2 px-3 font-medium text-right">H1 / H2 / Rev</th>
                    <th className="py-2 px-3 font-medium text-right">Exposiciones</th>
                    <th className="py-2 px-3 font-medium text-right">Veredicto</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                  {huntState.recentLog.map((entry) => (
                    <tr key={`${entry.label}-${entry.scannedAt}`}>
                      <td className="py-1.5 px-3 font-sans text-slate-200 whitespace-nowrap">
                        {entry.label}
                      </td>
                      <td className="py-1.5 px-3 text-right text-slate-400 whitespace-nowrap">
                        {entry.ra.toFixed(2)}°, {entry.dec >= 0 ? '+' : ''}
                        {entry.dec.toFixed(2)}°
                      </td>
                      <td
                        className={`py-1.5 px-3 text-right font-semibold ${
                          entry.passed ? 'text-amber-400' : 'text-slate-300'
                        }`}
                      >
                        {entry.error ? '—' : `${entry.bestSnr.toFixed(2)}σ`}
                      </td>
                      <td className="py-1.5 px-3 text-right text-slate-400 whitespace-nowrap">
                        {entry.error
                          ? '—'
                          : `${entry.snrH1.toFixed(1)} / ${entry.snrH2.toFixed(1)} / ${entry.reverseSnr.toFixed(1)}`}
                      </td>
                      <td className="py-1.5 px-3 text-right text-slate-400">
                        {entry.rawCadences > 0
                          ? entry.rawCadences.toLocaleString('es-ES')
                          : '—'}
                      </td>
                      <td
                        className={`py-1.5 px-3 text-right font-sans whitespace-nowrap ${
                          entry.passed
                            ? 'text-amber-400 font-semibold'
                            : entry.error
                              ? 'text-rose-400'
                              : 'text-slate-500'
                        }`}
                      >
                        {entry.passed
                          ? 'Candidato confirmado'
                          : entry.error
                            ? entry.error
                            : 'Ruido de fondo'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
