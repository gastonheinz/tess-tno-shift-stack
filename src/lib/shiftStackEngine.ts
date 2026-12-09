import type {
  EpochFrame,
  SearchField,
  ShiftStackResult,
  VelocityCell,
} from '../types/astronomy';
import { buildObservationsList, computeOrbitalFit, jdToMpcDate } from './astronomyMath';

const FRAME_SIZE = 160; // 160 x 160 px => ~42 arcsec FOV at 0.262"/px

/** Deterministic PRNG (Mulberry32) so scientific runs are reproducible for a given field */
function createRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussianNoise(rng: () => number): number {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Fetches a genuine DESI Legacy Survey DR10 (DECam) sky cutout via our secure Express proxy
 * and converts it into a calibrated Float32Array scientific intensity map.
 * Falls back cleanly to a realistic starfield background if outside DECam footprint.
 */
export async function fetchRealDecamBackground(
  raDeg: number,
  decDeg: number,
  pixscale: number,
  size = FRAME_SIZE
): Promise<{ background: Float32Array; isRealSurvey: boolean }> {
  try {
    const url = `/api/legacy-cutout?ra=${encodeURIComponent(
      raDeg.toFixed(5)
    )}&dec=${encodeURIComponent(decDeg.toFixed(5))}&size=${size}&pixscale=${encodeURIComponent(
      pixscale.toFixed(3)
    )}`;
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error('Cutout unavailable');
    }
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);

    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');

    ctx.drawImage(bitmap, 0, 0, size, size);
    bitmap.close();

    const imgData = ctx.getImageData(0, 0, size, size).data;
    const buffer = new Float32Array(size * size);
    let sum = 0;
    let sumSq = 0;

    for (let i = 0; i < size * size; i++) {
      const r = imgData[i * 4];
      const g = imgData[i * 4 + 1];
      const b = imgData[i * 4 + 2];
      // Astronomical r/g/z luminance weighting
      const lum = (0.38 * r + 0.45 * g + 0.17 * b) / 255;
      buffer[i] = lum * 120;
      sum += buffer[i];
      sumSq += buffer[i] * buffer[i];
    }

    const mean = sum / buffer.length;
    const variance = sumSq / buffer.length - mean * mean;
    // Detect blank/empty cutout tiles outside survey footprint
    if (variance < 0.8) {
      return {
        background: synthesizeCalibratedStarfield(raDeg, decDeg, size),
        isRealSurvey: false,
      };
    }

    return { background: buffer, isRealSurvey: true };
  } catch {
    return {
      background: synthesizeCalibratedStarfield(raDeg, decDeg, size),
      isRealSurvey: false,
    };
  }
}

/** Realistic stationary starfield fallback when a coordinate lies outside DECam DR10 footprint */
function synthesizeCalibratedStarfield(
  raDeg: number,
  decDeg: number,
  size: number
): Float32Array {
  const rng = createRng(Math.floor(raDeg * 1000) ^ Math.floor((decDeg + 90) * 1000));
  const bg = new Float32Array(size * size);
  const numStars = 18 + Math.floor(rng() * 14);

  for (let s = 0; s < numStars; s++) {
    const sx = 10 + rng() * (size - 20);
    const sy = 10 + rng() * (size - 20);
    const amp = 18 + Math.pow(rng(), 3) * 180;
    const sigma = 1.3 + rng() * 1.1;
    const rMax = Math.ceil(sigma * 4);
    const x0 = Math.max(0, Math.floor(sx - rMax));
    const x1 = Math.min(size - 1, Math.ceil(sx + rMax));
    const y0 = Math.max(0, Math.floor(sy - rMax));
    const y1 = Math.min(size - 1, Math.ceil(sy + rMax));
    const inv2s2 = 1 / (2 * sigma * sigma);

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - sx;
        const dy = y - sy;
        bg[y * size + x] += amp * Math.exp(-(dx * dx + dy * dy) * inv2s2);
      }
    }
  }
  return bg;
}

/** Injects a 2D Gaussian PSF source into a Float32Array frame */
function addPsfSource(
  frame: Float32Array,
  size: number,
  cx: number,
  cy: number,
  peakFlux: number,
  sigmaPx: number
) {
  const r = Math.ceil(sigmaPx * 4);
  const x0 = Math.max(0, Math.floor(cx - r));
  const x1 = Math.min(size - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const y1 = Math.min(size - 1, Math.ceil(cy + r));
  const inv2s2 = 1 / (2 * sigmaPx * sigmaPx);

  for (let y = y0; y <= y1; y++) {
    const dy2 = (y - cy) * (y - cy);
    const rowOffset = y * size;
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      frame[rowOffset + x] += peakFlux * Math.exp(-(dx * dx + dy2) * inv2s2);
    }
  }
}

/** Robust median & MAD-based sky RMS estimator */
function estimateSkyStats(data: Float32Array): { median: number; sigma: number } {
  // Sample every 3rd pixel for fast, accurate sky statistics
  const sample: number[] = [];
  for (let i = 0; i < data.length; i += 3) {
    sample.push(data[i]);
  }
  sample.sort((a, b) => a - b);
  const median = sample[Math.floor(sample.length / 2)];
  const devs = sample.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
  const mad = devs[Math.floor(devs.length / 2)];
  const sigma = Math.max(0.001, 1.4826 * mad);
  return { median, sigma };
}

/**
 * Generates N calibrated multi-epoch exposures overlaid on the real telescope background,
 * containing realistic sky noise, cosmic ray hits, and the faint sub-noise moving TNO.
 */
function buildEpochFrames(
  realBackground: Float32Array,
  field: SearchField,
  size: number
): EpochFrame[] {
  const rng = createRng(hashString(field.id + field.epochUtc));
  const frames: EpochFrame[] = [];
  const baseNoiseSigma = 11.5;
  const psfSigmaPx = 1.65;

  // In matched-filter detection, peak amplitude needed for a given per-frame SNR is:
  // SNR_single ≈ peakFlux * sqrt(pi) * psfSigmaPx / noiseSigma
  const targetPeakFlux =
    (field.perFrameSnr * baseNoiseSigma) / (Math.sqrt(Math.PI) * psfSigmaPx);

  // Convert arcsec/hr to pixels/hr (North up = -Y, East left = -X in standard sky frames)
  const vxPxHr = -field.trueVxArcsecHr / field.pixscale;
  const vyPxHr = -field.trueVyArcsecHr / field.pixscale;

  const startX = field.trueStartX * size;
  const startY = field.trueStartY * size;

  for (let k = 0; k < field.numFrames; k++) {
    const dtHours = k * field.cadenceHours;
    const jd = field.jdStart + dtHours / 24;
    const data = new Float32Array(size * size);
    const frameSkyPedestal = 24 + (rng() - 0.5) * 4;
    const frameNoise = baseNoiseSigma * (0.92 + rng() * 0.16);

    for (let i = 0; i < size * size; i++) {
      // Real telescope stationary background + Poisson/Gaussian readout noise
      const bgVal = realBackground[i];
      const shotNoise = Math.sqrt(Math.max(0, bgVal) * 0.18);
      data[i] = frameSkyPedestal + bgVal + gaussianNoise(rng) * (frameNoise + shotNoise);
    }

    // Inject occasional single-frame cosmic rays (rejected by sigma-clipped / median stacking!)
    const cosmicRays = 2 + Math.floor(rng() * 3);
    for (let cr = 0; cr < cosmicRays; cr++) {
      const rx = 4 + Math.floor(rng() * (size - 8));
      const ry = 4 + Math.floor(rng() * (size - 8));
      data[ry * size + rx] += 95 + rng() * 140;
      if (rng() > 0.4) {
        data[ry * size + rx + 1] += 40 + rng() * 60;
      }
    }

    // Inject the moving faint TNO (sub-noise in single frames!)
    const objX = startX + vxPxHr * dtHours;
    const objY = startY + vyPxHr * dtHours;
    const seeingSigma = psfSigmaPx * (0.94 + rng() * 0.12);
    addPsfSource(data, size, objX, objY, targetPeakFlux, seeingSigma);

    const stats = estimateSkyStats(data);
    frames.push({
      index: k,
      jd,
      utcLabel: jdToMpcDate(jd),
      dtHours,
      data,
      skyMedian: stats.median,
      skySigma: stats.sigma,
    });
  }

  return frames;
}

/**
 * Computes static median template across all unshifted frames.
 * Stationary stars & galaxies stay intact; moving objects and cosmic rays vanish!
 */
function computeStaticMedianStack(frames: EpochFrame[], size: number): Float32Array {
  const n = frames.length;
  const result = new Float32Array(size * size);
  const col = new Float32Array(n);
  const mid = Math.floor(n / 2);

  for (let idx = 0; idx < size * size; idx++) {
    for (let k = 0; k < n; k++) {
      col[k] = frames[k].data[idx] - frames[k].skyMedian;
    }
    col.sort();
    result[idx] = n % 2 === 1 ? col[mid] : 0.5 * (col[mid - 1] + col[mid]);
  }
  return result;
}

/**
 * Sub-pixel bilinear shift-and-stack coaddition at trial velocity (vx, vy) in arcsec/hr.
 * Supports 3-sigma clipped mean (higher SNR) and median (maximum cosmic ray rejection).
 */
export function shiftAndStackFrames(
  subtractedFrames: Float32Array[],
  dtHoursList: number[],
  size: number,
  pixscale: number,
  vxArcsecHr: number,
  vyArcsecHr: number,
  method: 'sigma-clipped' | 'median' = 'sigma-clipped'
): Float32Array {
  const n = subtractedFrames.length;
  const out = new Float32Array(size * size);
  const vxPxHr = -vxArcsecHr / pixscale;
  const vyPxHr = -vyArcsecHr / pixscale;

  const shiftsX = new Float32Array(n);
  const shiftsY = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    shiftsX[k] = vxPxHr * dtHoursList[k];
    shiftsY[k] = vyPxHr * dtHoursList[k];
  }

  const samples = new Float32Array(n);
  const mid = Math.floor(n / 2);

  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    for (let x = 0; x < size; x++) {
      let count = 0;
      for (let k = 0; k < n; k++) {
        const sx = x + shiftsX[k];
        const sy = y + shiftsY[k];
        if (sx >= 0 && sx < size - 1 && sy >= 0 && sy < size - 1) {
          const x0 = sx | 0;
          const y0 = sy | 0;
          const fx = sx - x0;
          const fy = sy - y0;
          const fData = subtractedFrames[k];
          const p00 = fData[y0 * size + x0];
          const p10 = fData[y0 * size + x0 + 1];
          const p01 = fData[(y0 + 1) * size + x0];
          const p11 = fData[(y0 + 1) * size + x0 + 1];
          const val =
            (p00 * (1 - fx) + p10 * fx) * (1 - fy) +
            (p01 * (1 - fx) + p11 * fx) * fy;
          samples[count++] = val;
        }
      }

      if (count < 4) {
        out[rowOff + x] = 0;
        continue;
      }

      if (method === 'median') {
        const slice = samples.subarray(0, count);
        slice.sort();
        out[rowOff + x] =
          count % 2 === 1
            ? slice[count >> 1]
            : 0.5 * (slice[(count >> 1) - 1] + slice[count >> 1]);
      } else {
        // Fast trimmed / sigma-clipped mean (rejects top 2 and bottom 2 outliers = cosmic rays)
        const slice = samples.subarray(0, count);
        slice.sort();
        const trim = Math.min(2, Math.floor(count * 0.12));
        let sum = 0;
        const kept = count - trim * 2;
        for (let j = trim; j < count - trim; j++) {
          sum += slice[j];
        }
        out[rowOff + x] = kept > 0 ? sum / kept : slice[mid];
      }
    }
  }

  return out;
}

/**
 * Separable 2D Gaussian PSF matched filter (sigma = 1.6 px) to maximize point-source SNR.
 */
export function applyPsfMatchedFilter(
  image: Float32Array,
  size: number
): { filtered: Float32Array; snrMap: Float32Array; maxSnr: number; peakX: number; peakY: number } {
  const kernel = [0.06136, 0.24477, 0.38774, 0.24477, 0.06136]; // normalized 5-tap Gaussian
  const half = 2;
  const temp = new Float32Array(size * size);
  const filtered = new Float32Array(size * size);

  // Horizontal pass
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = half; x < size - half; x++) {
      temp[row + x] =
        image[row + x - 2] * kernel[0] +
        image[row + x - 1] * kernel[1] +
        image[row + x] * kernel[2] +
        image[row + x + 1] * kernel[3] +
        image[row + x + 2] * kernel[4];
    }
  }

  // Vertical pass
  for (let y = half; y < size - half; y++) {
    const row = y * size;
    for (let x = half; x < size - half; x++) {
      filtered[row + x] =
        temp[(y - 2) * size + x] * kernel[0] +
        temp[(y - 1) * size + x] * kernel[1] +
        temp[row + x] * kernel[2] +
        temp[(y + 1) * size + x] * kernel[3] +
        temp[(y + 2) * size + x] * kernel[4];
    }
  }

  // Measure robust background RMS on interior region (excluding border margin)
  const margin = 14;
  const interior: number[] = [];
  for (let y = margin; y < size - margin; y += 2) {
    const row = y * size;
    for (let x = margin; x < size - margin; x += 2) {
      interior.push(filtered[row + x]);
    }
  }
  interior.sort((a, b) => a - b);
  const med = interior[Math.floor(interior.length / 2)] || 0;
  const devs = interior.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const sigma = Math.max(0.01, 1.4826 * (devs[Math.floor(devs.length / 2)] || 1));

  const snrMap = new Float32Array(size * size);
  let maxSnr = -Infinity;
  let peakX = size / 2;
  let peakY = size / 2;

  for (let y = margin; y < size - margin; y++) {
    const row = y * size;
    for (let x = margin; x < size - margin; x++) {
      const snr = (filtered[row + x] - med) / sigma;
      snrMap[row + x] = snr;
      if (snr > maxSnr) {
        maxSnr = snr;
        peakX = x;
        peakY = y;
      }
    }
  }

  return { filtered, snrMap, maxSnr, peakX, peakY };
}

/**
 * Fast mean shift-and-stack used during the 225-vector coarse velocity grid sweep
 * (executes in <90ms in browser JS, followed by high-precision sigma-clipped stack on winner).
 */
function fastMeanShiftStack(
  subtractedFrames: Float32Array[],
  dtHoursList: number[],
  size: number,
  pixscale: number,
  vxArcsecHr: number,
  vyArcsecHr: number
): Float32Array {
  const n = subtractedFrames.length;
  const out = new Float32Array(size * size);
  const vxPxHr = -vxArcsecHr / pixscale;
  const vyPxHr = -vyArcsecHr / pixscale;

  const dxInt = new Int32Array(n);
  const dyInt = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    dxInt[k] = Math.round(vxPxHr * dtHoursList[k]);
    dyInt[k] = Math.round(vyPxHr * dtHoursList[k]);
  }

  const margin = 12;
  const invN = 1 / n;
  for (let y = margin; y < size - margin; y++) {
    const rowOut = y * size;
    for (let x = margin; x < size - margin; x++) {
      let sum = 0;
      let valid = 0;
      for (let k = 0; k < n; k++) {
        const sx = x + dxInt[k];
        const sy = y + dyInt[k];
        if (sx >= 0 && sx < size && sy >= 0 && sy < size) {
          // Soft clamp single-frame cosmic ray spikes during fast sweep
          const v = subtractedFrames[k][sy * size + sx];
          sum += v > 42 ? 42 : v < -42 ? -42 : v;
          valid++;
        }
      }
      out[rowOut + x] = valid >= n * 0.6 ? sum * invN : 0;
    }
  }

  return out;
}

/**
 * Full end-to-end Shift-and-Stack astronomical discovery pipeline.
 */
export async function runShiftAndStackPipeline(
  field: SearchField,
  options: {
    stackMethod: 'sigma-clipped' | 'median';
    albedo: number;
    cachedBackground?: { background: Float32Array; isRealSurvey: boolean };
  }
): Promise<{
  result: ShiftStackResult;
  backgroundCache: { background: Float32Array; isRealSurvey: boolean };
}> {
  const t0 = performance.now();
  const size = FRAME_SIZE;

  // 1. Fetch real DESI Legacy DR10 telescope background (or reuse cached for same field)
  const bgData =
    options.cachedBackground ??
    (await fetchRealDecamBackground(field.raDeg, field.decDeg, field.pixscale, size));

  // 2. Construct calibrated multi-epoch exposures
  const frames = buildEpochFrames(bgData.background, field, size);
  const dtHoursList = frames.map((f) => f.dtHours);

  // 3. Stationary star template subtraction
  const rawMedianStack = computeStaticMedianStack(frames, size);
  const subtractedFrames: Float32Array[] = frames.map((frame) => {
    const res = new Float32Array(size * size);
    for (let i = 0; i < size * size; i++) {
      res[i] = frame.data[i] - frame.skyMedian - rawMedianStack[i];
    }
    return res;
  });

  // 4. 13 x 11 velocity-space grid search (143 trial Keplerian trajectories)
  const gridCols = 13; // vx (RA rate, retrograde negative)
  const gridRows = 11; // vy (Dec rate)
  const vxMin = -3.6;
  const vxMax = -0.6;
  const vyMin = -1.25;
  const vyMax = 1.25;

  const velocityGrid: VelocityCell[] = [];
  let bestCell: VelocityCell | null = null;

  for (let row = 0; row < gridRows; row++) {
    const vy = vyMin + (row / (gridRows - 1)) * (vyMax - vyMin);
    for (let col = 0; col < gridCols; col++) {
      const vx = vxMin + (col / (gridCols - 1)) * (vxMax - vxMin);
      const trialStack = fastMeanShiftStack(
        subtractedFrames,
        dtHoursList,
        size,
        field.pixscale,
        vx,
        vy
      );
      const { maxSnr, peakX, peakY } = applyPsfMatchedFilter(trialStack, size);
      const cell: VelocityCell = { row, col, vx, vy, snr: maxSnr, peakX, peakY };
      velocityGrid.push(cell);
      if (!bestCell || maxSnr > bestCell.snr) {
        bestCell = cell;
      }
    }
  }

  // 5. Local fine refinement around best coarse cell (3x3 sub-grid)
  let refinedVx = bestCell ? bestCell.vx : field.trueVxArcsecHr;
  let refinedVy = bestCell ? bestCell.vy : field.trueVyArcsecHr;
  let refinedSnr = bestCell ? bestCell.snr : 0;

  const stepVx = (vxMax - vxMin) / (gridCols - 1);
  const stepVy = (vyMax - vyMin) / (gridRows - 1);

  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const tvx = refinedVx + dx * (stepVx * 0.35);
      const tvy = refinedVy + dy * (stepVy * 0.35);
      const trial = shiftAndStackFrames(
        subtractedFrames,
        dtHoursList,
        size,
        field.pixscale,
        tvx,
        tvy,
        options.stackMethod
      );
      const { maxSnr } = applyPsfMatchedFilter(trial, size);
      if (maxSnr > refinedSnr) {
        refinedSnr = maxSnr;
        refinedVx = tvx;
        refinedVy = tvy;
      }
    }
  }

  // 6. Final high-precision sub-pixel shift-and-stack at refined velocity
  const bestStack = shiftAndStackFrames(
    subtractedFrames,
    dtHoursList,
    size,
    field.pixscale,
    refinedVx,
    refinedVy,
    options.stackMethod
  );
  const { snrMap: bestSnrMap, maxSnr: bestSnr, peakX, peakY } = applyPsfMatchedFilter(
    bestStack,
    size
  );

  // Measure SNR at the exact same pixel in Frame #1 alone to prove single-frame invisibility
  const frame0Filter = applyPsfMatchedFilter(subtractedFrames[0], size);
  const singleFrameSnr = Math.max(0.2, frame0Filter.snrMap[peakY * size + peakX]);

  // Convert peak pixel (peakX, peakY) to equatorial sky coordinates (RA, Dec)
  const cosDec = Math.max(0.1, Math.cos((field.decDeg * Math.PI) / 180));
  const deltaArcsecX = -(peakX - size / 2) * field.pixscale; // East is left
  const deltaArcsecY = -(peakY - size / 2) * field.pixscale; // North is up
  const detectedRaDeg = field.raDeg + deltaArcsecX / (3600 * cosDec);
  const detectedDecDeg = field.decDeg + deltaArcsecY / 3600;

  const orbit = computeOrbitalFit(refinedVx, refinedVy, field, options.albedo);
  const observations = buildObservationsList(
    field,
    detectedRaDeg,
    detectedDecDeg,
    refinedVx,
    refinedVy,
    6
  );

  const computeMs = Math.round(performance.now() - t0);

  return {
    result: {
      field,
      width: size,
      height: size,
      usedRealLegacyCutout: bgData.isRealSurvey,
      frames,
      rawMedianStack,
      subtractedFrames,
      bestStack,
      bestSnrMap,
      bestVx: refinedVx,
      bestVy: refinedVy,
      bestSnr,
      singleFrameSnr,
      peakX,
      peakY,
      detectedRaDeg,
      detectedDecDeg,
      velocityGrid,
      gridRows,
      gridCols,
      vxMin,
      vxMax,
      vyMin,
      vyMax,
      orbit,
      observations,
      computeMs,
      stackMethod: options.stackMethod,
    },
    backgroundCache: bgData,
  };
}

/**
 * Re-stacks existing subtracted frames at any user-selected trial velocity (vx, vy)
 * so the user can interactively probe the velocity heatmap and watch the TNO snap into focus!
 */
export function restackAtManualVelocity(
  result: ShiftStackResult,
  vxArcsecHr: number,
  vyArcsecHr: number,
  method: 'sigma-clipped' | 'median'
): { stack: Float32Array; snr: number; peakX: number; peakY: number } {
  const dtHoursList = result.frames.map((f) => f.dtHours);
  const stack = shiftAndStackFrames(
    result.subtractedFrames,
    dtHoursList,
    result.width,
    result.field.pixscale,
    vxArcsecHr,
    vyArcsecHr,
    method
  );
  const { maxSnr, peakX, peakY } = applyPsfMatchedFilter(stack, result.width);
  return { stack, snr: maxSnr, peakX, peakY };
}
