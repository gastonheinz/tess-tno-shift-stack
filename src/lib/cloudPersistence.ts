import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { buildMpc80Line, decToSexagesimal, raToSexagesimal } from './astronomyMath';
import { db, handleFirestoreError, OperationType } from './firebase';

export type CandidateReviewStatus = 'pending' | 'verified' | 'false_positive';

export interface CloudCampaignDoc {
  ownerId: string;
  campaignVersion: number;
  tilesCompleted: number;
  totalRawCadences: number;
  areaScannedArcmin2: number;
  nextIndex: number;
  lastTileLabel: string;
  updatedAtMs: number;
}

export interface CloudCandidateRecord {
  id: string;
  ownerId: string;
  campaignId: string;
  tileKey: string;
  label: string;
  sector: number;
  camera: number;
  ccd: number;
  dateObs: string;
  midEpochJd: number;
  ra: number;
  dec: number;
  detectedRa: number;
  detectedDec: number;
  raSexagesimal: string;
  decSexagesimal: string;
  bestSnr: number;
  snrH1: number;
  snrH2: number;
  reverseSnr: number;
  stationarySnr: number;
  bestVra: number;
  bestVdec: number;
  estDistanceAU: number;
  fluxElectronsPerSec: number;
  rawCadences: number;
  mpcReport: string;
  status: CandidateReviewStatus;
  notes: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CloudLoadedState {
  campaign: CloudCampaignDoc | null;
  scannedTileKeys: string[];
  candidates: CloudCandidateRecord[];
}

export interface ScannedTileInput {
  tileKey: string;
  label: string;
  sector: number;
  ra: number;
  dec: number;
  bestSnr: number;
  snrH1: number;
  snrH2: number;
  reverseSnr: number;
  stationarySnr: number;
  passed: boolean;
  rawCadences: number;
}

export interface CandidateInput {
  tileKey: string;
  label: string;
  sector: number;
  camera: number;
  ccd: number;
  dateObs: string;
  midEpochJd: number;
  ra: number;
  dec: number;
  detectedRa: number;
  detectedDec: number;
  bestSnr: number;
  snrH1: number;
  snrH2: number;
  reverseSnr: number;
  stationarySnr: number;
  bestVra: number;
  bestVdec: number;
  estDistanceAU: number;
  fluxElectronsPerSec: number;
  rawCadences: number;
}

export function buildTileKey(sector: number, ra: number, dec: number): string {
  const safeSector = Math.max(1, Math.min(200, Math.round(sector)));
  const normRa = ((ra % 360) + 360) % 360;
  const safeDec = Math.max(-90, Math.min(90, dec));
  return `s${safeSector}_ra${Math.round(normRa * 1000)}_dec${Math.round((safeDec + 90) * 1000)}`;
}

function safeFinite(v: number, fallback = 0): number {
  return Number.isFinite(v) ? v : fallback;
}

function clamp(v: number, min: number, max: number): number {
  const f = safeFinite(v, min);
  return Math.max(min, Math.min(max, f));
}

function timestampToMs(val: unknown): number {
  if (val instanceof Timestamp) return val.toMillis();
  if (val && typeof val === 'object' && 'toMillis' in val && typeof (val as { toMillis: unknown }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  return Date.now();
}

/**
 * Generates a complete multi-epoch 80-column IAU MPC astrometric report block
 * using Observatory Code C57 (TESS Space Telescope).
 */
export function buildTessCandidateMpcReport(input: CandidateInput): string {
  const midJd = safeFinite(input.midEpochJd, 2460280.5);
  const cosDec = Math.max(0.1, Math.cos((input.detectedDec * Math.PI) / 180));
  const estMag = clamp(
    20.4 - 2.5 * Math.log10(Math.max(0.05, safeFinite(input.fluxElectronsPerSec, 0.5))),
    14.0,
    24.5
  );
  const shortId = `T${String(Math.round(input.sector)).padStart(2, '0')}${input.label
    .replace(/[^0-9]/g, '')
    .slice(-4)
    .padStart(4, '0')}`.slice(0, 7);

  // 3 astrometric epochs across the 25-day TESS sector (T-10d, T0, T+10d)
  const lines = [-240, 0, 240].map((dtHours) => {
    const jd = midJd + dtHours / 24;
    const ra = ((input.detectedRa + (input.bestVra * dtHours) / (3600 * cosDec)) % 360 + 360) % 360;
    const dec = clamp(input.detectedDec + (input.bestVdec * dtHours) / 3600, -90, 90);
    return buildMpc80Line(shortId, jd, ra, dec, estMag, 'C57');
  });

  const header = [
    `COD C57`,
    `OBS Observatorio TNO (Shift-and-Stack TESS FFI)`,
    `COM ${input.label} | S${input.sector} Cam${input.camera} CCD${input.ccd} | SNR=${input.bestSnr.toFixed(2)}s H1=${input.snrH1.toFixed(1)}s H2=${input.snrH2.toFixed(1)}s Rev=${input.reverseSnr.toFixed(1)}s Stat=${input.stationarySnr.toFixed(1)}s | v=(${input.bestVra.toFixed(2)},${input.bestVdec.toFixed(2)})"/h | ~${input.estDistanceAU.toFixed(1)} AU`,
  ];

  return [...header, ...lines].join('\n').slice(0, 1950);
}

/**
 * Loads the authenticated observer's campaign cursor, all already-explored tile keys,
 * and every permanently saved candidate discovery dossier from Firestore.
 */
export async function loadCloudHuntState(uid: string): Promise<CloudLoadedState> {
  const campaignPath = `campaigns/${uid}`;
  const tilesPath = `campaigns/${uid}/scannedTiles`;
  const candidatesPath = `campaigns/${uid}/candidates`;

  let campaign: CloudCampaignDoc | null = null;
  try {
    const snap = await getDoc(doc(db, 'campaigns', uid));
    if (snap.exists()) {
      const d = snap.data();
      campaign = {
        ownerId: String(d.ownerId ?? uid),
        campaignVersion: Number(d.campaignVersion ?? 3),
        tilesCompleted: Number(d.tilesCompleted ?? 0),
        totalRawCadences: Number(d.totalRawCadences ?? 0),
        areaScannedArcmin2: Number(d.areaScannedArcmin2 ?? 0),
        nextIndex: Number(d.nextIndex ?? 0),
        lastTileLabel: String(d.lastTileLabel ?? ''),
        updatedAtMs: timestampToMs(d.updatedAt),
      };
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, campaignPath);
  }

  const scannedTileKeys: string[] = [];
  try {
    const tilesQuery = query(
      collection(db, 'campaigns', uid, 'scannedTiles'),
      where('ownerId', '==', uid),
      limit(3000)
    );
    const tilesSnap = await getDocs(tilesQuery);
    tilesSnap.forEach((docSnap) => {
      const key = docSnap.data()?.tileKey;
      if (typeof key === 'string' && key.length > 0) {
        scannedTileKeys.push(key);
      } else {
        scannedTileKeys.push(docSnap.id);
      }
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, tilesPath);
  }

  const candidates: CloudCandidateRecord[] = [];
  try {
    const candQuery = query(
      collection(db, 'campaigns', uid, 'candidates'),
      where('ownerId', '==', uid),
      limit(200)
    );
    const candSnap = await getDocs(candQuery);
    candSnap.forEach((docSnap) => {
      const d = docSnap.data();
      candidates.push({
        id: docSnap.id,
        ownerId: String(d.ownerId ?? uid),
        campaignId: String(d.campaignId ?? uid),
        tileKey: String(d.tileKey ?? ''),
        label: String(d.label ?? ''),
        sector: Number(d.sector ?? 0),
        camera: Number(d.camera ?? 0),
        ccd: Number(d.ccd ?? 0),
        dateObs: String(d.dateObs ?? ''),
        midEpochJd: Number(d.midEpochJd ?? 0),
        ra: Number(d.ra ?? 0),
        dec: Number(d.dec ?? 0),
        detectedRa: Number(d.detectedRa ?? 0),
        detectedDec: Number(d.detectedDec ?? 0),
        raSexagesimal: String(d.raSexagesimal ?? ''),
        decSexagesimal: String(d.decSexagesimal ?? ''),
        bestSnr: Number(d.bestSnr ?? 0),
        snrH1: Number(d.snrH1 ?? 0),
        snrH2: Number(d.snrH2 ?? 0),
        reverseSnr: Number(d.reverseSnr ?? 0),
        stationarySnr: Number(d.stationarySnr ?? 0),
        bestVra: Number(d.bestVra ?? 0),
        bestVdec: Number(d.bestVdec ?? 0),
        estDistanceAU: Number(d.estDistanceAU ?? 0),
        fluxElectronsPerSec: Number(d.fluxElectronsPerSec ?? 0),
        rawCadences: Number(d.rawCadences ?? 0),
        mpcReport: String(d.mpcReport ?? ''),
        status: (d.status === 'verified' || d.status === 'false_positive'
          ? d.status
          : 'pending') as CandidateReviewStatus,
        notes: String(d.notes ?? ''),
        createdAtMs: timestampToMs(d.createdAt),
        updatedAtMs: timestampToMs(d.updatedAt),
      });
    });
    candidates.sort((a, b) => b.createdAtMs - a.createdAtMs);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, candidatesPath);
  }

  return { campaign, scannedTileKeys, candidates };
}

/**
 * Ensures the parent /campaigns/{uid} document exists and updates its cumulative counters.
 */
export async function upsertCloudCampaign(
  uid: string,
  existsAlready: boolean,
  stats: {
    campaignVersion: number;
    tilesCompleted: number;
    totalRawCadences: number;
    areaScannedArcmin2: number;
    nextIndex: number;
    lastTileLabel: string;
  }
): Promise<void> {
  const ref = doc(db, 'campaigns', uid);
  const safeVersion = Math.round(clamp(stats.campaignVersion, 1, 100));
  const safeTiles = Math.round(clamp(stats.tilesCompleted, 0, 1000000));
  const safeCadences = Math.max(0, Math.round(safeFinite(stats.totalRawCadences, 0)));
  const safeArea = Number(Math.max(0, safeFinite(stats.areaScannedArcmin2, 0)).toFixed(1));
  const safeNextIdx = Math.round(clamp(stats.nextIndex, 0, 100000));
  const safeLabel = (stats.lastTileLabel || '').slice(0, 80);

  if (!existsAlready) {
    try {
      await setDoc(ref, {
        ownerId: uid,
        campaignVersion: safeVersion,
        tilesCompleted: safeTiles,
        totalRawCadences: safeCadences,
        areaScannedArcmin2: safeArea,
        nextIndex: safeNextIdx,
        lastTileLabel: safeLabel,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `campaigns/${uid}`);
    }
  }

  try {
    await updateDoc(ref, {
      campaignVersion: safeVersion,
      tilesCompleted: safeTiles,
      totalRawCadences: safeCadences,
      areaScannedArcmin2: safeArea,
      nextIndex: safeNextIdx,
      lastTileLabel: safeLabel,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `campaigns/${uid}`);
  }
}

/**
 * Permanently logs an explored NASA TESS sky tile so it is never re-scanned after restarts.
 */
export async function saveScannedTileToCloud(
  uid: string,
  tile: ScannedTileInput
): Promise<void> {
  const safeKey = tile.tileKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (!safeKey) return;

  const tileRef = doc(db, 'campaigns', uid, 'scannedTiles', safeKey);
  const path = `campaigns/${uid}/scannedTiles/${safeKey}`;

  try {
    const existingSnap = await getDoc(tileRef);
    if (existingSnap.exists()) return;

    await setDoc(tileRef, {
      ownerId: uid,
      campaignId: uid,
      tileKey: safeKey,
      label: (tile.label || safeKey).slice(0, 80),
      sector: Math.round(clamp(tile.sector, 1, 200)),
      ra: clamp(((tile.ra % 360) + 360) % 360, 0, 360),
      dec: clamp(tile.dec, -90, 90),
      bestSnr: Number(safeFinite(tile.bestSnr).toFixed(3)),
      snrH1: Number(safeFinite(tile.snrH1).toFixed(3)),
      snrH2: Number(safeFinite(tile.snrH2).toFixed(3)),
      reverseSnr: Number(safeFinite(tile.reverseSnr).toFixed(3)),
      stationarySnr: Number(safeFinite(tile.stationarySnr).toFixed(3)),
      passed: Boolean(tile.passed),
      rawCadences: Math.max(0, Math.round(safeFinite(tile.rawCadences))),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

/**
 * Permanently archives a confirmed or manually bookmarked TNO candidate with full astrometry,
 * photometric metrics, and a 3-epoch IAU MPC 80-column report.
 */
export async function saveCandidateToCloud(
  uid: string,
  input: CandidateInput
): Promise<CloudCandidateRecord | null> {
  const safeTileKey = input.tileKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (!safeTileKey) return null;

  const candidateId = `cand_${safeTileKey}`.slice(0, 128);
  const candRef = doc(db, 'campaigns', uid, 'candidates', candidateId);
  const path = `campaigns/${uid}/candidates/${candidateId}`;

  try {
    const existingSnap = await getDoc(candRef);
    if (existingSnap.exists()) return null;

    const normRa = clamp(((input.ra % 360) + 360) % 360, 0, 360);
    const normDec = clamp(input.dec, -90, 90);
    const normDetRa = clamp(((input.detectedRa % 360) + 360) % 360, 0, 360);
    const normDetDec = clamp(input.detectedDec, -90, 90);
    const raSex = raToSexagesimal(normDetRa).slice(0, 24);
    const decSex = decToSexagesimal(normDetDec).slice(0, 24);
    const mpcReport = buildTessCandidateMpcReport({
      ...input,
      ra: normRa,
      dec: normDec,
      detectedRa: normDetRa,
      detectedDec: normDetDec,
    });

    const payload = {
      ownerId: uid,
      campaignId: uid,
      tileKey: safeTileKey,
      label: (input.label || safeTileKey).slice(0, 80),
      sector: Math.round(clamp(input.sector, 1, 200)),
      camera: Math.round(clamp(input.camera, 0, 4)),
      ccd: Math.round(clamp(input.ccd, 0, 4)),
      dateObs: (input.dateObs || '').slice(0, 40),
      midEpochJd: safeFinite(input.midEpochJd, 0),
      ra: normRa,
      dec: normDec,
      detectedRa: normDetRa,
      detectedDec: normDetDec,
      raSexagesimal: raSex,
      decSexagesimal: decSex,
      bestSnr: Number(safeFinite(input.bestSnr).toFixed(3)),
      snrH1: Number(safeFinite(input.snrH1).toFixed(3)),
      snrH2: Number(safeFinite(input.snrH2).toFixed(3)),
      reverseSnr: Number(safeFinite(input.reverseSnr).toFixed(3)),
      stationarySnr: Number(safeFinite(input.stationarySnr).toFixed(3)),
      bestVra: Number(safeFinite(input.bestVra).toFixed(3)),
      bestVdec: Number(safeFinite(input.bestVdec).toFixed(3)),
      estDistanceAU: Number(safeFinite(input.estDistanceAU).toFixed(2)),
      fluxElectronsPerSec: Number(safeFinite(input.fluxElectronsPerSec).toFixed(4)),
      rawCadences: Math.max(0, Math.round(safeFinite(input.rawCadences))),
      mpcReport,
      status: 'pending' as CandidateReviewStatus,
      notes: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    await setDoc(candRef, payload);

    const nowMs = Date.now();
    return {
      ...payload,
      id: candidateId,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

/**
 * Records a final scientific verdict ('verified' or 'false_positive') and observer notes
 * for a pending candidate. Once finalized, Firestore rules lock the status against overwrite.
 */
export async function reviewCandidateInCloud(
  uid: string,
  candidateId: string,
  status: 'verified' | 'false_positive',
  notes: string
): Promise<void> {
  const safeId = candidateId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  const candRef = doc(db, 'campaigns', uid, 'candidates', safeId);
  const path = `campaigns/${uid}/candidates/${safeId}`;

  try {
    await updateDoc(candRef, {
      status,
      notes: notes.trim().slice(0, 600),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}
