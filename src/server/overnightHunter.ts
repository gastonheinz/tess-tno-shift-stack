import fs from 'node:fs';
import path from 'node:path';
import { runRealTessShiftAndStack, type TessRealScanResult } from './tessShiftStack.ts';

const MAST_TESS_ASTROCUT_URL = 'https://mast.stsci.edu/tesscut/api/v0.1/astrocut';
const MAX_TESS_ZIP_BYTES = 145 * 1024 * 1024;
const TESS_FETCH_TIMEOUT_MS = 40000;
const CAMPAIGN_VERSION = 4;

// Phase 1 cumulative totals (Tiles #1..#190) used for totalQueue calculation
const PHASE1_TILES_DONE = 187;

// Verified user milestone prior to Phase 3 360° Ecliptic Expansion (558 tiles completed)
const RESUME_TARGET_LABEL = 'S92 Eclíptica #569';
const RESUME_TILES_DONE = 558;
const RESUME_RAW_CADENCES = 4088773;
const RESUME_AREA_ARCMIN2 = 24663.6;

export function buildServerTileKey(sector: number, ra: number, dec: number): string {
  const safeSector = Math.max(1, Math.min(200, Math.round(sector)));
  const normRa = ((ra % 360) + 360) % 360;
  const safeDec = Math.max(-90, Math.min(90, dec));
  return `s${safeSector}_ra${Math.round(normRa * 1000)}_dec${Math.round((safeDec + 90) * 1000)}`;
}

export interface HuntTileTarget {
  index: number;
  tileKey: string;
  label: string;
  sector: number;
  ra: number;
  dec: number;
  size: number;
}

export interface HuntTileSummary {
  index: number;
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
  passed: boolean;
  estDistanceAU: number;
  bestVra: number;
  bestVdec: number;
  fluxElectronsPerSec: number;
  rawCadences: number;
  scannedAt: string;
  error?: string;
}

export interface CloudSyncPayload {
  scannedTileKeys: string[];
  tilesCompleted?: number;
  totalRawCadences?: number;
  areaScannedArcmin2?: number;
  nextIndex?: number;
}

export interface OvernightHuntState {
  campaignVersion: number;
  running: boolean;
  startedAt: string;
  updatedAt: string;
  currentTile: HuntTileTarget | null;
  nextIndex: number;
  totalQueue: number;
  tilesCompleted: number;
  totalRawCadences: number;
  areaScannedArcmin2: number;
  cloudSyncedCount: number;
  latestScan: TessRealScanResult | null;
  latestScanLabel: string | null;
  confirmedDetections: HuntTileSummary[];
  recentLog: HuntTileSummary[];
}

/** Exact ecliptic plane Declination (deg) for a given Right Ascension (deg) */
function eclipticDecDeg(raDeg: number): number {
  const eps = (23.43929 * Math.PI) / 180;
  const raRad = (raDeg * Math.PI) / 180;
  return (Math.atan(Math.tan(eps) * Math.sin(raRad)) * 180) / Math.PI;
}

/**
 * Full 360° All-Ecliptic NASA TESS Discovery Queue.
 * Keeps Phase 2 indices (#191..#568) intact for backward key deduplication,
 * then adds Phase 3 (#569 onward, ~1,600+ brand-new virgin tiles):
 *   - Sector 92 (200s deep cadence, RA 275°–352°, Capricornus/Aquarius/Pisces)
 *   - Sector 91 (200s deep cadence, RA 184°–274°, Virgo/Libra/Scorpius/Sagittarius)
 *   - Sector 72 Extended (200s deep cadence, RA 123°–172°, Cancer/Leo)
 *   - Off-Ecliptic High-Inclination TNO Bands (β = ±0.75°, ±1.15° in Sectors 70, 71, 72)
 *   - Sectors 45 & 46 (RA 116°–202°, Cancer/Leo/Virgo)
 */
function buildAllEclipticQueue(): HuntTileTarget[] {
  const queue: HuntTileTarget[] = [];
  const seenKeys = new Set<string>();
  let displayNum = 191;

  const pushTile = (sector: number, raRaw: number, decRaw: number, prefix: string) => {
    const ra = Number((((raRaw % 360) + 360) % 360).toFixed(3));
    const dec = Number(Math.max(-89.5, Math.min(89.5, decRaw)).toFixed(3));
    const tileKey = buildServerTileKey(sector, ra, dec);
    if (seenKeys.has(tileKey)) return;
    seenKeys.add(tileKey);
    queue.push({
      index: queue.length,
      tileKey,
      label: `${prefix} #${displayNum++}`,
      sector,
      ra,
      dec,
      size: 19,
    });
  };

  // === PHASE 2 (Already swept: #191..#568) ===
  // 1. Remainder of Sector 42 (RA 358.4° -> 13.5°)
  for (const latOffset of [0, 0.35, -0.35]) {
    for (let step = 0; step < 17; step++) {
      const ra = (358.4 + step * 0.95) % 360;
      pushTile(42, ra, eclipticDecDeg(ra) + latOffset, 'S42 Eclíptica');
    }
  }
  // 2. Sector 43 (RA 16° -> 42°)
  for (const latOffset of [0, 0.35, -0.35]) {
    for (let ra = 16.0; ra <= 42.0; ra += 0.9) {
      pushTile(43, ra, eclipticDecDeg(ra) + latOffset, 'S43 Eclíptica');
    }
  }
  // 3. Sector 71 Extended (RA 66° -> 84°)
  for (const latOffset of [0, 0.35, -0.35]) {
    for (let ra = 66.0; ra <= 84.0; ra += 0.8) {
      pushTile(71, ra, eclipticDecDeg(ra) + latOffset, 'S71+ Eclíptica');
    }
  }
  // 4. Sector 72 (RA 85° -> 122°)
  for (const latOffset of [0, 0.35, -0.35]) {
    for (let ra = 85.0; ra <= 122.0; ra += 0.9) {
      pushTile(72, ra, eclipticDecDeg(ra) + latOffset, 'S72 Eclíptica');
    }
  }
  // 5. Sector 44 (RA 73° -> 117°)
  for (let ra = 73.0; ra <= 117.0; ra += 1.0) {
    pushTile(44, ra, eclipticDecDeg(ra), 'S44 Eclíptica');
  }

  // === PHASE 3: 360° ALL-ECLIPTIC MEGA EXPANSION (Brand-new virgin sky starting at #569!) ===
  // 6. Sector 92 (200s deep cadence, Cycle 7): RA 275° -> 352°, β = 0°, ±0.35°, ±0.75°
  for (const latOffset of [0, 0.35, -0.35, 0.75, -0.75]) {
    for (let ra = 275.0; ra <= 352.0; ra += 0.95) {
      pushTile(92, ra, eclipticDecDeg(ra) + latOffset, 'S92 Eclíptica');
    }
  }

  // 7. Sector 91 (200s deep cadence, Cycle 7): RA 184° -> 208° and 224° -> 274°, β = 0°, ±0.35°, ±0.75°
  for (const latOffset of [0, 0.35, -0.35, 0.75, -0.75]) {
    for (let ra = 184.0; ra <= 208.0; ra += 0.95) {
      pushTile(91, ra, eclipticDecDeg(ra) + latOffset, 'S91 Eclíptica');
    }
    for (let ra = 224.0; ra <= 274.0; ra += 0.95) {
      pushTile(91, ra, eclipticDecDeg(ra) + latOffset, 'S91 Eclíptica');
    }
  }

  // 8. Sector 72 Extended (200s deep cadence): RA 123° -> 172°, β = 0°, ±0.35°, ±0.75°
  for (const latOffset of [0, 0.35, -0.35, 0.75, -0.75]) {
    for (let ra = 123.0; ra <= 172.0; ra += 0.95) {
      pushTile(72, ra, eclipticDecDeg(ra) + latOffset, 'S72+ Eclíptica');
    }
  }

  // 9. Off-Ecliptic High-Inclination Deep TNO Bands (200s cadence, β = ±0.75°, ±1.15°)
  for (const latOffset of [0.75, -0.75, 1.15, -1.15]) {
    // Sector 70 (RA 350° -> 55° wrapping past 0°)
    for (let step = 0; step < 52; step++) {
      const ra = (350.0 + step * 1.25) % 360;
      pushTile(70, ra, eclipticDecDeg(ra) + latOffset, 'S70 Alta-Inc');
    }
    // Sector 71 (RA 45° -> 115°)
    for (let ra = 45.0; ra <= 115.0; ra += 1.25) {
      pushTile(71, ra, eclipticDecDeg(ra) + latOffset, 'S71 Alta-Inc');
    }
  }

  // 10. Sector 45 & Sector 46 (RA 116° -> 202°, Cancer/Leo/Virgo)
  for (const latOffset of [0, 0.35, -0.35]) {
    for (let ra = 116.0; ra <= 172.0; ra += 1.0) {
      pushTile(45, ra, eclipticDecDeg(ra) + latOffset, 'S45 Eclíptica');
    }
    for (let ra = 135.0; ra <= 202.0; ra += 1.0) {
      pushTile(46, ra, eclipticDecDeg(ra) + latOffset, 'S46 Eclíptica');
    }
  }

  return queue;
}

interface PersistedHuntFile extends Partial<OvernightHuntState> {
  scannedTileKeys?: string[];
  skippedTileKeys?: string[];
}

export class OvernightTessHunter {
  private readonly queue: HuntTileTarget[];
  private readonly resumeBaseIndex: number;
  private readonly dataDir: string;
  private readonly statePath: string;
  private readonly scannedKeys = new Set<string>();
  private readonly skippedKeys = new Set<string>();
  private state: OvernightHuntState;
  private loopActive = false;

  constructor(workspaceRoot: string) {
    this.queue = buildAllEclipticQueue();
    const foundIdx = this.queue.findIndex((t) => t.label === RESUME_TARGET_LABEL);
    this.resumeBaseIndex = foundIdx >= 0 ? foundIdx : 0;

    // Mark all previously explored Phase 2 tiles (#191..#568) as already scanned so none repeat
    for (let i = 0; i < this.resumeBaseIndex; i++) {
      this.scannedKeys.add(this.queue[i].tileKey);
    }

    this.dataDir = path.resolve(workspaceRoot, 'data');
    this.statePath = path.resolve(this.dataDir, 'overnight-hunt.json');
    if (!this.statePath.startsWith(this.dataDir + path.sep)) {
      throw new Error('Invalid state path confinement.');
    }
    this.state = this.loadState();
  }

  private loadState(): OvernightHuntState {
    const totalCombined = PHASE1_TILES_DONE + this.queue.length;
    try {
      if (fs.existsSync(this.statePath)) {
        const raw = JSON.parse(
          fs.readFileSync(this.statePath, 'utf8')
        ) as PersistedHuntFile;

        if (Array.isArray(raw.scannedTileKeys)) {
          for (const k of raw.scannedTileKeys) {
            if (typeof k === 'string' && k.length > 0 && k.length <= 64) {
              this.scannedKeys.add(k);
            }
          }
        }
        if (Array.isArray(raw.skippedTileKeys)) {
          for (const k of raw.skippedTileKeys) {
            if (typeof k === 'string' && k.length > 0 && k.length <= 64) {
              this.skippedKeys.add(k);
            }
          }
        }

        const diskTiles =
          typeof raw.tilesCompleted === 'number' ? raw.tilesCompleted : 0;
        const diskNext =
          typeof raw.nextIndex === 'number'
            ? raw.nextIndex % this.queue.length
            : this.resumeBaseIndex;

        if (diskTiles >= RESUME_TILES_DONE) {
          return {
            campaignVersion: CAMPAIGN_VERSION,
            running: true,
            startedAt: raw.startedAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            currentTile: null,
            nextIndex: Math.max(diskNext, this.resumeBaseIndex) % this.queue.length,
            totalQueue: totalCombined,
            tilesCompleted: diskTiles,
            totalRawCadences:
              typeof raw.totalRawCadences === 'number'
                ? Math.max(raw.totalRawCadences, RESUME_RAW_CADENCES)
                : RESUME_RAW_CADENCES,
            areaScannedArcmin2:
              typeof raw.areaScannedArcmin2 === 'number'
                ? Math.max(raw.areaScannedArcmin2, RESUME_AREA_ARCMIN2)
                : RESUME_AREA_ARCMIN2,
            cloudSyncedCount: this.scannedKeys.size,
            latestScan: raw.latestScan ?? null,
            latestScanLabel: raw.latestScanLabel ?? null,
            confirmedDetections: Array.isArray(raw.confirmedDetections)
              ? raw.confirmedDetections
              : [],
            recentLog: Array.isArray(raw.recentLog) ? raw.recentLog : [],
          };
        }
      }
    } catch {
      // Fall through to clean Phase 3 expansion baseline at S92 Eclíptica #569
    }

    return {
      campaignVersion: CAMPAIGN_VERSION,
      running: true,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentTile: null,
      nextIndex: this.resumeBaseIndex,
      totalQueue: totalCombined,
      tilesCompleted: RESUME_TILES_DONE,
      totalRawCadences: RESUME_RAW_CADENCES,
      areaScannedArcmin2: RESUME_AREA_ARCMIN2,
      cloudSyncedCount: this.scannedKeys.size,
      latestScan: null,
      latestScanLabel: null,
      confirmedDetections: [],
      recentLog: [],
    };
  }

  private persistState() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const filePayload: PersistedHuntFile = {
        ...this.state,
        scannedTileKeys: Array.from(this.scannedKeys),
        skippedTileKeys: Array.from(this.skippedKeys),
      };
      fs.writeFileSync(this.statePath, JSON.stringify(filePayload), 'utf8');
    } catch {
      // Non-fatal persistence error
    }
  }

  public getStatus(): OvernightHuntState {
    return this.state;
  }

  /**
   * Merges permanently saved explored tile keys and campaign counters from Firestore
   * so cold container restarts NEVER re-scan previously explored sky tiles.
   */
  public syncFromCloud(payload: CloudSyncPayload): OvernightHuntState {
    for (const key of payload.scannedTileKeys) {
      this.scannedKeys.add(key);
    }

    if (
      typeof payload.tilesCompleted === 'number' &&
      payload.tilesCompleted > this.state.tilesCompleted
    ) {
      this.state.tilesCompleted = Math.round(payload.tilesCompleted);
    }
    if (
      typeof payload.totalRawCadences === 'number' &&
      payload.totalRawCadences > this.state.totalRawCadences
    ) {
      this.state.totalRawCadences = Math.round(payload.totalRawCadences);
    }
    if (
      typeof payload.areaScannedArcmin2 === 'number' &&
      payload.areaScannedArcmin2 > this.state.areaScannedArcmin2
    ) {
      this.state.areaScannedArcmin2 = Number(payload.areaScannedArcmin2.toFixed(1));
    }
    if (
      typeof payload.nextIndex === 'number' &&
      payload.nextIndex >= 0 &&
      payload.nextIndex < this.queue.length &&
      payload.nextIndex > this.state.nextIndex
    ) {
      this.state.nextIndex = Math.round(payload.nextIndex);
    }

    this.advanceToNextUnscannedTile();
    this.state.cloudSyncedCount = this.scannedKeys.size;
    this.state.updatedAt = new Date().toISOString();
    this.persistState();
    return this.state;
  }

  private advanceToNextUnscannedTile(): HuntTileTarget | null {
    const n = this.queue.length;
    for (let offset = 0; offset < n; offset++) {
      const idx = (this.state.nextIndex + offset) % n;
      const candidate = this.queue[idx];
      if (
        !this.scannedKeys.has(candidate.tileKey) &&
        !this.skippedKeys.has(candidate.tileKey)
      ) {
        this.state.nextIndex = idx;
        return candidate;
      }
    }
    return null;
  }

  public start() {
    this.state.running = true;
    this.state.updatedAt = new Date().toISOString();
    this.persistState();
    if (!this.loopActive) {
      void this.runLoop();
    }
  }

  public pause() {
    this.state.running = false;
    this.state.currentTile = null;
    this.state.updatedAt = new Date().toISOString();
    this.persistState();
  }

  public isRunning(): boolean {
    return this.state.running;
  }

  private async runLoop() {
    if (this.loopActive) return;
    this.loopActive = true;

    while (this.state.running) {
      const tile = this.advanceToNextUnscannedTile();
      if (!tile) {
        this.state.running = false;
        this.state.currentTile = null;
        this.state.updatedAt = new Date().toISOString();
        this.persistState();
        break;
      }

      this.state.currentTile = tile;
      this.state.updatedAt = new Date().toISOString();

      try {
        const target = new URL(MAST_TESS_ASTROCUT_URL);
        target.searchParams.set('ra', tile.ra.toFixed(5));
        target.searchParams.set('dec', tile.dec.toFixed(5));
        target.searchParams.set('x', String(tile.size));
        target.searchParams.set('y', String(tile.size));
        target.searchParams.set('sector', String(tile.sector));

        const upstream = await fetch(target.toString(), {
          signal: AbortSignal.timeout(TESS_FETCH_TIMEOUT_MS),
          redirect: 'follow',
        });

        if (!upstream.ok) {
          throw new Error(`MAST HTTP ${upstream.status}`);
        }

        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.byteLength > MAX_TESS_ZIP_BYTES) {
          throw new Error('Cubo FITS excede el límite');
        }

        const result = runRealTessShiftAndStack(buf);
        const tileAreaArcmin2 = Math.pow((tile.size * 21) / 60, 2);

        const summary: HuntTileSummary = {
          index: tile.index,
          tileKey: tile.tileKey,
          label: tile.label,
          sector: result.sector,
          camera: result.camera,
          ccd: result.ccd,
          dateObs: result.dateObs,
          midEpochJd: result.midEpochJd,
          ra: tile.ra,
          dec: tile.dec,
          detectedRa: result.detectedRa,
          detectedDec: result.detectedDec,
          bestSnr: result.bestSnr,
          snrH1: result.snrH1,
          snrH2: result.snrH2,
          reverseSnr: result.reverseSnr,
          stationarySnr: result.stationarySnr,
          passed: result.passedSplitHalf,
          estDistanceAU: result.estDistanceAU,
          bestVra: result.bestVra,
          bestVdec: result.bestVdec,
          fluxElectronsPerSec: result.fluxElectronsPerSec,
          rawCadences: result.rawCadences,
          scannedAt: new Date().toISOString(),
        };

        this.scannedKeys.add(tile.tileKey);
        this.state.tilesCompleted += 1;
        this.state.totalRawCadences += result.rawCadences;
        this.state.areaScannedArcmin2 = Number(
          (this.state.areaScannedArcmin2 + tileAreaArcmin2).toFixed(1)
        );
        this.state.cloudSyncedCount = this.scannedKeys.size;
        this.state.latestScan = result;
        this.state.latestScanLabel = tile.label;
        this.state.recentLog = [summary, ...this.state.recentLog.slice(0, 29)];

        if (summary.passed) {
          this.state.confirmedDetections = [
            summary,
            ...this.state.confirmedDetections.slice(0, 19),
          ];
          console.log(
            `[CAZADOR TESS] ¡CANDIDATO LIMPIO CONFIRMADO! ${tile.label} | SNR=${summary.bestSnr}σ (H1=${summary.snrH1}σ, H2=${summary.snrH2}σ, Rev=${summary.reverseSnr}σ, Stat=${summary.stationarySnr}σ) | RA=${summary.detectedRa} Dec=${summary.detectedDec} | ~${summary.estDistanceAU} UA`
          );
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Error de red';
        // Mark CCD-gap or invalid MAST tiles as skipped so the hunter never gets stuck retrying one dead tile
        this.skippedKeys.add(tile.tileKey);
        this.state.recentLog = [
          {
            index: tile.index,
            tileKey: tile.tileKey,
            label: tile.label,
            sector: tile.sector,
            camera: 0,
            ccd: 0,
            dateObs: '',
            midEpochJd: 0,
            ra: tile.ra,
            dec: tile.dec,
            detectedRa: tile.ra,
            detectedDec: tile.dec,
            bestSnr: 0,
            snrH1: 0,
            snrH2: 0,
            reverseSnr: 0,
            stationarySnr: 0,
            passed: false,
            estDistanceAU: 0,
            bestVra: 0,
            bestVdec: 0,
            fluxElectronsPerSec: 0,
            rawCadences: 0,
            scannedAt: new Date().toISOString(),
            error: errMsg,
          },
          ...this.state.recentLog.slice(0, 29),
        ];
      }

      this.state.nextIndex = (this.state.nextIndex + 1) % this.queue.length;
      this.state.updatedAt = new Date().toISOString();
      this.persistState();

      // Polite 1.8s cooldown between MAST NASA FITS downloads
      await new Promise((resolve) => setTimeout(resolve, 1800));
    }

    this.state.currentTile = null;
    this.loopActive = false;
  }
}
