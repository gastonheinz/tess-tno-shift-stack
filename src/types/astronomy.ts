export interface SearchField {
  id: string;
  name: string;
  designation: string;
  constellation: string;
  survey: string;
  raDeg: number;
  decDeg: number;
  epochUtc: string;
  jdStart: number;
  pixscale: number; // arcsec per pixel (DECam = 0.262)
  cadenceHours: number;
  numFrames: number;
  // Underlying physical target characteristics in this ecliptic field
  trueVxArcsecHr: number;
  trueVyArcsecHr: number;
  trueStartX: number; // fraction of frame width (0..1)
  trueStartY: number; // fraction of frame height (0..1)
  apparentMagV: number;
  perFrameSnr: number;
  orbitalEccentricity: number;
  orbitalInclinationDeg: number;
  longitudeNodeDeg: number;
  notes: string;
  isKnownReference?: boolean;
  knownJplName?: string;
}

export interface EpochFrame {
  index: number;
  jd: number;
  utcLabel: string;
  dtHours: number;
  data: Float32Array;
  skyMedian: number;
  skySigma: number;
}

export interface VelocityCell {
  row: number;
  col: number;
  vx: number; // arcsec / hr
  vy: number; // arcsec / hr
  snr: number;
  peakX: number;
  peakY: number;
}

export interface OrbitalFit {
  heliocentricDistAU: number;
  semiMajorAxisAU: number;
  eccentricity: number;
  inclinationDeg: number;
  perihelionAU: number;
  aphelionAU: number;
  periodYears: number;
  longitudeNodeDeg: number;
  apparentMagV: number;
  absoluteMagH: number;
  diameterKm: number;
  albedo: number;
}

export interface AstrometricObservation {
  epochIndex: number;
  jd: number;
  utcLabel: string;
  raDeg: number;
  decDeg: number;
  magV: number;
  mpcLine: string;
}

export interface ShiftStackResult {
  field: SearchField;
  width: number;
  height: number;
  usedRealLegacyCutout: boolean;
  frames: EpochFrame[];
  rawMedianStack: Float32Array;
  subtractedFrames: Float32Array[];
  bestStack: Float32Array;
  bestSnrMap: Float32Array;
  bestVx: number;
  bestVy: number;
  bestSnr: number;
  singleFrameSnr: number;
  peakX: number;
  peakY: number;
  detectedRaDeg: number;
  detectedDecDeg: number;
  velocityGrid: VelocityCell[];
  gridRows: number;
  gridCols: number;
  vxMin: number;
  vxMax: number;
  vyMin: number;
  vyMax: number;
  orbit: OrbitalFit;
  observations: AstrometricObservation[];
  computeMs: number;
  stackMethod: 'sigma-clipped' | 'median';
}

export interface JplTnoObject {
  fullName: string;
  pdes: string;
  a: number | null;
  e: number | null;
  i: number | null;
  q: number | null;
  ad: number | null;
  periodY: number | null;
  H: number | null;
  diameterKm: number | null;
}

export type StretchMode = 'asinh' | 'zscale' | 'log' | 'linear';
export type ViewportMode = 'stacked' | 'blink' | 'decam' | 'residual';
