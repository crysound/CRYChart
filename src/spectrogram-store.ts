import type { Interval } from "./contracts.js";

export type SpectrogramYBoundary =
  | "clamped-center"
  | "extrapolated-center"
  | "edge";

export type SpectrogramStorageFormat =
  | "float32"
  | "float16"
  | "uint16-normalized";

export interface SpectrogramValueRange {
  min: number;
  max: number;
}

export type SpectrogramYAxisSpec =
  | {
      kind: "uniform";
      start: number;
      step: number;
      count: number;
      boundary?: SpectrogramYBoundary;
      clampMin?: number;
    }
  | {
      kind: "explicit";
      centers: ArrayLike<number>;
      edges?: ArrayLike<number>;
      midpointSpace?: "auto" | "linear" | "log";
      boundary?: "clamped-center" | "extrapolated-center";
    };

export interface SpectrogramYGeometry {
  readonly rows: number;
  readonly centers: Float64Array;
  readonly linearEdges: Float64Array;
  readonly logEdges: Float64Array;
  readonly hasExplicitEdges: boolean;
  readonly minY: number;
  readonly maxY: number;
  readonly firstPositiveRow: number;
  readonly minPositiveY: number | undefined;
  readonly maxPositiveY: number | undefined;
}

export interface SpectrogramColumnBatch {
  xStarts: ArrayLike<number>;
  xEnds: ArrayLike<number>;
  values: Float32Array | readonly ArrayLike<number>[];
}

export interface SpectrogramRetentionPolicy {
  /** Hard CPU byte limit; takes precedence over preserveVisible. */
  maxBytes?: number;
  /** Hard retained column limit; takes precedence over preserveVisible. */
  maxColumns?: number;
  /** Soft preference within budget; never overrides hard limits. */
  preserveVisible?: boolean;
}

export interface SpectrogramTileLod {
  readonly factor: 4 | 16;
  readonly count: number;
  readonly xStarts: Float64Array;
  readonly xEnds: Float64Array;
  /** Column-major layout: col * rows + row. */
  readonly values: Float32Array | Uint16Array;
  readonly revision: number;
}

export interface SpectrogramTile {
  readonly id: number;
  readonly capacity: number;
  readonly rows: number;
  readonly storageFormat: SpectrogramStorageFormat;
  readonly valueRange?: SpectrogramValueRange;
  readonly enableTimeLod: boolean;
  count: number;
  readonly xStarts: Float64Array;
  readonly xEnds: Float64Array;
  /** Column-major layout: col * rows + row. */
  readonly values: Float32Array | Uint16Array;
  minX: number;
  maxX: number;
  revision: number;
  dirtyStartCol: number;
  dirtyEndCol: number;
  fullDirty: boolean;
  lod4?: SpectrogramTileLod;
  lod16?: SpectrogramTileLod;
  lodBytes: number;
}

export interface SpectrogramColumnHit {
  tile: SpectrogramTile;
  localCol: number;
  retainedCol: number;
  xStart: number;
  xEnd: number;
}

export interface SpectrogramColumnView {
  readonly xStart: number;
  readonly xEnd: number;
  /** Read-only view into internal tile storage (or decoded copy for 16-bit formats); do not mutate in place. */
  readonly values: Float32Array;
}

export interface SpectrogramMemoryStats {
  cpuBytes: number;
  tileCount: number;
  columnCount: number;
  evictedBeforeX: number | undefined;
  gpuBytes: number;
  gpuTiles: number;
}

export interface AxisLookupLike {
  type: string;
  inverted: boolean;
  fractionToValue(fraction: number): number;
}

const DEFAULT_TILE_COLUMNS = 256;
const MAX_TILE_COLUMNS = 4096;
const FLOAT16_NAN = 0x7e00;
const UINT16_NAN = 0xffff;
const UINT16_MAX_VALID = 0xfffe;

let globalNextTileId = 1;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

/** Convert an IEEE-754 float32/number into an IEEE-754 binary16 bit pattern (round-to-nearest-even). */
export function float32ToFloat16(value: number): number {
  if (Number.isNaN(value)) return FLOAT16_NAN;
  f32Scratch[0] = value;
  const x = u32Scratch[0]!;
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  const mant = x & 0x7fffff;

  if (exp === 0xff) {
    // Infinity or NaN.
    return mant !== 0 ? FLOAT16_NAN : sign | 0x7c00;
  }

  const unbiased = exp - 127;
  if (unbiased > 15) {
    // Overflow to +-Infinity (shader treats exponent 31 as non-finite).
    return sign | 0x7c00;
  }

  if (unbiased < -14) {
    // Subnormal or underflow to signed zero.
    if (unbiased < -25) return sign;
    const shift = -14 - unbiased;
    const sig = 0x800000 | mant;
    const totalShift = shift + 13;
    let halfMant = sig >>> totalShift;
    const remMask = (1 << totalShift) - 1;
    const rem = sig & remMask;
    const halfway = 1 << (totalShift - 1);
    if (rem > halfway || (rem === halfway && (halfMant & 1) !== 0)) {
      halfMant += 1;
    }
    return sign | halfMant;
  }

  // Normal binary16 value with round-to-nearest-even.
  let halfExp = unbiased + 15;
  let halfMant = mant >>> 13;
  const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (halfMant & 1) !== 0)) {
    halfMant += 1;
    if (halfMant === 0x400) {
      halfMant = 0;
      halfExp += 1;
      if (halfExp >= 31) return sign | 0x7c00;
    }
  }
  return sign | (halfExp << 10) | halfMant;
}

/** Decode an IEEE-754 binary16 bit pattern back to a JavaScript number. */
export function float16ToFloat32(bits: number): number {
  const h = bits & 0xffff;
  const sign = (h & 0x8000) !== 0 ? -1 : 1;
  const exp = (h >>> 10) & 0x1f;
  const mant = h & 0x3ff;
  if (exp === 0) {
    if (mant === 0) return sign < 0 ? -0 : 0;
    return sign * mant * 5.960464477539063e-8; // 2^-24
  }
  if (exp === 31) {
    return mant === 0 ? sign * Infinity : NaN;
  }
  return sign * (1 + mant / 1024) * Math.pow(2, exp - 15);
}

/** Quantize a finite number into uint16 [0..65534], reserving 0xFFFF for NaN/missing. */
export function encodeUint16Normalized(
  value: number,
  range: SpectrogramValueRange,
): number {
  if (!Number.isFinite(value)) return UINT16_NAN;
  const span = range.max - range.min;
  if (!(span > 0)) return 0;
  const t = Math.max(0, Math.min(1, (value - range.min) / span));
  return Math.round(t * UINT16_MAX_VALID);
}

/** Decode a uint16-normalized sample back to a number (0xFFFF -> NaN). */
export function decodeUint16Normalized(
  bits: number,
  range: SpectrogramValueRange,
): number {
  const q = bits & 0xffff;
  if (q === UINT16_NAN) return NaN;
  return range.min + (q / UINT16_MAX_VALID) * (range.max - range.min);
}

export function decodeTileSample(
  tile: Pick<SpectrogramTile, "storageFormat" | "valueRange">,
  raw: number,
): number {
  if (tile.storageFormat === "float32") return raw;
  if (tile.storageFormat === "float16") return float16ToFloat32(raw);
  return decodeUint16Normalized(raw, tile.valueRange!);
}

export function readTileValue(
  tile: SpectrogramTile,
  col: number,
  row: number,
): number {
  const raw = tile.values[col * tile.rows + row]!;
  return decodeTileSample(tile, raw);
}

function encodeSample(
  value: number,
  format: SpectrogramStorageFormat,
  range?: SpectrogramValueRange,
): number {
  if (format === "float32") return value;
  if (format === "float16") return float32ToFloat16(value);
  return encodeUint16Normalized(value, range!);
}

function validateFiniteNumber(value: number, label: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number`);
  }
}

export function validateStorageFormat(
  format: SpectrogramStorageFormat,
  valueRange?: SpectrogramValueRange,
): SpectrogramValueRange | undefined {
  if (
    format !== "float32" &&
    format !== "float16" &&
    format !== "uint16-normalized"
  ) {
    throw new TypeError(
      "Spectrogram storageFormat must be float32, float16, or uint16-normalized",
    );
  }
  if (format === "uint16-normalized") {
    if (
      !valueRange ||
      typeof valueRange !== "object" ||
      !Number.isFinite(valueRange.min) ||
      !Number.isFinite(valueRange.max) ||
      !(valueRange.max > valueRange.min)
    ) {
      throw new RangeError(
        "Spectrogram uint16-normalized requires finite valueRange with max > min",
      );
    }
    return { min: valueRange.min, max: valueRange.max };
  }
  return undefined;
}

export function buildSpectrogramYGeometry(
  spec: SpectrogramYAxisSpec,
): SpectrogramYGeometry {
  if (!spec || typeof spec !== "object") {
    throw new TypeError("Spectrogram Y axis spec must be an object");
  }
  if (spec.kind === "uniform") {
    validateFiniteNumber(spec.start, "Spectrogram Y start");
    validateFiniteNumber(spec.step, "Spectrogram Y step");
    if (!(spec.step > 0)) {
      throw new RangeError("Spectrogram Y step must be positive");
    }
    if (!Number.isSafeInteger(spec.count) || spec.count < 1) {
      throw new RangeError("Spectrogram Y count must be a positive integer");
    }
    if (spec.clampMin !== undefined) {
      validateFiniteNumber(spec.clampMin, "Spectrogram Y clampMin");
    }
    const rows = spec.count;
    const boundary = spec.boundary ?? "clamped-center";
    const centers = new Float64Array(rows);
    const linearEdges = new Float64Array(rows + 1);
    if (boundary === "edge") {
      for (let r = 0; r < rows; r++) {
        const low = spec.start + r * spec.step;
        linearEdges[r] = low;
        centers[r] = low + 0.5 * spec.step;
      }
      linearEdges[rows] = spec.start + rows * spec.step;
    } else {
      for (let r = 0; r < rows; r++) {
        centers[r] = spec.start + r * spec.step;
      }
      for (let r = 1; r < rows; r++) {
        linearEdges[r] = spec.start + (r - 0.5) * spec.step;
      }
      if (boundary === "clamped-center" && rows > 1) {
        linearEdges[0] = centers[0]!;
        linearEdges[rows] = centers[rows - 1]!;
      } else {
        const lower = spec.start - 0.5 * spec.step;
        linearEdges[0] =
          spec.clampMin !== undefined ? Math.max(spec.clampMin, lower) : lower;
        linearEdges[rows] = spec.start + (rows - 0.5) * spec.step;
      }
    }
    const logEdges = new Float64Array(linearEdges);
    return finalizeYGeometry(centers, linearEdges, logEdges, false);
  }

  if (spec.kind === "explicit") {
    const rawCenters = spec.centers;
    if (!rawCenters || !Number.isSafeInteger(rawCenters.length) || rawCenters.length < 1) {
      throw new RangeError("Spectrogram explicit Y centers must be non-empty");
    }
    const rows = rawCenters.length;
    const centers = new Float64Array(rows);
    for (let r = 0; r < rows; r++) {
      const value = Number(rawCenters[r]);
      validateFiniteNumber(value, `Spectrogram Y center[${r}]`);
      if (r > 0 && !(value > centers[r - 1]!)) {
        throw new RangeError("Spectrogram Y centers must be strictly increasing");
      }
      centers[r] = value;
    }
    if (spec.edges !== undefined) {
      if (spec.edges.length !== rows + 1) {
        throw new RangeError("Spectrogram explicit Y edges must have length centers.length + 1");
      }
      const edges = new Float64Array(rows + 1);
      for (let i = 0; i <= rows; i++) {
        const value = Number(spec.edges[i]);
        validateFiniteNumber(value, `Spectrogram Y edge[${i}]`);
        if (i > 0 && value < edges[i - 1]!) {
          throw new RangeError("Spectrogram Y edges must be non-decreasing");
        }
        edges[i] = value;
      }
      for (let r = 0; r < rows; r++) {
        if (centers[r]! < edges[r]! || centers[r]! > edges[r + 1]!) {
          throw new RangeError("Each spectrogram Y center must fall within its edges");
        }
      }
      return finalizeYGeometry(centers, edges, new Float64Array(edges), true);
    }

    const boundary = spec.boundary ?? "clamped-center";
    const midpointSpace = spec.midpointSpace ?? "auto";
    const linearEdges = new Float64Array(rows + 1);
    const logEdges = new Float64Array(rows + 1);
    for (let r = 1; r < rows; r++) {
      const a = centers[r - 1]!;
      const b = centers[r]!;
      const linearMid = 0.5 * (a + b);
      linearEdges[r] = linearMid;
      logEdges[r] =
        midpointSpace !== "linear" && a > 0 && b > 0
          ? Math.sqrt(a * b)
          : linearMid;
    }
    if (rows === 1) {
      const c = centers[0]!;
      const half = Math.abs(c) > 0 ? Math.abs(c) * 0.5 : 0.5;
      linearEdges[0] = c - half;
      linearEdges[1] = c + half;
      logEdges[0] = c > 0 ? c / Math.SQRT2 : linearEdges[0]!;
      logEdges[1] = c > 0 ? c * Math.SQRT2 : linearEdges[1]!;
    } else if (boundary === "clamped-center") {
      linearEdges[0] = centers[0]!;
      linearEdges[rows] = centers[rows - 1]!;
      logEdges[0] = centers[0]!;
      logEdges[rows] = centers[rows - 1]!;
    } else {
      linearEdges[0] = centers[0]! - 0.5 * (centers[1]! - centers[0]!);
      linearEdges[rows] =
        centers[rows - 1]! + 0.5 * (centers[rows - 1]! - centers[rows - 2]!);
      logEdges[0] =
        midpointSpace !== "linear" && centers[0]! > 0 && centers[1]! > 0
          ? (centers[0]! * centers[0]!) / Math.sqrt(centers[0]! * centers[1]!)
          : linearEdges[0]!;
      logEdges[rows] =
        midpointSpace !== "linear" &&
        centers[rows - 2]! > 0 &&
        centers[rows - 1]! > 0
          ? (centers[rows - 1]! * centers[rows - 1]!) /
            Math.sqrt(centers[rows - 2]! * centers[rows - 1]!)
          : linearEdges[rows]!;
    }
    return finalizeYGeometry(centers, linearEdges, logEdges, false);
  }

  throw new TypeError("Unsupported spectrogram Y axis spec kind");
}

function finalizeYGeometry(
  centers: Float64Array,
  linearEdges: Float64Array,
  logEdges: Float64Array,
  hasExplicitEdges: boolean,
): SpectrogramYGeometry {
  const rows = centers.length;
  let firstPositiveRow = rows;
  for (let r = 0; r < rows; r++) {
    if (centers[r]! > 0 && logEdges[r + 1]! > 0) {
      firstPositiveRow = r;
      break;
    }
  }
  let minPositiveY: number | undefined;
  let maxPositiveY: number | undefined;
  if (firstPositiveRow < rows) {
    const lower = logEdges[firstPositiveRow]!;
    minPositiveY = lower > 0 ? lower : centers[firstPositiveRow]!;
    maxPositiveY = Math.max(logEdges[rows]!, centers[rows - 1]!);
  }
  return {
    rows,
    centers,
    linearEdges,
    logEdges,
    hasExplicitEdges,
    minY: linearEdges[0]!,
    maxY: linearEdges[rows]!,
    firstPositiveRow,
    minPositiveY,
    maxPositiveY,
  };
}

/** Find the row index containing value `y` under linear or logarithmic axis semantics, or -1 if outside/invalid. */
export function findSpectrogramRow(
  geom: SpectrogramYGeometry,
  y: number,
  logarithmic: boolean,
): number {
  if (!Number.isFinite(y) || geom.rows === 0) return -1;
  const edges = logarithmic ? geom.logEdges : geom.linearEdges;
  const firstRow = logarithmic ? geom.firstPositiveRow : 0;
  if (firstRow >= geom.rows) return -1;
  const minEdge = logarithmic
    ? Math.max(edges[firstRow]!, geom.minPositiveY ?? 0)
    : edges[0]!;
  const maxEdge = edges[geom.rows]!;
  if (logarithmic && !(y > 0)) return -1;
  if (y < minEdge || y > maxEdge) return -1;
  if (y === maxEdge) return geom.rows - 1;

  let low = firstRow;
  let high = geom.rows - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const edgeLo = edges[mid]!;
    const edgeHi = edges[mid + 1]!;
    if (y < edgeLo) {
      high = mid - 1;
    } else if (y >= edgeHi) {
      low = mid + 1;
    } else {
      return mid;
    }
  }
  return Math.max(firstRow, Math.min(geom.rows - 1, low));
}

/** Compute exact floating-point row index anchored on centers[r] for bilinear interpolation. */
export function computeExactRowCoordinate(
  geom: SpectrogramYGeometry,
  y: number,
  logarithmic: boolean,
): number {
  const firstRow = logarithmic ? geom.firstPositiveRow : 0;
  const lastRow = geom.rows - 1;
  if (firstRow > lastRow) return -1;
  if (firstRow === lastRow) return firstRow;
  const centers = geom.centers;
  if (y <= centers[firstRow]!) return firstRow;
  if (y >= centers[lastRow]!) return lastRow;

  let low = firstRow;
  let high = lastRow - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const a = centers[mid]!;
    const b = centers[mid + 1]!;
    if (y < a) {
      high = mid - 1;
    } else if (y > b) {
      low = mid + 1;
    } else {
      if (logarithmic && a > 0 && b > 0 && y > 0) {
        const logA = Math.log(a);
        const logB = Math.log(b);
        const denom = logB - logA;
        return denom > 0 ? mid + (Math.log(y) - logA) / denom : mid;
      }
      const denom = b - a;
      return denom > 0 ? mid + (y - a) / denom : mid;
    }
  }
  return Math.max(firstRow, Math.min(lastRow, low));
}

/**
 * Build a 1D RGBA32F screen-to-row lookup table of length `pixelHeight * 4`.
 * Entry layout per pixel `py` (0 = bottom of plot, pixelHeight - 1 = top of plot):
 *   [rowStart, rowEnd, exactRowFloat, validFlag (0 or 1)]
 */
export function buildYScreenLookup(
  geom: SpectrogramYGeometry,
  axisY: AxisLookupLike,
  pixelHeight: number,
): Float32Array {
  const height = Math.max(1, Math.round(pixelHeight));
  const lut = new Float32Array(height * 4);
  if (geom.rows === 0) return lut;
  const logarithmic = axisY.type === "logarithmic";
  const firstRow = logarithmic ? geom.firstPositiveRow : 0;
  if (firstRow >= geom.rows) return lut;

  const edges = logarithmic ? geom.logEdges : geom.linearEdges;
  const minValidY = logarithmic
    ? Math.max(edges[firstRow]!, geom.minPositiveY ?? 0)
    : edges[0]!;
  const maxValidY = edges[geom.rows]!;

  for (let py = 0; py < height; py++) {
    const f0 = py / height;
    const f1 = (py + 1) / height;
    const fc = (py + 0.5) / height;
    const v0 = axisY.fractionToValue(f0);
    const v1 = axisY.fractionToValue(f1);
    const vc = axisY.fractionToValue(fc);
    if (!Number.isFinite(v0) || !Number.isFinite(v1) || !Number.isFinite(vc)) {
      continue;
    }
    const yLow = Math.min(v0, v1);
    const yHigh = Math.max(v0, v1);
    if (yHigh < minValidY || yLow > maxValidY) continue;
    if (logarithmic && !(yHigh > 0)) continue;

    const clampedLow = Math.max(minValidY, yLow);
    const clampedHigh = Math.min(maxValidY, yHigh);
    if (clampedHigh < clampedLow) continue;

    let rStart = findSpectrogramRow(geom, clampedLow, logarithmic);
    let rEnd = findSpectrogramRow(geom, clampedHigh, logarithmic);
    if (rStart < 0 && rEnd < 0) continue;
    if (rStart < 0) rStart = firstRow;
    if (rEnd < 0) rEnd = geom.rows - 1;
    if (rStart > rEnd) {
      const tmp = rStart;
      rStart = rEnd;
      rEnd = tmp;
    }

    // If the pixel spans a single bin, ensure the pixel center is inside valid bounds
    // (critical for skipping the 0 Hz DC bin consistently on logarithmic axes).
    if (rStart === rEnd && (vc < minValidY || vc > maxValidY)) {
      continue;
    }

    const clampedCenter = Math.max(minValidY, Math.min(maxValidY, vc));
    const exactRow = computeExactRowCoordinate(geom, clampedCenter, logarithmic);
    const base = py * 4;
    lut[base] = rStart;
    lut[base + 1] = rEnd;
    lut[base + 2] = exactRow >= 0 ? exactRow : rStart;
    lut[base + 3] = 1;
  }
  return lut;
}

function bytesPerSample(format: SpectrogramStorageFormat): number {
  return format === "float32" ? 4 : 2;
}

function tileBaseByteSize(
  capacity: number,
  rows: number,
  format: SpectrogramStorageFormat,
): number {
  return capacity * rows * bytesPerSample(format) + capacity * 16;
}

function lodByteSize(lod: SpectrogramTileLod, format: SpectrogramStorageFormat): number {
  return lod.values.byteLength + lod.count * 16 + (format === "float32" ? 0 : 0);
}

/**
 * Lazily build (or return cached) gap-preserving, NaN-safe Max time LOD for a tile.
 * Returns undefined when LOD would not reduce column count or tile has fewer than `factor` columns.
 */
export function ensureTileLod(
  tile: SpectrogramTile,
  factor: 4 | 16,
): SpectrogramTileLod | undefined {
  if (!tile.enableTimeLod || tile.count < factor) return undefined;
  const cached = factor === 4 ? tile.lod4 : tile.lod16;
  if (cached && cached.revision === tile.revision) {
    return cached.count < tile.count ? cached : undefined;
  }

  let srcCount: number;
  let srcStarts: Float64Array;
  let srcEnds: Float64Array;
  let srcValues: Float32Array | Uint16Array;
  let stepFactor: number;

  if (factor === 16) {
    const lod4 = ensureTileLod(tile, 4);
    if (lod4 && lod4.count >= 4) {
      srcCount = lod4.count;
      srcStarts = lod4.xStarts;
      srcEnds = lod4.xEnds;
      srcValues = lod4.values;
      stepFactor = 4;
    } else {
      srcCount = tile.count;
      srcStarts = tile.xStarts;
      srcEnds = tile.xEnds;
      srcValues = tile.values;
      stepFactor = 16;
    }
  } else {
    srcCount = tile.count;
    srcStarts = tile.xStarts;
    srcEnds = tile.xEnds;
    srcValues = tile.values;
    stepFactor = 4;
  }

  // Group columns into buckets of up to `stepFactor`, splitting at true time gaps so gaps stay transparent.
  const bucketStartCols: number[] = [];
  const bucketEndCols: number[] = [];
  let bStart = 0;
  while (bStart < srcCount) {
    let bEnd = bStart + 1;
    while (bEnd < srcCount && bEnd - bStart < stepFactor) {
      const prevStart = srcStarts[bEnd - 1]!;
      const prevEnd = srcEnds[bEnd - 1]!;
      const nextStart = srcStarts[bEnd]!;
      const gapTol = 1e-4 * Math.max(1, prevEnd - prevStart);
      if (nextStart - prevEnd > gapTol) break;
      bEnd += 1;
    }
    bucketStartCols.push(bStart);
    bucketEndCols.push(bEnd);
    bStart = bEnd;
  }

  const outCount = bucketStartCols.length;
  const rows = tile.rows;
  const outStarts = new Float64Array(outCount);
  const outEnds = new Float64Array(outCount);
  const outValues =
    tile.storageFormat === "float32"
      ? new Float32Array(outCount * rows)
      : new Uint16Array(outCount * rows);
  if (tile.storageFormat === "float32") {
    (outValues as Float32Array).fill(NaN);
  } else if (tile.storageFormat === "float16") {
    (outValues as Uint16Array).fill(FLOAT16_NAN);
  } else {
    (outValues as Uint16Array).fill(UINT16_NAN);
  }

  for (let b = 0; b < outCount; b++) {
    const c0 = bucketStartCols[b]!;
    const c1 = bucketEndCols[b]!;
    outStarts[b] = srcStarts[c0]!;
    outEnds[b] = srcEnds[c1 - 1]!;
    const dstBase = b * rows;
    for (let r = 0; r < rows; r++) {
      let best = -Infinity;
      let found = false;
      for (let c = c0; c < c1; c++) {
        const val = decodeTileSample(tile, srcValues[c * rows + r]!);
        if (Number.isFinite(val) && (!found || val > best)) {
          best = val;
          found = true;
        }
      }
      if (found) {
        outValues[dstBase + r] = encodeSample(best, tile.storageFormat, tile.valueRange);
      }
    }
  }

  const lod: SpectrogramTileLod = {
    factor,
    count: outCount,
    xStarts: outStarts,
    xEnds: outEnds,
    values: outValues,
    revision: tile.revision,
  };

  if (factor === 4) {
    tile.lod4 = lod;
  } else {
    tile.lod16 = lod;
  }
  tile.lodBytes =
    (tile.lod4 ? lodByteSize(tile.lod4, tile.storageFormat) : 0) +
    (tile.lod16 ? lodByteSize(tile.lod16, tile.storageFormat) : 0);

  return outCount < tile.count ? lod : undefined;
}

export class SpectrogramTileStore {
  private rows: number;
  private readonly tileColumns: number;
  private storageFormat: SpectrogramStorageFormat;
  private valueRange?: SpectrogramValueRange;
  private readonly enableTimeLod: boolean;
  private retention?: SpectrogramRetentionPolicy;
  private readonly tiles: SpectrogramTile[] = [];
  private totalColumns = 0;
  private baseBytes = 0;
  private evictedBeforeX: number | undefined;

  constructor(
    rows: number,
    options: {
      tileColumns?: number;
      retention?: SpectrogramRetentionPolicy;
      storageFormat?: SpectrogramStorageFormat;
      valueRange?: SpectrogramValueRange;
      enableTimeLod?: boolean;
    } = {},
  ) {
    if (!Number.isSafeInteger(rows) || rows < 1) {
      throw new RangeError("Spectrogram rows must be a positive integer");
    }
    const requestedTileCols = options.tileColumns ?? DEFAULT_TILE_COLUMNS;
    if (
      !Number.isSafeInteger(requestedTileCols) ||
      requestedTileCols < 1 ||
      requestedTileCols > MAX_TILE_COLUMNS
    ) {
      throw new RangeError(
        `Spectrogram tileColumns must be a positive integer <= ${MAX_TILE_COLUMNS}`,
      );
    }
    const format = options.storageFormat ?? "float32";
    const validatedRange = validateStorageFormat(format, options.valueRange);
    this.rows = rows;
    this.tileColumns = requestedTileCols;
    this.storageFormat = format;
    this.valueRange = validatedRange;
    this.enableTimeLod = options.enableTimeLod ?? true;
    this.retention = options.retention ? { ...options.retention } : undefined;
    this.validateRetention(this.retention);
  }

  private validateRetention(policy: SpectrogramRetentionPolicy | undefined): void {
    if (!policy) return;
    if (
      policy.maxBytes !== undefined &&
      (!Number.isFinite(policy.maxBytes) || policy.maxBytes < 1)
    ) {
      throw new RangeError("Spectrogram maxBytes must be a positive finite number");
    }
    if (
      policy.maxColumns !== undefined &&
      (!Number.isFinite(policy.maxColumns) || policy.maxColumns < 1)
    ) {
      throw new RangeError("Spectrogram maxColumns must be a positive finite number");
    }
  }

  private effectiveTileColumns(): number {
    let cols = this.tileColumns;
    const perColBytes = this.rows * bytesPerSample(this.storageFormat) + 16;
    if (this.retention?.maxBytes !== undefined) {
      // Ensure at least two tiles can fit when possible so eviction is granular.
      const maxForBudget = Math.max(
        1,
        Math.floor(this.retention.maxBytes / perColBytes),
      );
      cols = Math.min(cols, Math.max(1, Math.floor(maxForBudget / 2) || maxForBudget));
    }
    if (this.retention?.maxColumns !== undefined) {
      const maxCols = Math.max(1, Math.floor(this.retention.maxColumns));
      cols = Math.min(cols, Math.max(1, Math.floor(maxCols / 2) || maxCols));
    }
    return Math.max(1, cols);
  }

  getRows(): number {
    return this.rows;
  }

  setRows(rows: number): void {
    if (!Number.isSafeInteger(rows) || rows < 1) {
      throw new RangeError("Spectrogram rows must be a positive integer");
    }
    if (rows === this.rows) return;
    this.clear();
    this.rows = rows;
  }

  getStorageFormat(): SpectrogramStorageFormat {
    return this.storageFormat;
  }

  getValueRange(): SpectrogramValueRange | undefined {
    return this.valueRange ? { ...this.valueRange } : undefined;
  }

  setStorageFormat(
    format: SpectrogramStorageFormat,
    valueRange?: SpectrogramValueRange,
  ): boolean {
    const validatedRange = validateStorageFormat(format, valueRange);
    const sameFormat =
      this.storageFormat === format &&
      this.valueRange?.min === validatedRange?.min &&
      this.valueRange?.max === validatedRange?.max;
    if (sameFormat) return false;
    this.clear();
    this.storageFormat = format;
    this.valueRange = validatedRange;
    return true;
  }

  setRetention(policy: SpectrogramRetentionPolicy | undefined): boolean {
    this.validateRetention(policy);
    this.retention = policy ? { ...policy } : undefined;
    return this.enforceRetention();
  }

  getRetention(): SpectrogramRetentionPolicy | undefined {
    return this.retention ? { ...this.retention } : undefined;
  }

  getTiles(): readonly SpectrogramTile[] {
    return this.tiles;
  }

  getLiveTileIds(): Set<number> {
    const ids = new Set<number>();
    for (const tile of this.tiles) ids.add(tile.id);
    return ids;
  }

  getRetainedColumnCount(): number {
    return this.totalColumns;
  }

  getEvictedBeforeX(): number | undefined {
    return this.evictedBeforeX;
  }

  getCpuBytes(): number {
    let lodBytes = 0;
    for (const tile of this.tiles) lodBytes += tile.lodBytes;
    return this.baseBytes + lodBytes;
  }

  getBoundsX(): Interval | undefined {
    if (!this.tiles.length) return undefined;
    return {
      start: this.tiles[0]!.minX,
      end: this.tiles[this.tiles.length - 1]!.maxX,
    };
  }

  private allocateTile(): SpectrogramTile {
    const capacity = this.effectiveTileColumns();
    const values =
      this.storageFormat === "float32"
        ? new Float32Array(capacity * this.rows)
        : new Uint16Array(capacity * this.rows);
    if (this.storageFormat === "float32") {
      (values as Float32Array).fill(NaN);
    } else if (this.storageFormat === "float16") {
      (values as Uint16Array).fill(FLOAT16_NAN);
    } else {
      (values as Uint16Array).fill(UINT16_NAN);
    }
    const tile: SpectrogramTile = {
      id: globalNextTileId++,
      capacity,
      rows: this.rows,
      storageFormat: this.storageFormat,
      valueRange: this.valueRange ? { ...this.valueRange } : undefined,
      enableTimeLod: this.enableTimeLod,
      count: 0,
      xStarts: new Float64Array(capacity),
      xEnds: new Float64Array(capacity),
      values,
      minX: Infinity,
      maxX: -Infinity,
      revision: 1,
      dirtyStartCol: 0,
      dirtyEndCol: 0,
      fullDirty: true,
      lodBytes: 0,
    };
    this.tiles.push(tile);
    this.baseBytes += tileBaseByteSize(capacity, this.rows, this.storageFormat);
    return tile;
  }

  private writeColumnValues(
    tile: SpectrogramTile,
    destOffset: number,
    srcCol: ArrayLike<number>,
    srcOffset: number,
  ): void {
    const rows = this.rows;
    if (tile.storageFormat === "float32") {
      const dest = tile.values as Float32Array;
      if (srcCol instanceof Float32Array) {
        dest.set(srcCol.subarray(srcOffset, srcOffset + rows), destOffset);
      } else {
        for (let r = 0; r < rows; r++) dest[destOffset + r] = Number(srcCol[srcOffset + r]);
      }
      return;
    }
    const dest = tile.values as Uint16Array;
    if (tile.storageFormat === "float16") {
      for (let r = 0; r < rows; r++) {
        dest[destOffset + r] = float32ToFloat16(Number(srcCol[srcOffset + r]));
      }
      return;
    }
    const range = tile.valueRange!;
    for (let r = 0; r < rows; r++) {
      dest[destOffset + r] = encodeUint16Normalized(Number(srcCol[srcOffset + r]), range);
    }
  }

  private validateBatch(batch: SpectrogramColumnBatch, initialLastXStart: number): boolean {
    const count = batch.xStarts.length;
    if (count !== batch.xEnds.length) {
      throw new RangeError("Spectrogram xStarts and xEnds must have identical lengths");
    }
    if (count === 0) return false;
    const isFlat = batch.values instanceof Float32Array;
    if (isFlat) {
      if (batch.values.length !== count * this.rows) {
        throw new RangeError(
          "Spectrogram flat Float32Array values length must equal columns * rows",
        );
      }
    } else {
      if (!Array.isArray(batch.values) || batch.values.length !== count) {
        throw new RangeError("Spectrogram column array length must match xStarts length");
      }
      for (let c = 0; c < count; c++) {
        const col = batch.values[c];
        if (!col || col.length !== this.rows) {
          throw new RangeError(
            `Spectrogram column ${c} length must match row count ${this.rows}`,
          );
        }
      }
    }

    let lastXStart = initialLastXStart;
    for (let c = 0; c < count; c++) {
      const xs = Number(batch.xStarts[c]);
      const xe = Number(batch.xEnds[c]);
      validateFiniteNumber(xs, `Spectrogram xStarts[${c}]`);
      validateFiniteNumber(xe, `Spectrogram xEnds[${c}]`);
      if (!(xe > xs)) {
        throw new RangeError(`Spectrogram column ${c} must have xEnd > xStart`);
      }
      if (xs < lastXStart) {
        throw new RangeError(
          `Spectrogram columns must be monotonic non-decreasing in xStart (${xs} < ${lastXStart})`,
        );
      }
      lastXStart = xs;
    }
    return true;
  }

  /** Atomically validate incoming batch before clearing existing data. */
  replaceColumns(batch: SpectrogramColumnBatch): boolean {
    const nonEmpty = this.validateBatch(batch, -Infinity);
    this.clear();
    if (!nonEmpty) return true;
    return this.appendColumns(batch);
  }

  appendColumns(batch: SpectrogramColumnBatch): boolean {
    const lastTile = this.tiles.length ? this.tiles[this.tiles.length - 1] : undefined;
    const initialLastXStart =
      lastTile && lastTile.count > 0
        ? lastTile.xStarts[lastTile.count - 1]!
        : -Infinity;
    if (!this.validateBatch(batch, initialLastXStart)) return false;

    const count = batch.xStarts.length;
    const isFlat = batch.values instanceof Float32Array;

    const rows = this.rows;
    const flatValues = isFlat ? (batch.values as Float32Array) : undefined;
    const nestedValues = !isFlat
      ? (batch.values as readonly ArrayLike<number>[])
      : undefined;

    for (let c = 0; c < count; c++) {
      const xs = Number(batch.xStarts[c]);
      const xe = Number(batch.xEnds[c]);
      let tail = this.tiles.length ? this.tiles[this.tiles.length - 1] : undefined;

      // Handle overlap or identical xStart with the immediately preceding column.
      if (tail && tail.count > 0) {
        const prevIdx = tail.count - 1;
        const prevStart = tail.xStarts[prevIdx]!;
        const prevEnd = tail.xEnds[prevIdx]!;
        if (xs === prevStart) {
          // Overwrite identical-timestamp column in place to avoid zero-width degeneracy.
          tail.xEnds[prevIdx] = xe;
          tail.maxX = xe;
          const destOffset = prevIdx * rows;
          if (flatValues) {
            this.writeColumnValues(tail, destOffset, flatValues, c * rows);
          } else {
            this.writeColumnValues(tail, destOffset, nestedValues![c]!, 0);
          }
          this.markTileDirty(tail, prevIdx, prevIdx + 1);
          continue;
        }
        if (prevEnd > xs) {
          tail.xEnds[prevIdx] = xs;
          tail.maxX = xs;
          this.markTileDirty(tail, prevIdx, prevIdx + 1);
        }
      }

      if (!tail || tail.count >= tail.capacity) {
        tail = this.allocateTile();
      }
      const colIndex = tail.count;
      tail.xStarts[colIndex] = xs;
      tail.xEnds[colIndex] = xe;
      if (colIndex === 0) tail.minX = xs;
      tail.maxX = xe;
      const destOffset = colIndex * rows;
      if (flatValues) {
        this.writeColumnValues(tail, destOffset, flatValues, c * rows);
      } else {
        this.writeColumnValues(tail, destOffset, nestedValues![c]!, 0);
      }
      tail.count = colIndex + 1;
      this.totalColumns += 1;
      this.markTileDirty(tail, colIndex, colIndex + 1);
    }

    this.enforceRetention();
    return true;
  }

  private markTileDirty(
    tile: SpectrogramTile,
    startCol: number,
    endCol: number,
  ): void {
    tile.revision += 1;
    tile.lod4 = undefined;
    tile.lod16 = undefined;
    tile.lodBytes = 0;
    if (tile.fullDirty) {
      tile.dirtyStartCol = 0;
      tile.dirtyEndCol = tile.count;
      return;
    }
    if (tile.dirtyEndCol <= tile.dirtyStartCol) {
      tile.dirtyStartCol = startCol;
      tile.dirtyEndCol = endCol;
    } else {
      tile.dirtyStartCol = Math.min(tile.dirtyStartCol, startCol);
      tile.dirtyEndCol = Math.max(tile.dirtyEndCol, endCol);
    }
  }

  /** Hard budget (maxBytes / maxColumns) always takes priority over preserveVisible. */
  private enforceRetention(): boolean {
    if (!this.retention || this.tiles.length <= 1) return false;
    const maxBytes = this.retention.maxBytes;
    const maxColumns =
      this.retention.maxColumns !== undefined
        ? Math.floor(this.retention.maxColumns)
        : undefined;
    let evicted = false;
    while (
      this.tiles.length > 1 &&
      ((maxBytes !== undefined && this.getCpuBytes() > maxBytes) ||
        (maxColumns !== undefined && this.totalColumns > maxColumns))
    ) {
      const oldest = this.tiles.shift()!;
      this.totalColumns -= oldest.count;
      this.baseBytes -= tileBaseByteSize(
        oldest.capacity,
        oldest.rows,
        oldest.storageFormat,
      );
      if (Number.isFinite(oldest.maxX)) {
        this.evictedBeforeX =
          this.evictedBeforeX === undefined
            ? oldest.maxX
            : Math.max(this.evictedBeforeX, oldest.maxX);
      }
      evicted = true;
    }
    return evicted;
  }

  findVisibleTiles(viewStart: number, viewEnd: number): SpectrogramTile[] {
    if (!this.tiles.length || !Number.isFinite(viewStart) || !Number.isFinite(viewEnd)) {
      return [];
    }
    const minX = Math.min(viewStart, viewEnd);
    const maxX = Math.max(viewStart, viewEnd);
    // Binary search first tile with maxX >= minX.
    let low = 0;
    let high = this.tiles.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.tiles[mid]!.maxX < minX) low = mid + 1;
      else high = mid;
    }
    const visible: SpectrogramTile[] = [];
    for (let i = low; i < this.tiles.length; i++) {
      const tile = this.tiles[i]!;
      if (tile.minX > maxX) break;
      if (tile.count > 0) visible.push(tile);
    }
    return visible;
  }

  findColumnAtX(x: number): SpectrogramColumnHit | undefined {
    if (!this.tiles.length || !Number.isFinite(x)) return undefined;
    // Half-open [xStart, xEnd) for adjacent columns; closed at the final retained right edge.
    let low = 0;
    let high = this.tiles.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const tile = this.tiles[mid]!;
      const hasRightTile = mid + 1 < this.tiles.length;
      if (x < tile.minX) {
        high = mid - 1;
      } else if (
        x > tile.maxX ||
        (x === tile.maxX && hasRightTile && this.tiles[mid + 1]!.minX === x)
      ) {
        low = mid + 1;
      } else {
        let cLow = 0;
        let cHigh = tile.count - 1;
        while (cLow <= cHigh) {
          const cMid = (cLow + cHigh) >>> 1;
          const xs = tile.xStarts[cMid]!;
          const xe = tile.xEnds[cMid]!;
          const hasAdjacentNext =
            cMid + 1 < tile.count && tile.xStarts[cMid + 1]! === xe;
          if (x < xs) {
            cHigh = cMid - 1;
          } else if (x > xe || (x === xe && hasAdjacentNext)) {
            cLow = cMid + 1;
          } else {
            let prefix = 0;
            for (let t = 0; t < mid; t++) prefix += this.tiles[t]!.count;
            return {
              tile,
              localCol: cMid,
              retainedCol: prefix + cMid,
              xStart: xs,
              xEnd: xe,
            };
          }
        }
        return undefined;
      }
    }
    return undefined;
  }

  getColumnAt(retainedIndex: number): SpectrogramColumnView | undefined {
    if (
      !Number.isSafeInteger(retainedIndex) ||
      retainedIndex < 0 ||
      retainedIndex >= this.totalColumns
    ) {
      return undefined;
    }
    let offset = retainedIndex;
    for (const tile of this.tiles) {
      if (offset < tile.count) {
        const start = offset * tile.rows;
        let values: Float32Array;
        if (tile.storageFormat === "float32") {
          values = (tile.values as Float32Array).subarray(start, start + tile.rows);
        } else {
          values = new Float32Array(tile.rows);
          for (let r = 0; r < tile.rows; r++) {
            values[r] = decodeTileSample(tile, tile.values[start + r]!);
          }
        }
        return {
          xStart: tile.xStarts[offset]!,
          xEnd: tile.xEnds[offset]!,
          values,
        };
      }
      offset -= tile.count;
    }
    return undefined;
  }

  clear(): void {
    this.tiles.length = 0;
    this.totalColumns = 0;
    this.baseBytes = 0;
    this.evictedBeforeX = undefined;
  }

  dispose(): void {
    this.clear();
  }
}
