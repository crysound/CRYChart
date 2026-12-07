import { Axis, mutate } from "./axis.js";
import { invalidateChartData } from "./core/data-invalidation.js";
import type { Interval, RenderHost } from "./contracts.js";
import {
  validateSolveMode,
  xyCursorHit,
  type CoordinateClient,
  type SeriesCursorFormatter,
  type SolveNearestMode,
  type SolveResultHeatmap,
} from "./cursor-api.js";
import { DEFAULT_SPECTROGRAM_GPU_BUDGET_BYTES } from "./render-spectrogram.js";
import { allocateSeriesId } from "./series-id.js";
import {
  SpectrogramTileStore,
  buildSpectrogramYGeometry,
  buildYScreenLookup,
  findSpectrogramRow,
  readTileValue,
  validateStorageFormat,
  type SpectrogramColumnBatch,
  type SpectrogramColumnView,
  type SpectrogramMemoryStats,
  type SpectrogramRetentionPolicy,
  type SpectrogramStorageFormat,
  type SpectrogramTile,
  type SpectrogramValueRange,
  type SpectrogramYAxisSpec,
  type SpectrogramYGeometry,
} from "./spectrogram-store.js";

export type SpectrogramDownsamplingMode = "max" | "nearest";
export type SpectrogramValueTransform = "none" | "20log10";
export type SpectrogramXAnchor = "start" | "center";
export type SpectrogramResolutionLayer = "detail" | "overview";

export interface SpectrogramSeriesOptions {
  axisX?: Axis;
  axisY?: Axis;
  yAxis?: SpectrogramYAxisSpec;
  tileColumns?: number;
  retention?: SpectrogramRetentionPolicy;
  storageFormat?: SpectrogramStorageFormat;
  valueRange?: SpectrogramValueRange;
  enableTimeLod?: boolean;
  gpuMaxBytes?: number;
  intensityInterpolation?: "disabled" | "bilinear";
  downsampling?: SpectrogramDownsamplingMode;
  valueTransform?: SpectrogramValueTransform;
  xAnchor?: SpectrogramXAnchor;
  legend?: Record<string, unknown> | null;
}

export interface SolveResultSpectrogram extends SolveResultHeatmap {
  readonly xStart: number;
  readonly xEnd: number;
  readonly yStart: number;
  readonly yEnd: number;
  readonly resolution: SpectrogramResolutionLayer;
}

interface YLutCache {
  key: string;
  height: number;
  revision: number;
  lut: Float32Array;
}

/** @internal Used by chart.ts; must not be re-exported from src/index.ts. */
export interface SpectrogramSeriesInternals {
  attachGpuHooks(
    statsProvider: () => { gpuBytes: number; gpuTiles: number },
    releaseHandler: () => void,
  ): void;
  getVisibleTiles(viewStart: number, viewEnd: number): SpectrogramTile[];
  getVisibleLayerTiles(viewStart: number, viewEnd: number): {
    overview: SpectrogramTile[];
    detail: SpectrogramTile[];
  };
  getLiveTileIds(): Set<number>;
  getYLut(
    pixelHeight: number,
  ): { lut: Float32Array; height: number; revision: number } | undefined;
  applyValueTransform(raw: number): number;
  handleContextRestored(): void;
}

const internalsMap = new WeakMap<SpectrogramSeries, SpectrogramSeriesInternals>();

/** @internal Resolve internal hooks for a SpectrogramSeries; never re-exported publicly. */
export function spectrogramInternals(
  series: SpectrogramSeries,
): SpectrogramSeriesInternals {
  const internals = internalsMap.get(series);
  if (!internals) throw new TypeError("Expected a valid SpectrogramSeries");
  return internals;
}

export class SpectrogramSeries {
  readonly id = allocateSeriesId();
  readonly kind = "spectrogram";
  readonly axisX: Axis;
  readonly axisY: Axis;
  name = "";
  visible = true;
  disposed = false;
  cursorEnabled = true;
  revision = 0;
  paletteRevision = 0;
  palette: any;
  intensityRange = { start: 0, end: 1 };

  private seriesCursorFormatting?: SeriesCursorFormatter;
  private intensityInterpolation: "disabled" | "bilinear" = "disabled";
  private downsampling: SpectrogramDownsamplingMode = "max";
  private valueTransform: SpectrogramValueTransform = "none";
  private xAnchor: SpectrogramXAnchor = "start";
  private storageFormat: SpectrogramStorageFormat = "float32";
  private valueRange?: SpectrogramValueRange;
  private readonly enableTimeLod: boolean;
  private gpuMaxBytes: number = DEFAULT_SPECTROGRAM_GPU_BUDGET_BYTES;
  private yGeometry?: SpectrogramYGeometry;
  private yGeometryRevision = 0;
  private store?: SpectrogramTileStore;
  private overviewStore?: SpectrogramTileStore;
  private readonly tileColumns?: number;
  private retention?: SpectrogramRetentionPolicy;
  private yLutCache?: YLutCache;
  private yLutRevisionCounter = 0;
  private gpuStatsProvider?: () => { gpuBytes: number; gpuTiles: number };
  private gpuReleaseHandler?: () => void;
  private readonly detailNeededListeners = new Set<() => void>();

  constructor(
    readonly chart: RenderHost,
    options: SpectrogramSeriesOptions = {},
  ) {
    this.axisX = options.axisX ?? chart.getDefaultAxisX();
    this.axisY = options.axisY ?? chart.getDefaultAxisY();
    this.tileColumns = options.tileColumns;
    this.retention = options.retention ? { ...options.retention } : undefined;
    this.enableTimeLod = options.enableTimeLod ?? true;
    if (options.storageFormat !== undefined) {
      const validated = validateStorageFormat(
        options.storageFormat,
        options.valueRange,
      );
      this.storageFormat = options.storageFormat;
      this.valueRange = validated;
    }
    if (options.gpuMaxBytes !== undefined) {
      this.setGpuBudgetBytes(options.gpuMaxBytes);
    }
    if (options.intensityInterpolation !== undefined) {
      this.setIntensityInterpolation(options.intensityInterpolation);
    }
    if (options.downsampling !== undefined) {
      this.setDownsampling(options.downsampling);
    }
    if (options.valueTransform !== undefined) {
      this.setValueTransform(options.valueTransform);
    }
    if (options.xAnchor !== undefined) {
      this.setXAnchor(options.xAnchor);
    }
    if (options.yAxis) {
      this.setYAxis(options.yAxis);
    }
    internalsMap.set(this, {
      attachGpuHooks: (statsProvider, releaseHandler) => {
        this.gpuStatsProvider = statsProvider;
        this.gpuReleaseHandler = releaseHandler;
      },
      getVisibleTiles: (viewStart, viewEnd) => {
        const overview = this.overviewStore
          ? this.overviewStore.findVisibleTiles(viewStart, viewEnd)
          : [];
        const detail = this.store
          ? this.store.findVisibleTiles(viewStart, viewEnd)
          : [];
        if (!overview.length) return detail;
        if (!detail.length) return overview;
        return [...overview, ...detail];
      },
      getVisibleLayerTiles: (viewStart, viewEnd) => ({
        overview: this.overviewStore
          ? this.overviewStore.findVisibleTiles(viewStart, viewEnd)
          : [],
        detail: this.store
          ? this.store.findVisibleTiles(viewStart, viewEnd)
          : [],
      }),
      getLiveTileIds: () => {
        const ids = new Set<number>();
        if (this.overviewStore) {
          for (const id of this.overviewStore.getLiveTileIds()) ids.add(id);
        }
        if (this.store) {
          for (const id of this.store.getLiveTileIds()) ids.add(id);
        }
        return ids;
      },
      getYLut: (pixelHeight) => this.resolveYLut(pixelHeight),
      applyValueTransform: (raw) => this.transformValue(raw),
      handleContextRestored: () => this.notifyContextRestored(),
    });
  }

  private assertNotDisposed(): void {
    if (this.disposed) throw new Error("SpectrogramSeries has been disposed");
  }

  private changed(dataOnly = false): this {
    this.revision += 1;
    if (dataOnly) invalidateChartData(this.chart);
    else this.chart.invalidate();
    return this;
  }

  private createStore(rows: number, withRetention: boolean): SpectrogramTileStore {
    return new SpectrogramTileStore(rows, {
      tileColumns: this.tileColumns,
      retention: withRetention ? this.retention : undefined,
      storageFormat: this.storageFormat,
      valueRange: this.valueRange,
      enableTimeLod: this.enableTimeLod,
    });
  }

  private notifyContextRestored(): void {
    if (this.disposed) return;
    if (this.hasOverview() && !this.hasDetailWindow()) {
      for (const listener of [...this.detailNeededListeners]) {
        try {
          listener();
        } catch {
          // Keep remaining listeners isolated during context recovery.
        }
      }
    }
    this.chart.invalidate();
  }

  get rows(): number {
    return this.yGeometry?.rows ?? 0;
  }

  setYAxis(spec: SpectrogramYAxisSpec): this {
    this.assertNotDisposed();
    const geometry = buildSpectrogramYGeometry(spec);
    this.yGeometry = geometry;
    this.yGeometryRevision += 1;
    this.yLutCache = undefined;
    if (!this.store) {
      this.store = this.createStore(geometry.rows, true);
    } else if (this.store.getRows() !== geometry.rows) {
      this.store.setRows(geometry.rows);
      this.gpuReleaseHandler?.();
    }
    if (this.overviewStore && this.overviewStore.getRows() !== geometry.rows) {
      this.overviewStore.setRows(geometry.rows);
      this.gpuReleaseHandler?.();
    }
    return this.changed();
  }

  getYAxis(): SpectrogramYGeometry | undefined {
    return this.yGeometry;
  }

  /**
   * Configure sample storage format. Changing format clears any currently retained columns
   * and releases GPU tile textures; call before streaming frames or re-populate afterward.
   */
  setStorageFormat(
    format: SpectrogramStorageFormat,
    valueRange?: SpectrogramValueRange,
  ): this {
    this.assertNotDisposed();
    const validated = validateStorageFormat(format, valueRange);
    const same =
      this.storageFormat === format &&
      this.valueRange?.min === validated?.min &&
      this.valueRange?.max === validated?.max;
    if (same) return this;
    this.storageFormat = format;
    this.valueRange = validated;
    this.store?.setStorageFormat(format, validated);
    this.overviewStore?.setStorageFormat(format, validated);
    this.gpuReleaseHandler?.();
    return this.changed();
  }

  getStorageFormat(): SpectrogramStorageFormat {
    return this.storageFormat;
  }

  setGpuBudgetBytes(maxBytes: number | undefined): this {
    this.assertNotDisposed();
    if (maxBytes === undefined) {
      this.gpuMaxBytes = DEFAULT_SPECTROGRAM_GPU_BUDGET_BYTES;
      return this.changed();
    }
    if (!Number.isFinite(maxBytes) || maxBytes < 1) {
      throw new RangeError("Spectrogram gpuMaxBytes must be a positive finite number");
    }
    this.gpuMaxBytes = maxBytes;
    return this.changed();
  }

  getGpuBudgetBytes(): number {
    return this.gpuMaxBytes;
  }

  appendColumns(batch: SpectrogramColumnBatch): this {
    this.assertNotDisposed();
    if (!this.store || !this.yGeometry) {
      throw new Error(
        "Spectrogram Y axis must be configured via setYAxis before appending columns",
      );
    }
    if (this.store.appendColumns(batch)) {
      return this.changed(true);
    }
    return this;
  }

  /** Atomically replace the full-duration coarse overview layer (Stage 3 LOD). */
  setOverview(batch: SpectrogramColumnBatch): this {
    this.assertNotDisposed();
    if (!this.yGeometry) {
      throw new Error(
        "Spectrogram Y axis must be configured via setYAxis before setting overview",
      );
    }
    if (!this.overviewStore) {
      this.overviewStore = this.createStore(this.yGeometry.rows, false);
    }
    this.overviewStore.replaceColumns(batch);
    return this.changed(true);
  }

  clearOverview(): this {
    this.assertNotDisposed();
    if (!this.overviewStore || this.overviewStore.getRetainedColumnCount() === 0) {
      return this;
    }
    this.overviewStore.clear();
    return this.changed(true);
  }

  hasOverview(): boolean {
    return (this.overviewStore?.getRetainedColumnCount() ?? 0) > 0;
  }

  getOverviewColumnCount(): number {
    return this.overviewStore?.getRetainedColumnCount() ?? 0;
  }

  /** Atomically replace the high-resolution viewport detail window while preserving the overview layer. */
  setDetailWindow(batch: SpectrogramColumnBatch): this {
    this.assertNotDisposed();
    if (!this.store || !this.yGeometry) {
      throw new Error(
        "Spectrogram Y axis must be configured via setYAxis before setting detail window",
      );
    }
    this.store.replaceColumns(batch);
    return this.changed();
  }

  /** Clear only the detail layer so overview remains visible with zero white flash. */
  clearDetailWindow(): this {
    this.assertNotDisposed();
    if (!this.store || this.store.getRetainedColumnCount() === 0) {
      return this;
    }
    this.store.clear();
    return this.changed();
  }

  hasDetailWindow(): boolean {
    return (this.store?.getRetainedColumnCount() ?? 0) > 0;
  }

  /** Register a listener fired after WebGL context restoration when overview exists without detail. */
  onDetailNeeded(listener: () => void): () => void {
    this.assertNotDisposed();
    if (typeof listener !== "function") {
      throw new TypeError("Spectrogram detailNeeded listener must be a function");
    }
    this.detailNeededListeners.add(listener);
    return () => {
      this.detailNeededListeners.delete(listener);
    };
  }

  setRetention(policy: SpectrogramRetentionPolicy | undefined): this {
    this.assertNotDisposed();
    this.retention = policy ? { ...policy } : undefined;
    if (this.store?.setRetention(this.retention)) {
      return this.changed();
    }
    return this;
  }

  getRetention(): SpectrogramRetentionPolicy | undefined {
    return this.retention ? { ...this.retention } : undefined;
  }

  setFillStyle(value: any): this {
    this.assertNotDisposed();
    this.palette = mutate(this.palette, value);
    this.paletteRevision += 1;
    return this.changed();
  }

  getFillStyle(): any {
    return this.palette;
  }

  setIntensityRange(value: { start: number; end: number }): this {
    this.assertNotDisposed();
    this.intensityRange = { ...value };
    this.paletteRevision += 1;
    return this.changed();
  }

  getIntensityRange(): { start: number; end: number } {
    return { ...this.intensityRange };
  }

  setIntensityInterpolation(value: "disabled" | "bilinear" | undefined): this {
    this.assertNotDisposed();
    if (value !== undefined && value !== "disabled" && value !== "bilinear") {
      throw new TypeError("Spectrogram interpolation must be disabled or bilinear");
    }
    this.intensityInterpolation = value ?? "disabled";
    return this.changed();
  }

  getIntensityInterpolation(): "disabled" | "bilinear" {
    return this.intensityInterpolation;
  }

  setDownsampling(value: SpectrogramDownsamplingMode | undefined): this {
    this.assertNotDisposed();
    if (value !== undefined && value !== "max" && value !== "nearest") {
      throw new TypeError("Spectrogram downsampling must be max or nearest");
    }
    this.downsampling = value ?? "max";
    return this.changed();
  }

  getDownsampling(): SpectrogramDownsamplingMode {
    return this.downsampling;
  }

  setValueTransform(value: SpectrogramValueTransform | undefined): this {
    this.assertNotDisposed();
    if (value !== undefined && value !== "none" && value !== "20log10") {
      throw new TypeError("Spectrogram valueTransform must be none or 20log10");
    }
    this.valueTransform = value ?? "none";
    return this.changed();
  }

  getValueTransform(): SpectrogramValueTransform {
    return this.valueTransform;
  }

  setXAnchor(value: SpectrogramXAnchor | undefined): this {
    this.assertNotDisposed();
    if (value !== undefined && value !== "start" && value !== "center") {
      throw new TypeError("Spectrogram xAnchor must be start or center");
    }
    this.xAnchor = value ?? "start";
    return this.changed();
  }

  getXAnchor(): SpectrogramXAnchor {
    return this.xAnchor;
  }

  setName(value: string): this {
    this.assertNotDisposed();
    this.name = value;
    return this;
  }

  getName(): string {
    return this.name;
  }

  setVisible(value: boolean): this {
    this.assertNotDisposed();
    this.visible = value;
    if (!value) this.gpuReleaseHandler?.();
    return this.changed();
  }

  getVisible(): boolean {
    return this.visible;
  }

  setCursorEnabled(value: boolean): this {
    this.cursorEnabled = value;
    this.chart.invalidate();
    return this;
  }

  getCursorEnabled(): boolean {
    return this.cursorEnabled;
  }

  setCursorFormattingOverride(
    formatter: SeriesCursorFormatter | undefined,
  ): this {
    if (formatter !== undefined && typeof formatter !== "function") {
      throw new TypeError("Cursor formatter must be a function");
    }
    this.seriesCursorFormatting = formatter;
    this.chart.invalidate();
    return this;
  }

  getCursorFormattingOverride(): SeriesCursorFormatter | undefined {
    return this.seriesCursorFormatting;
  }

  formatCursorRows(hit: any, before: any[][]): any[][] | undefined {
    return this.seriesCursorFormatting
      ? this.seriesCursorFormatting(hit, before)
      : before;
  }

  setEffect(value: any): this {
    if (value !== false) {
      throw new Error("Spectrogram effects are not implemented");
    }
    return this;
  }

  getRetainedColumnCount(): number {
    return this.store?.getRetainedColumnCount() ?? 0;
  }

  getSampleCount(): number {
    const detailCount = this.store?.getRetainedColumnCount() ?? 0;
    return detailCount > 0 ? detailCount : this.getOverviewColumnCount();
  }

  getColumnAt(retainedIndex: number): SpectrogramColumnView | undefined {
    return this.store?.getColumnAt(retainedIndex);
  }

  getMemoryStats(): SpectrogramMemoryStats {
    const gpu = this.gpuStatsProvider?.() ?? { gpuBytes: 0, gpuTiles: 0 };
    return {
      cpuBytes:
        (this.store?.getCpuBytes() ?? 0) +
        (this.overviewStore?.getCpuBytes() ?? 0),
      tileCount:
        (this.store?.getTiles().length ?? 0) +
        (this.overviewStore?.getTiles().length ?? 0),
      columnCount:
        (this.store?.getRetainedColumnCount() ?? 0) +
        (this.overviewStore?.getRetainedColumnCount() ?? 0),
      evictedBeforeX: this.store?.getEvictedBeforeX(),
      gpuBytes: gpu.gpuBytes,
      gpuTiles: gpu.gpuTiles,
    };
  }

  releaseGpuResources(): this {
    this.gpuReleaseHandler?.();
    return this;
  }

  private resolveYLut(
    pixelHeight: number,
  ): { lut: Float32Array; height: number; revision: number } | undefined {
    if (!this.yGeometry) return undefined;
    const height = Math.max(1, Math.round(pixelHeight));
    const yi = this.axisY.getRenderInterval();
    const key = [
      this.yGeometryRevision,
      height,
      yi.start,
      yi.end,
      this.axisY.inverted ? 1 : 0,
      this.axisY.type,
    ].join(":");
    if (this.yLutCache && this.yLutCache.key === key) {
      return {
        lut: this.yLutCache.lut,
        height: this.yLutCache.height,
        revision: this.yLutCache.revision,
      };
    }
    const lut = buildYScreenLookup(this.yGeometry, this.axisY, height);
    const revision = ++this.yLutRevisionCounter;
    this.yLutCache = { key, height, revision, lut };
    return { lut, height, revision };
  }

  private transformValue(raw: number): number {
    if (!Number.isFinite(raw)) return NaN;
    if (this.valueTransform === "20log10") {
      return raw > 0 ? 20 * Math.log10(raw) : NaN;
    }
    return raw;
  }

  private sampleAtWorld(
    x: number,
    y: number,
  ):
    | {
        column: number;
        row: number;
        xStart: number;
        xEnd: number;
        yStart: number;
        yEnd: number;
        yCenter: number;
        intensity: number;
        resolution: SpectrogramResolutionLayer;
      }
    | undefined {
    if (!this.yGeometry) return undefined;
    const detailHit = this.store?.findColumnAtX(x);
    const colHit = detailHit ?? this.overviewStore?.findColumnAtX(x);
    if (!colHit) return undefined;
    const resolution: SpectrogramResolutionLayer = detailHit ? "detail" : "overview";
    const logarithmic = this.axisY.type === "logarithmic";
    const row = findSpectrogramRow(this.yGeometry, y, logarithmic);
    if (row < 0) return undefined;
    const raw = readTileValue(colHit.tile, colHit.localCol, row);
    const intensity = this.transformValue(raw);
    const edges = logarithmic
      ? this.yGeometry.logEdges
      : this.yGeometry.linearEdges;
    return {
      column: colHit.retainedCol,
      row,
      xStart: colHit.xStart,
      xEnd: colHit.xEnd,
      yStart: edges[row]!,
      yEnd: edges[row + 1]!,
      yCenter: this.yGeometry.centers[row]!,
      intensity,
      resolution,
    };
  }

  solveNearest(
    from: CoordinateClient,
    mode: SolveNearestMode = "show-nearest",
  ): SolveResultSpectrogram | undefined {
    validateSolveMode(mode);
    if (
      this.disposed ||
      !this.yGeometry ||
      (!this.hasDetailWindow() && !this.hasOverview())
    ) {
      return undefined;
    }
    const host = this.chart as any;
    if (typeof host.translatePoint !== "function") return undefined;
    const point = host.translatePoint(from, host.coordsClient, {
      x: this.axisX,
      y: this.axisY,
    });
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return undefined;
    const hit = this.sampleAtWorld(point.x, point.y);
    if (!hit) return undefined;
    const anchorX =
      this.xAnchor === "center" ? 0.5 * (hit.xStart + hit.xEnd) : hit.xStart;
    return xyCursorHit(
      this,
      { x: anchorX, y: hit.yCenter },
      from,
      {
        column: hit.column,
        row: hit.row,
        xStart: hit.xStart,
        xEnd: hit.xEnd,
        yStart: hit.yStart,
        yEnd: hit.yEnd,
        intensity: hit.intensity,
        resolution: hit.resolution,
        lut: this.palette?.lut,
      },
    ) as SolveResultSpectrogram;
  }

  bounds(dim: "x" | "y" | "z"): Interval | undefined {
    if (dim === "z") return undefined;
    if (dim === "x") {
      const detail = this.store?.getBoundsX();
      const overview = this.overviewStore?.getBoundsX();
      if (detail && overview) {
        return {
          start: Math.min(detail.start, overview.start),
          end: Math.max(detail.end, overview.end),
        };
      }
      return detail ?? overview;
    }
    if (!this.yGeometry) return undefined;
    if (this.axisY.type === "logarithmic") {
      if (
        this.yGeometry.minPositiveY === undefined ||
        this.yGeometry.maxPositiveY === undefined
      ) {
        return undefined;
      }
      return {
        start: this.yGeometry.minPositiveY,
        end: this.yGeometry.maxPositiveY,
      };
    }
    return { start: this.yGeometry.minY, end: this.yGeometry.maxY };
  }

  getXMin(): number {
    return this.bounds("x")?.start ?? NaN;
  }

  getXMax(): number {
    return this.bounds("x")?.end ?? NaN;
  }

  getYMin(): number {
    return this.bounds("y")?.start ?? NaN;
  }

  getYMax(): number {
    return this.bounds("y")?.end ?? NaN;
  }

  clear(): this {
    this.assertNotDisposed();
    this.store?.clear();
    this.overviewStore?.clear();
    this.gpuReleaseHandler?.();
    return this.changed();
  }

  dispose(): this {
    if (this.disposed) return this;
    this.disposed = true;
    this.seriesCursorFormatting = undefined;
    this.yLutCache = undefined;
    this.detailNeededListeners.clear();
    this.store?.dispose();
    this.store = undefined;
    this.overviewStore?.dispose();
    this.overviewStore = undefined;
    this.gpuReleaseHandler?.();
    this.gpuStatsProvider = undefined;
    this.gpuReleaseHandler = undefined;
    this.chart.removeSeries(this);
    return this;
  }

  isDisposed(): boolean {
    return this.disposed;
  }
}
