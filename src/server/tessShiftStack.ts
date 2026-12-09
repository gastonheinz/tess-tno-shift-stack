import zlib from 'node:zlib';

export interface TessVelocitySample {
  vra: number;
  vdec: number;
  snr: number;
}

export interface TessRealScanResult {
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
  stationarySnr: number;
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
  velocityGrid: TessVelocitySample[];
}

/**
 * Pure Node.js ZIP single-entry extractor (supports Store method 0 & Deflate method 8)
 * with zero external processes or shell execution.
 */
function extractFirstFitsFromZip(zipBuf: Buffer): Buffer {
  if (zipBuf.length < 30 || zipBuf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Archivo ZIP inválido devuelto por MAST TESSCut.');
  }
  const compressionMethod = zipBuf.readUInt16LE(8);
  const compSize = zipBuf.readUInt32LE(18);
  const nameLen = zipBuf.readUInt16LE(26);
  const extraLen = zipBuf.readUInt16LE(28);
  const dataOffset = 30 + nameLen + extraLen;

  // Handle data descriptor (compSize === 0 when flag bit 3 is set)
  let effectiveSize = compSize;
  if (effectiveSize === 0) {
    // Locate central directory header signature 0x02014b50
    const cdIdx = zipBuf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), dataOffset);
    effectiveSize = cdIdx > dataOffset ? cdIdx - dataOffset : zipBuf.length - dataOffset;
  }

  const slice = zipBuf.subarray(dataOffset, dataOffset + effectiveSize);
  if (compressionMethod === 0) {
    return slice;
  }
  if (compressionMethod === 8) {
    return zlib.inflateRawSync(slice);
  }
  throw new Error(`Método de compresión ZIP no soportado (${compressionMethod}).`);
}

function parseFitsHeader(buf: Buffer, offset: number): { kv: Record<string, string>; nextOffset: number } {
  let pos = offset;
  const kv: Record<string, string> = {};
  while (pos < buf.length) {
    const block = buf.subarray(pos, pos + 2880).toString('ascii');
    pos += 2880;
    let ended = false;
    for (let i = 0; i < 36; i++) {
      const card = block.slice(i * 80, (i + 1) * 80);
      if (card.startsWith('END     ')) {
        ended = true;
        break;
      }
      const eq = card.indexOf('=');
      if (eq > 0 && eq <= 10) {
        const key = card.slice(0, eq).trim();
        let val = card.slice(eq + 1).split('/')[0].trim();
        if (val.startsWith("'") && val.endsWith("'")) {
          val = val.slice(1, -1).trim();
        }
        kv[key] = val;
      }
    }
    if (ended) break;
  }
  return { kv, nextOffset: pos };
}

function medianOfFloat32(arr: Float32Array): number {
  const s = Float32Array.from(arr).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function robustStats(arr: Float32Array): { med: number; mad: number } {
  const vals: number[] = [];
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (Number.isFinite(v) && v !== 0) vals.push(v);
  }
  if (vals.length < 5) return { med: 0, mad: 1 };
  vals.sort((a, b) => a - b);
  const med = vals[vals.length >> 1];
  const devs = vals.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const mad = Math.max(1e-5, 1.4826 * devs[devs.length >> 1]);
  return { med, mad };
}

/**
 * Runs empirically-calibrated 2D-plane Shift-and-Stack + split-half validation
 * directly on a raw NASA TESS Full-Frame Image (FFI) Astrocut ZIP buffer.
 */
export function runRealTessShiftAndStack(zipBuffer: Buffer): TessRealScanResult {
  const tStartMs = performance.now();
  const fitsBuf = extractFirstFitsFromZip(zipBuffer);

  const h0 = parseFitsHeader(fitsBuf, 0);
  const h1 = parseFitsHeader(fitsBuf, h0.nextOffset);
  const naxis1 = Number(h1.kv.NAXIS1);
  const naxis2 = Number(h1.kv.NAXIS2);
  const tdimMatch = (h1.kv.TDIM5 || '(15, 15)').match(/(\d+)\s*,\s*(\d+)/);
  const nx = tdimMatch ? Number(tdimMatch[1]) : 15;
  const ny = tdimMatch ? Number(tdimMatch[2]) : 15;
  const npix = nx * ny;

  const dataStart = h1.nextOffset;
  const dataBytes = naxis1 * naxis2;
  const h2Start = dataStart + Math.ceil(dataBytes / 2880) * 2880;
  const h2 = parseFitsHeader(fitsBuf, h2Start);

  // Column byte offsets in TESSCut target pixel binary table
  const fluxOffset = 16 + npix * 4;
  const qualityOffset = 16 + npix * 4 * 5;

  const times: number[] = [];
  const rawFrames: Float32Array[] = [];
  for (let row = 0; row < naxis2; row++) {
    const base = dataStart + row * naxis1;
    if (base + qualityOffset + 4 > fitsBuf.length) break;
    const quality = fitsBuf.readInt32BE(base + qualityOffset);
    if (quality !== 0) continue;
    const t = fitsBuf.readDoubleBE(base);
    if (!Number.isFinite(t)) continue;
    const frame = new Float32Array(npix);
    let ok = true;
    for (let p = 0; p < npix; p++) {
      const v = fitsBuf.readFloatBE(base + fluxOffset + p * 4);
      if (!Number.isFinite(v)) {
        ok = false;
        break;
      }
      frame[p] = v;
    }
    if (ok) {
      times.push(t);
      rawFrames.push(frame);
    }
  }

  if (rawFrames.length < 40) {
    throw new Error('Insuficientes exposiciones válidas en este sector TESS.');
  }

  // Adaptive binning: ~1-hour median superframes (18 cadences at 200s, or 3 at 1800s)
  const medianDt = times.length > 2 ? times[2] - times[1] : 0.0023;
  const binSize = medianDt < 0.004 ? 18 : medianDt < 0.01 ? 6 : 2;

  const binnedTimes: number[] = [];
  const binnedFrames: Float32Array[] = [];
  for (let i = 0; i + binSize <= rawFrames.length; i += binSize) {
    if (times[i + binSize - 1] - times[i] > 0.25) continue;
    const mf = new Float32Array(npix);
    const tmp = new Float32Array(binSize);
    for (let p = 0; p < npix; p++) {
      for (let k = 0; k < binSize; k++) tmp[k] = rawFrames[i + k][p];
      tmp.sort();
      mf[p] = tmp[binSize >> 1];
    }
    binnedTimes.push(times[i + (binSize >> 1)]);
    binnedFrames.push(mf);
  }

  // Frame-wise sky background subtraction & Earthshine scattered-light rejection
  const nBins = binnedFrames.length;
  const frameBg = new Float32Array(nBins);
  for (let k = 0; k < nBins; k++) frameBg[k] = medianOfFloat32(binnedFrames[k]);
  const bgStats = robustStats(frameBg);

  const cleanTimes: number[] = [];
  const cleanFrames: Float32Array[] = [];
  for (let k = 0; k < nBins; k++) {
    if (frameBg[k] > bgStats.med + 2.8 * bgStats.mad) continue;
    const f = new Float32Array(npix);
    for (let p = 0; p < npix; p++) f[p] = binnedFrames[k][p] - frameBg[k];
    cleanTimes.push(binnedTimes[k]);
    cleanFrames.push(f);
  }

  const nClean = cleanFrames.length;
  if (nClean < 30) {
    throw new Error('Demasiada luz dispersa terrestre en este recorte TESS.');
  }
  const t0 = cleanTimes[Math.floor(nClean / 2)];

  // Static star template + relative bright/variable star mask (dilated by 1px)
  const starTemplate = new Float32Array(npix);
  const pixNoise = new Float32Array(npix);
  const col = new Float32Array(nClean);
  for (let p = 0; p < npix; p++) {
    for (let k = 0; k < nClean; k++) col[k] = cleanFrames[k][p];
    col.sort();
    const med = col[nClean >> 1];
    starTemplate[p] = med;
    for (let k = 0; k < nClean; k++) col[k] = Math.abs(cleanFrames[k][p] - med);
    col.sort();
    pixNoise[p] = Math.max(0.3, 1.4826 * col[nClean >> 1]);
  }

  const templateSky = robustStats(starTemplate);
  const noiseFloor = robustStats(pixNoise);
  // Tiered star mask: 2 = very bright star (>450 e-/s -> 2px halo mask), 1 = moderate star (1px mask), 0 = clean sky
  const starTier = new Uint8Array(npix);
  for (let p = 0; p < npix; p++) {
    const excess = starTemplate[p] - templateSky.med;
    if (excess > 450 || pixNoise[p] > noiseFloor.med + Math.max(18.0, 14 * noiseFloor.mad)) {
      starTier[p] = 2;
    } else if (
      excess > Math.max(110, 11 * templateSky.mad) ||
      pixNoise[p] > noiseFloor.med + Math.max(5.5, 5.5 * noiseFloor.mad)
    ) {
      starTier[p] = 1;
    }
  }
  const pixMask = new Uint8Array(npix).fill(1);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const tier = starTier[y * nx + x];
      if (tier === 0) continue;
      const rad = tier === 2 ? 2 : 1;
      for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy >= 0 && yy < ny && xx >= 0 && xx < nx) {
            pixMask[yy * nx + xx] = 0;
          }
        }
      }
    }
  }

  // Subtract static star template + per-frame 2D linear plane (removes Earthshine gradients)
  const resFrames = cleanFrames.map((cf) => {
    const r = new Float32Array(npix);
    let s1 = 0,
      sx = 0,
      sy = 0,
      sxx = 0,
      syy = 0,
      sz = 0,
      sxz = 0,
      syz = 0;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const p = y * nx + x;
        if (!pixMask[p]) continue;
        const z = cf[p] - starTemplate[p];
        if (Math.abs(z) > 4 * pixNoise[p]) continue;
        const xc = x - nx / 2;
        const yc = y - ny / 2;
        s1++;
        sx += xc;
        sy += yc;
        sxx += xc * xc;
        syy += yc * yc;
        sz += z;
        sxz += xc * z;
        syz += yc * z;
      }
    }
    const meanZ = s1 > 0 ? sz / s1 : 0;
    const bx = sxx > 1 ? (sxz - sx * meanZ) / sxx : 0;
    const by = syy > 1 ? (syz - sy * meanZ) / syy : 0;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const p = y * nx + x;
        if (!pixMask[p]) continue;
        const plane = meanZ + bx * (x - nx / 2) + by * (y - ny / 2);
        const diff = cf[p] - starTemplate[p] - plane;
        const lim = 4.5 * pixNoise[p];
        r[p] = diff > lim ? lim : diff < -lim ? -lim : diff;
      }
    }
    return r;
  });

  const invVar = new Float32Array(npix);
  for (let p = 0; p < npix; p++) {
    invVar[p] = pixMask[p] ? 1 / (pixNoise[p] * pixNoise[p]) : 0;
  }

  // Exact FITS WCS astrometry from HDU 2
  const crval1 = Number(h2.kv.CRVAL1);
  const crval2 = Number(h2.kv.CRVAL2);
  const crpix1 = Number(h2.kv.CRPIX1);
  const crpix2 = Number(h2.kv.CRPIX2);
  const cdelt1 = Number(h2.kv.CDELT1 || 1);
  const cdelt2 = Number(h2.kv.CDELT2 || 1);
  const cd11 = Number(h2.kv.CD1_1 ?? Number(h2.kv.PC1_1) * cdelt1);
  const cd12 = Number(h2.kv.CD1_2 ?? Number(h2.kv.PC1_2) * cdelt1);
  const cd21 = Number(h2.kv.CD2_1 ?? Number(h2.kv.PC2_1) * cdelt2);
  const cd22 = Number(h2.kv.CD2_2 ?? Number(h2.kv.PC2_2) * cdelt2);

  const cosDec = Math.max(0.05, Math.cos((crval2 * Math.PI) / 180));
  const det = cd11 * cd22 - cd12 * cd21;

  const skyRateToPixPerDay = (vra: number, vdec: number) => {
    const dA = (vra * 24) / 3600;
    const dD = (vdec * 24) / 3600;
    return {
      vx: (cd22 * dA - cd12 * dD) / det,
      vy: (-cd21 * dA + cd11 * dD) / det,
    };
  };

  const pixToSky = (x0: number, y0: number) => {
    const dx = x0 + 1 - crpix1;
    const dy = y0 + 1 - crpix2;
    return {
      ra: crval1 + (cd11 * dx + cd12 * dy) / cosDec,
      dec: crval2 + (cd21 * dx + cd22 * dy),
    };
  };

  const dtDays = cleanTimes.map((t) => t - t0);
  const kW = [0.25, 0.5, 0.25, 0.5, 1.0, 0.5, 0.25, 0.5, 0.25];
  const halfK = Math.floor(nClean / 2);

  const stackSlice = (vra: number, vdec: number, k0: number, k1: number) => {
    const { vx, vy } = skyRateToPixPerDay(vra, vdec);
    const num = new Float32Array(npix);
    const den = new Float32Array(npix);
    const cnt = new Int32Array(npix);
    for (let k = k0; k < k1; k++) {
      const sx = vx * dtDays[k];
      const sy = vy * dtDays[k];
      const rf = resFrames[k];
      for (let y = 0; y < ny; y++) {
        const yS = Math.round(y + sy);
        if (yS < 0 || yS >= ny) continue;
        const rDst = y * nx;
        const rSrc = yS * nx;
        for (let x = 0; x < nx; x++) {
          const xS = Math.round(x + sx);
          if (xS < 0 || xS >= nx) continue;
          const pS = rSrc + xS;
          const w = invVar[pS];
          if (w > 0) {
            num[rDst + x] += rf[pS] * w;
            den[rDst + x] += w;
            cnt[rDst + x]++;
          }
        }
      }
    }
    const rawSnr = new Float32Array(npix);
    const minCnt = Math.max(15, (k1 - k0) * 0.24);
    for (let y = 1; y < ny - 1; y++) {
      for (let x = 1; x < nx - 1; x++) {
        if (cnt[y * nx + x] < minCnt) continue;
        let sN = 0;
        let sD = 0;
        let ki = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const j = (y + dy) * nx + (x + dx);
            const kw = kW[ki++];
            if (den[j] > 0) {
              sN += kw * num[j];
              sD += kw * kw * den[j];
            }
          }
        }
        rawSnr[y * nx + x] = sD > 0 ? sN / Math.sqrt(sD) : 0;
      }
    }
    const stats = robustStats(rawSnr);
    let maxEmp = -Infinity;
    let bx = Math.floor(nx / 2);
    let by = Math.floor(ny / 2);
    const empMap = new Float32Array(npix);
    for (let p = 0; p < npix; p++) {
      if (rawSnr[p] === 0) continue;
      const e = (rawSnr[p] - stats.med) / stats.mad;
      empMap[p] = e;
      if (e > maxEmp) {
        maxEmp = e;
        bx = p % nx;
        by = Math.floor(p / nx);
      }
    }
    const peakIdx = by * nx + bx;
    return {
      maxEmp: Number.isFinite(maxEmp) ? maxEmp : 0,
      bx,
      by,
      empMap,
      flux: den[peakIdx] > 0 ? num[peakIdx] / den[peakIdx] : 0,
      frames: cnt[peakIdx],
    };
  };

  // Sweep outer Solar System retrograde velocity grid (vRA in [-3.4, -0.85]"/h, vDec in [-1.05, +0.45]"/h)
  const velocityGrid: TessVelocitySample[] = [];
  let best: (ReturnType<typeof stackSlice> & { vra: number; vdec: number }) | null = null;

  for (let vdec = -1.05; vdec <= 0.46; vdec += 0.15) {
    for (let vra = -3.4; vra <= -0.84; vra += 0.15) {
      const r = stackSlice(vra, vdec, 0, nClean);
      velocityGrid.push({
        vra: Number(vra.toFixed(2)),
        vdec: Number(vdec.toFixed(2)),
        snr: Number(r.maxEmp.toFixed(2)),
      });
      if (!best || r.maxEmp > best.maxEmp) {
        best = { ...r, vra, vdec };
      }
    }
  }

  if (!best) {
    throw new Error('No se encontraron píxeles útiles sin enmascarar en este recorte.');
  }

  const half1 = stackSlice(best.vra, best.vdec, 0, halfK);
  const half2 = stackSlice(best.vra, best.vdec, halfK, nClean);
  const reverseCheck = stackSlice(-best.vra, -best.vdec, 0, nClean);
  const stationaryCheck = stackSlice(0, 0, 0, nClean);
  const peakIdx = best.by * nx + best.bx;
  const snrH1 = half1.empMap[peakIdx] || 0;
  const snrH2 = half2.empMap[peakIdx] || 0;
  const reverseSnr = reverseCheck.maxEmp || 0;
  const stationarySnr = Math.abs(stationaryCheck.empMap[peakIdx] || 0);
  const peakStarExcess = starTemplate[peakIdx] - templateSky.med;
  const passedSplitHalf =
    best.maxEmp >= 6.2 &&
    snrH1 >= 3.2 &&
    snrH2 >= 3.2 &&
    best.maxEmp - reverseSnr >= 2.0 &&
    best.maxEmp - stationarySnr >= 2.5 &&
    peakStarExcess <= 40;
  const sky = pixToSky(best.bx, best.by);
  const rate = Math.max(0.25, Math.hypot(best.vra, best.vdec));

  return {
    source: 'NASA MAST TESSCut Full-Frame Images (FITS Real)',
    sector: Number(h1.kv.SECTOR) || 0,
    camera: Number(h1.kv.CAMERA) || 0,
    ccd: Number(h1.kv.CCD) || 0,
    dateObs: h1.kv['DATE-OBS'] || '',
    midEpochJd: t0 + 2457000,
    nx,
    ny,
    rawCadences: rawFrames.length,
    cleanHourlyBins: nClean,
    centerRa: crval1,
    centerDec: crval2,
    bestSnr: Number(best.maxEmp.toFixed(2)),
    snrH1: Number(snrH1.toFixed(2)),
    snrH2: Number(snrH2.toFixed(2)),
    reverseSnr: Number(reverseSnr.toFixed(2)),
    stationarySnr: Number(stationarySnr.toFixed(2)),
    passedSplitHalf,
    bestVra: Number(best.vra.toFixed(2)),
    bestVdec: Number(best.vdec.toFixed(2)),
    estDistanceAU: Number((148 / rate).toFixed(1)),
    detectedRa: Number(sky.ra.toFixed(5)),
    detectedDec: Number(sky.dec.toFixed(5)),
    peakX: best.bx,
    peakY: best.by,
    fluxElectronsPerSec: Number(best.flux.toFixed(3)),
    framesUsed: best.frames,
    computeMs: Math.round(performance.now() - tStartMs),
    bestMap: Array.from(best.empMap, (v) => Number(v.toFixed(2))),
    half1Map: Array.from(half1.empMap, (v) => Number(v.toFixed(2))),
    half2Map: Array.from(half2.empMap, (v) => Number(v.toFixed(2))),
    starTemplate: Array.from(starTemplate, (v) => Number(v.toFixed(1))),
    velocityGrid,
  };
}
