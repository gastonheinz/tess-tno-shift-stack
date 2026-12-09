import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRealTessShiftAndStack, type TessRealScanResult } from './src/server/tessShiftStack.ts';
import { OvernightTessHunter } from './src/server/overnightHunter.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Hardcoded upstream observatory endpoints (no arbitrary URL forwarding)
const LEGACY_SURVEY_CUTOUT_URL = 'https://www.legacysurvey.org/viewer/jpeg-cutout';
const JPL_SBDB_QUERY_URL = 'https://ssd-api.jpl.nasa.gov/sbdb_query.api';
const JPL_SBDB_OBJECT_URL = 'https://ssd-api.jpl.nasa.gov/sbdb.api';
const MAST_TESS_SECTOR_URL = 'https://mast.stsci.edu/tesscut/api/v0.1/sector';
const MAST_TESS_ASTROCUT_URL = 'https://mast.stsci.edu/tesscut/api/v0.1/astrocut';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB cap
const MAX_TESS_ZIP_BYTES = 145 * 1024 * 1024; // 145 MB cap for up to 23x23 real TESS FITS cubes
const FETCH_TIMEOUT_MS = 8500;
const TESS_FETCH_TIMEOUT_MS = 38000;

// In-memory cache to keep repeated telescope queries snappy and polite to public servers
const jsonCache = new Map<string, { expiresAt: number; payload: unknown }>();
const imageCache = new Map<string, { expiresAt: number; buffer: Buffer; contentType: string }>();
const tessScanCache = new Map<string, { expiresAt: number; payload: TessRealScanResult }>();
let tessScanBusy = false;

function parseBoundedNumber(
  raw: unknown,
  min: number,
  max: number,
  fallback: number
): number | null {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

async function createServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '512kb' }));

  // 1. Real DESI Legacy Survey DR10 (DECam) telescope cutout proxy
  app.get('/api/legacy-cutout', async (req, res) => {
    const ra = parseBoundedNumber(req.query.ra, 0, 360, 150.0);
    const dec = parseBoundedNumber(req.query.dec, -90, 90, 2.0);
    const sizeRaw = parseBoundedNumber(req.query.size, 64, 256, 192);
    const pixscale = parseBoundedNumber(req.query.pixscale, 0.15, 2.0, 0.262);

    if (ra === null || dec === null || sizeRaw === null || pixscale === null) {
      res.status(400).json({ error: 'Parámetros astronómicos fuera de rango válido.' });
      return;
    }

    const size = Math.round(sizeRaw);
    const cacheKey = `${ra.toFixed(4)}_${dec.toFixed(4)}_${size}_${pixscale.toFixed(3)}`;
    const cached = imageCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('X-Observatory-Source', 'DESI-Legacy-DR10-Cache');
      res.send(cached.buffer);
      return;
    }

    try {
      const target = new URL(LEGACY_SURVEY_CUTOUT_URL);
      target.searchParams.set('ra', ra.toFixed(5));
      target.searchParams.set('dec', dec.toFixed(5));
      target.searchParams.set('size', String(size));
      target.searchParams.set('layer', 'ls-dr10');
      target.searchParams.set('pixscale', pixscale.toFixed(3));

      const upstream = await fetch(target.toString(), {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { Accept: 'image/jpeg,image/png' },
      });

      if (!upstream.ok) {
        res.status(502).json({ error: 'El archivo DESI Legacy DR10 no devolvió recorte para estas coordenadas.' });
        return;
      }

      const contentType = upstream.headers.get('content-type') || 'image/jpeg';
      if (!contentType.startsWith('image/')) {
        res.status(502).json({ error: 'Respuesta inesperada del servidor de imágenes astronómicas.' });
        return;
      }

      const arrayBuffer = await upstream.arrayBuffer();
      if (arrayBuffer.byteLength > MAX_IMAGE_BYTES) {
        res.status(502).json({ error: 'El recorte excede el tamaño máximo permitido.' });
        return;
      }

      const buffer = Buffer.from(arrayBuffer);
      if (imageCache.size > 60) {
        const firstKey = imageCache.keys().next().value;
        if (firstKey) imageCache.delete(firstKey);
      }
      imageCache.set(cacheKey, {
        expiresAt: Date.now() + 30 * 60 * 1000,
        buffer,
        contentType,
      });

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('X-Observatory-Source', 'DESI-Legacy-DR10');
      res.send(buffer);
    } catch {
      res.status(504).json({ error: 'Tiempo agotado consultando DESI Legacy Survey DR10.' });
    }
  });

  // 2. Live NASA/JPL Small-Body Database Query API for real Trans-Neptunian Objects (TNOs)
  app.get('/api/jpl/tnos', async (req, res) => {
    const limitRaw = parseBoundedNumber(req.query.limit, 5, 120, 48);
    if (limitRaw === null) {
      res.status(400).json({ error: 'Parámetro limit inválido.' });
      return;
    }
    const limit = Math.round(limitRaw);
    const cacheKey = `jpl_tnos_${limit}`;
    const cached = jsonCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.payload);
      return;
    }

    try {
      const target = new URL(JPL_SBDB_QUERY_URL);
      target.searchParams.set('fields', 'full_name,pdes,a,e,i,q,ad,per_y,H,diameter');
      target.searchParams.set('sb-class', 'TNO');
      target.searchParams.set('sort', 'H');
      target.searchParams.set('limit', String(limit));

      const upstream = await fetch(target.toString(), {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      });

      if (!upstream.ok) {
        res.status(502).json({ error: 'Error consultando la base de datos JPL SBDB.' });
        return;
      }

      const raw = (await upstream.json()) as {
        fields?: string[];
        data?: Array<Array<string | number | null>>;
      };

      const rows = (raw.data || []).map((row) => ({
        fullName: String(row[0] ?? '').trim(),
        pdes: String(row[1] ?? '').trim(),
        a: row[2] !== null ? Number(row[2]) : null,
        e: row[3] !== null ? Number(row[3]) : null,
        i: row[4] !== null ? Number(row[4]) : null,
        q: row[5] !== null ? Number(row[5]) : null,
        ad: row[6] !== null ? Number(row[6]) : null,
        periodY: row[7] !== null ? Number(row[7]) : null,
        H: row[8] !== null ? Number(row[8]) : null,
        diameterKm: row[9] !== null ? Number(row[9]) : null,
      }));

      const payload = {
        source: 'NASA/JPL Small-Body Database (SBDB)',
        fetchedAt: new Date().toISOString(),
        count: rows.length,
        objects: rows,
      };

      jsonCache.set(cacheKey, {
        expiresAt: Date.now() + 20 * 60 * 1000,
        payload,
      });

      res.json(payload);
    } catch {
      res.status(504).json({ error: 'Tiempo agotado consultando NASA/JPL SBDB.' });
    }
  });

  // 3. Live NASA/JPL SBDB Single Object Ephemeris & Orbital Elements Lookup
  app.get('/api/jpl/object', async (req, res) => {
    const sstr = typeof req.query.sstr === 'string' ? req.query.sstr.trim() : '';
    if (!sstr || !/^[a-zA-Z0-9\s\-_()/]{1,40}$/.test(sstr)) {
      res.status(400).json({ error: 'Identificador de objeto astronómico inválido.' });
      return;
    }

    const cacheKey = `jpl_obj_${sstr.toLowerCase()}`;
    const cached = jsonCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.payload);
      return;
    }

    try {
      const target = new URL(JPL_SBDB_OBJECT_URL);
      target.searchParams.set('sstr', sstr);
      target.searchParams.set('phys-par', '1');

      const upstream = await fetch(target.toString(), {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      });

      if (!upstream.ok) {
        res.status(404).json({ error: 'Objeto no encontrado en NASA/JPL SBDB.' });
        return;
      }

      const raw = (await upstream.json()) as Record<string, unknown>;
      jsonCache.set(cacheKey, {
        expiresAt: Date.now() + 30 * 60 * 1000,
        payload: raw,
      });

      res.json(raw);
    } catch {
      res.status(504).json({ error: 'Tiempo agotado consultando NASA/JPL SBDB.' });
    }
  });

  // 4. Live NASA MAST TESSCut available sectors lookup for any (RA, Dec)
  app.get('/api/tess/sectors', async (req, res) => {
    const ra = parseBoundedNumber(req.query.ra, 0, 360, 26.7466);
    const dec = parseBoundedNumber(req.query.dec, -90, 90, -0.859);
    if (ra === null || dec === null) {
      res.status(400).json({ error: 'Coordenadas astronómicas inválidas.' });
      return;
    }

    try {
      const target = new URL(MAST_TESS_SECTOR_URL);
      target.searchParams.set('ra', ra.toFixed(5));
      target.searchParams.set('dec', dec.toFixed(5));

      const upstream = await fetch(target.toString(), {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      });
      if (!upstream.ok) {
        res.status(502).json({ error: 'Error consultando sectores disponibles en NASA MAST.' });
        return;
      }
      const data = await upstream.json();
      res.json(data);
    } catch {
      res.status(504).json({ error: 'Tiempo agotado consultando sectores TESS en MAST.' });
    }
  });

  // 5. Live NASA TESS Full-Frame Image FITS download & empirically-calibrated Shift-and-Stack
  app.get('/api/tess/scan', async (req, res) => {
    const ra = parseBoundedNumber(req.query.ra, 0, 360, 26.7466);
    const dec = parseBoundedNumber(req.query.dec, -90, 90, -0.859);
    const sectorRaw = parseBoundedNumber(req.query.sector, 1, 120, 70);
    const sizeRaw = parseBoundedNumber(req.query.size, 11, 23, 19);

    if (ra === null || dec === null || sectorRaw === null || sizeRaw === null) {
      res.status(400).json({ error: 'Parámetros TESS fuera de rango (tamaño permitido 11–23 px).' });
      return;
    }

    const sector = Math.round(sectorRaw);
    const size = Math.round(sizeRaw);
    const cacheKey = `tess_${ra.toFixed(4)}_${dec.toFixed(4)}_s${sector}_${size}`;
    const cached = tessScanCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.payload);
      return;
    }

    if (tessScanBusy) {
      res.status(429).json({ error: 'Hay un escaneo FITS de NASA TESS en curso. Espera unos segundos.' });
      return;
    }

    tessScanBusy = true;
    try {
      const target = new URL(MAST_TESS_ASTROCUT_URL);
      target.searchParams.set('ra', ra.toFixed(5));
      target.searchParams.set('dec', dec.toFixed(5));
      target.searchParams.set('x', String(size));
      target.searchParams.set('y', String(size));
      target.searchParams.set('sector', String(sector));

      const upstream = await fetch(target.toString(), {
        signal: AbortSignal.timeout(TESS_FETCH_TIMEOUT_MS),
        redirect: 'follow',
      });

      if (!upstream.ok) {
        res.status(502).json({
          error: `NASA MAST no devolvió datos FITS para RA ${ra.toFixed(2)}°, Dec ${dec.toFixed(2)}° en el Sector ${sector}.`,
        });
        return;
      }

      const contentLength = Number(upstream.headers.get('content-length') || 0);
      if (contentLength > MAX_TESS_ZIP_BYTES) {
        res.status(502).json({ error: 'El cubo FITS TESS supera el límite de memoria permitido.' });
        return;
      }

      const arrayBuf = await upstream.arrayBuffer();
      if (arrayBuf.byteLength > MAX_TESS_ZIP_BYTES) {
        res.status(502).json({ error: 'El cubo FITS TESS supera el límite de memoria permitido.' });
        return;
      }

      const scanResult = runRealTessShiftAndStack(Buffer.from(arrayBuf));

      if (tessScanCache.size >= 8) {
        const firstKey = tessScanCache.keys().next().value;
        if (firstKey) tessScanCache.delete(firstKey);
      }
      tessScanCache.set(cacheKey, {
        expiresAt: Date.now() + 30 * 60 * 1000,
        payload: scanResult,
      });

      res.json(scanResult);
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : 'Error descargando o procesando el cubo FITS real de NASA TESS.';
      res.status(502).json({ error: msg });
    } finally {
      tessScanBusy = false;
    }
  });

  // 6. Autonomous Server-Side Overnight NASA TESS Hunter (runs continuously until user stops it)
  const overnightHunter = new OvernightTessHunter(__dirname);
  overnightHunter.start();

  app.get('/api/tess/hunt/status', (_req, res) => {
    res.json(overnightHunter.getStatus());
  });

  app.post('/api/tess/hunt/control', (req, res) => {
    const action = typeof req.body?.action === 'string' ? req.body.action : '';
    if (action === 'start') {
      overnightHunter.start();
    } else if (action === 'pause') {
      overnightHunter.pause();
    } else {
      res.status(400).json({ error: 'Acción inválida (usa start o pause).' });
      return;
    }
    res.json(overnightHunter.getStatus());
  });

  app.post('/api/tess/hunt/sync-cloud', (req, res) => {
    const rawKeys = Array.isArray(req.body?.scannedTileKeys)
      ? req.body.scannedTileKeys
      : [];
    const safeKeys: string[] = [];
    for (const item of rawKeys.slice(0, 5000)) {
      if (typeof item === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(item)) {
        safeKeys.push(item);
      }
    }

    const tilesCompleted = parseBoundedNumber(
      req.body?.tilesCompleted,
      0,
      1000000,
      0
    );
    const totalRawCadences = parseBoundedNumber(
      req.body?.totalRawCadences,
      0,
      1e11,
      0
    );
    const areaScannedArcmin2 = parseBoundedNumber(
      req.body?.areaScannedArcmin2,
      0,
      1e8,
      0
    );
    const nextIndex = parseBoundedNumber(req.body?.nextIndex, 0, 100000, 0);

    const updated = overnightHunter.syncFromCloud({
      scannedTileKeys: safeKeys,
      tilesCompleted: tilesCompleted ?? undefined,
      totalRawCadences: totalRawCadences ?? undefined,
      areaScannedArcmin2: areaScannedArcmin2 ?? undefined,
      nextIndex: nextIndex ?? undefined,
    });

    res.json(updated);
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Observatorio TNO escuchando en http://0.0.0.0:${PORT}`);
  });
}

createServer();
