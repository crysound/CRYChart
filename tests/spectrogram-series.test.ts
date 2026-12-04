import test from "node:test";
import assert from "node:assert/strict";
import { Chart3D, ChartXY, Polar } from "../src/chart.js";
import { UnsupportedFeatureError } from "../src/contracts.js";
import { sharedChartDocument } from "./helpers/fake-shared-webgl.js";
import { LUT, PalettedFill, ColorRGBA } from "../src/core/styles.js";
import {
  SpectrogramTileStore,
  buildSpectrogramYGeometry,
  buildYScreenLookup,
  computeExactRowCoordinate,
  decodeUint16Normalized,
  encodeUint16Normalized,
  ensureTileLod,
  findSpectrogramRow,
  float16ToFloat32,
  float32ToFloat16,
  readTileValue,
} from "../src/spectrogram-store.js";
import { SpectrogramSeries, spectrogramInternals } from "../src/spectrogram-series.js";

test("uniform clamped-center Y geometry aligns centers exactly and clamps endpoints", () => {
  const geom = buildSpectrogramYGeometry({
    kind: "uniform",
    start: 0,
    step: 10,
    count: 5,
    boundary: "clamped-center",
  });
  assert.deepEqual([...geom.centers], [0, 10, 20, 30, 40]);
  assert.deepEqual([...geom.linearEdges], [0, 5, 15, 25, 35, 40]);
  assert.equal(geom.minY, 0);
  assert.equal(geom.maxY, 40);
  assert.equal(geom.firstPositiveRow, 1);
  assert.equal(geom.minPositiveY, 5);
  assert.equal(geom.maxPositiveY, 40);

  // Non-zero start preserves exact start instead of anchoring at 0.
  const shifted = buildSpectrogramYGeometry({
    kind: "uniform",
    start: 100,
    step: 50,
    count: 4,
  });
  assert.deepEqual([...shifted.centers], [100, 150, 200, 250]);
  assert.equal(shifted.minY, 100);
  assert.equal(shifted.maxY, 250);
  assert.equal(findSpectrogramRow(shifted, 100, false), 0);
  assert.equal(findSpectrogramRow(shifted, 150, false), 1);
  assert.equal(findSpectrogramRow(shifted, 99.9, false), -1);

  // Extrapolated center and edge boundaries.
  const extrapolated = buildSpectrogramYGeometry({
    kind: "uniform",
    start: 0,
    step: 10,
    count: 3,
    boundary: "extrapolated-center",
    clampMin: 0,
  });
  assert.deepEqual([...extrapolated.linearEdges], [0, 5, 15, 25]);

  const edge = buildSpectrogramYGeometry({
    kind: "uniform",
    start: 20,
    step: 10,
    count: 2,
    boundary: "edge",
  });
  assert.deepEqual([...edge.linearEdges], [20, 30, 40]);
  assert.deepEqual([...edge.centers], [25, 35]);
});

test("explicit non-uniform Y geometry uses arithmetic midpoints in linear and geometric midpoints in log", () => {
  const geom = buildSpectrogramYGeometry({
    kind: "explicit",
    centers: [10, 30, 100],
  });
  assert.deepEqual([...geom.linearEdges], [10, 20, 65, 100]);
  assert.ok(Math.abs(geom.logEdges[1]! - Math.sqrt(300)) < 1e-9);
  assert.ok(Math.abs(geom.logEdges[2]! - Math.sqrt(3000)) < 1e-9);
  assert.equal(findSpectrogramRow(geom, 19, false), 0);
  assert.equal(findSpectrogramRow(geom, 21, false), 1);
  assert.equal(findSpectrogramRow(geom, 64, false), 1);
  assert.equal(findSpectrogramRow(geom, 66, false), 2);
  // In log space, sqrt(300) ~= 17.32 is the boundary between 10 and 30.
  assert.equal(findSpectrogramRow(geom, 18, true), 1);
  assert.equal(findSpectrogramRow(geom, 17, true), 0);

  // Exact node coordinates have zero offset at centers.
  assert.equal(computeExactRowCoordinate(geom, 10, false), 0);
  assert.equal(computeExactRowCoordinate(geom, 30, false), 1);
  assert.equal(computeExactRowCoordinate(geom, 100, false), 2);
  assert.equal(computeExactRowCoordinate(geom, 30, true), 1);

  // Explicit band edges (e.g. 1/3 octave).
  const explicitEdges = buildSpectrogramYGeometry({
    kind: "explicit",
    centers: [20, 25],
    edges: [17.8, 22.4, 28.2],
  });
  assert.equal(explicitEdges.hasExplicitEdges, true);
  assert.equal(explicitEdges.minY, 17.8);
  assert.equal(explicitEdges.maxY, 28.2);
});

test("logarithmic Y screen lookup skips DC 0 Hz bin and matches findSpectrogramRow", () => {
  const geom = buildSpectrogramYGeometry({
    kind: "uniform",
    start: 0,
    step: 10,
    count: 5,
    boundary: "clamped-center",
  });
  // Logarithmic axis spanning 1 Hz to 100 Hz.
  const logAxis = {
    type: "logarithmic",
    inverted: false,
    fractionToValue: (f: number) => 10 ** (f * 2),
  };
  const lut = buildYScreenLookup(geom, logAxis, 100);
  // Pixels below 5 Hz (log10(5)/2 ~= 0.349 -> py < 34) must be marked invalid (DC skipped).
  assert.equal(lut[10 * 4 + 3], 0);
  assert.equal(findSpectrogramRow(geom, 2, true), -1);
  // Pixel at 10 Hz (fraction = 0.5 -> py = 50) maps cleanly to row 1 with exactRow ~= 1.
  assert.equal(lut[50 * 4 + 3], 1);
  assert.equal(lut[50 * 4], 1);
  assert.ok(Math.abs(lut[50 * 4 + 2]! - 1) < 0.05);
  assert.equal(findSpectrogramRow(geom, 10, true), 1);
  // Pixels above 40 Hz (fraction > log10(40)/2 ~= 0.801 -> py = 90) are out of range.
  assert.equal(lut[90 * 4 + 3], 0);
});

test("SpectrogramTileStore enforces hard budget over preserveVisible, preserves gaps and scales past MAX_TEXTURE_SIZE", () => {
  const store = new SpectrogramTileStore(4, {
    tileColumns: 4,
    retention: { maxColumns: 8, preserveVisible: true },
  });
  // Append 20 columns with a gap between column 1 and column 2.
  const xs: number[] = [];
  const xe: number[] = [];
  const vals = new Float32Array(20 * 4);
  for (let i = 0; i < 20; i++) {
    const start = i >= 2 ? i * 10 + 50 : i * 10;
    xs.push(start);
    xe.push(start + 10);
    vals.set([i, i + 0.1, i + 0.2, i + 0.3], i * 4);
  }
  store.appendColumns({ xStarts: xs, xEnds: xe, values: vals });
  // Hard limit maxColumns=8 always wins even when preserveVisible=true.
  assert.ok(store.getRetainedColumnCount() <= 8);
  assert.ok(store.getEvictedBeforeX() !== undefined);
  assert.equal(store.findColumnAtX(5), undefined);

  // Gap preservation and overlap clamping on a fresh store.
  const gapStore = new SpectrogramTileStore(2, { tileColumns: 4 });
  gapStore.appendColumns({
    xStarts: [0, 10, 50],
    xEnds: [15, 20, 60], // column 0 overlaps column 1 -> clamped to [0, 10]; gap in (20, 50)
    values: new Float32Array([1, 2, 3, 4, 5, 6]),
  });
  assert.equal(gapStore.getColumnAt(0)!.xEnd, 10);
  assert.equal(gapStore.findColumnAtX(10)!.retainedCol, 1);
  assert.equal(gapStore.findColumnAtX(35), undefined);
  assert.equal(gapStore.findColumnAtX(55)!.retainedCol, 2);

  // 20,000 columns (exceeding typical 16384 MAX_TEXTURE_SIZE) split cleanly across tiles.
  const bigStore = new SpectrogramTileStore(2, { tileColumns: 256 });
  const bigXStarts = new Float64Array(20000);
  const bigXEnds = new Float64Array(20000);
  const bigVals = new Float32Array(40000);
  for (let i = 0; i < 20000; i++) {
    bigXStarts[i] = i * 0.5;
    bigXEnds[i] = (i + 1) * 0.5;
    bigVals[i * 2] = i;
    bigVals[i * 2 + 1] = i + 0.5;
  }
  bigStore.appendColumns({ xStarts: bigXStarts, xEnds: bigXEnds, values: bigVals });
  assert.equal(bigStore.getRetainedColumnCount(), 20000);
  assert.equal(bigStore.getTiles().length, Math.ceil(20000 / 256));
  assert.equal(bigStore.findVisibleTiles(5000, 5010).length, 1);
});

test("SpectrogramSeries public API, cursor solving, log axis bounds, 20log10 and memory stats", () => {
  const chart = new ChartXY({ defaultAxisY: { type: "logarithmic" } });
  try {
    const lut = new LUT({
      steps: [
        { value: 0, color: ColorRGBA(0, 0, 255) },
        { value: 100, color: ColorRGBA(255, 0, 0) },
      ],
      interpolate: true,
    });
    const series = chart
      .addSpectrogramSeries({
        yAxis: { kind: "explicit", centers: [0, 10, 100, 1000] },
        tileColumns: 8,
        retention: { maxBytes: 65536, preserveVisible: true },
        intensityInterpolation: "bilinear",
        downsampling: "max",
        valueTransform: "none",
        xAnchor: "start",
      })
      .setFillStyle(new PalettedFill({ lut }))
      .setIntensityRange({ start: 0, end: 100 })
      .setName("SpecA")
      .setVisible(true)
      .setCursorEnabled(true)
      .setEffect(false);

    assert.ok(series instanceof SpectrogramSeries);
    assert.ok(series.id > 0);
    assert.equal(series.kind, "spectrogram");
    assert.equal(series.axisX, chart.axisX);
    assert.equal(series.axisY, chart.axisY);
    assert.equal(series.chart, chart);
    assert.equal(series.name, "SpecA");
    assert.equal(series.visible, true);
    assert.equal(series.disposed, false);
    assert.equal(series.cursorEnabled, true);
    assert.ok(series.revision > 0);
    assert.ok(series.paletteRevision > 0);
    assert.equal(series.palette instanceof PalettedFill, true);
    assert.deepEqual(series.intensityRange, { start: 0, end: 100 });
    assert.equal(series.rows, 4);
    assert.equal(series.getName(), "SpecA");
    assert.equal(series.getVisible(), true);
    assert.equal(series.getCursorEnabled(), true);
    assert.equal(series.setIntensityInterpolation("disabled").setIntensityInterpolation("bilinear").getIntensityInterpolation(), "bilinear");
    assert.equal(series.setDownsampling("nearest").setDownsampling("max").getDownsampling(), "max");
    assert.equal(series.getValueTransform(), "none");
    assert.equal(series.getXAnchor(), "start");
    assert.deepEqual(series.getIntensityRange(), { start: 0, end: 100 });
    assert.equal(series.getFillStyle() instanceof PalettedFill, true);
    assert.deepEqual(series.getRetention(), { maxBytes: 65536, preserveVisible: true });
    assert.equal(series.setYAxis({ kind: "explicit", centers: [0, 10, 100, 1000] }).getYAxis()?.rows, 4);
    assert.deepEqual(series.bounds("y"), { start: 5, end: 1000 });
    assert.equal(series.bounds("z"), undefined);

    const standalone = new SpectrogramSeries(chart);
    assert.equal(standalone.rows, 0);
    standalone.dispose();

    // Append columns with a gap between 20 and 50.
    series.appendColumns({
      xStarts: [0, 10, 50],
      xEnds: [10, 20, 60],
      values: new Float32Array([
        1, 10, 20, 30,
        2, 40, 50, 60,
        3, 70, 80, 90,
      ]),
    });

    assert.equal(series.getRetainedColumnCount(), 3);
    assert.equal(series.getSampleCount(), 3);
    assert.equal(series.getColumnAt(1)?.xStart, 10);
    assert.equal(series.getXMin(), 0);
    assert.equal(series.getXMax(), 60);
    // Log Y axis excludes 0 Hz DC bin from bounds.
    assert.ok(series.getYMin() > 0);
    assert.equal(series.getYMax(), 1000);

    chart.axisX.setInterval({ start: 0, end: 60 });
    chart.axisY.setInterval({ start: 1, end: 1000 });
    const at = (x: number, y: number) =>
      chart.translatePoint({ x, y }, chart.coordsAxis, chart.coordsClient);

    const hit = series.solveNearest(at(14, 100))!;
    assert.equal(hit.x, 10); // xAnchor = 'start' returns exact frame timestamp
    assert.equal(hit.y, 100); // exact frequency center
    assert.equal(hit.intensity, 50);
    assert.equal(hit.xStart, 10);
    assert.equal(hit.xEnd, 20);

    // Gap returns undefined (never snaps across empty time gap).
    assert.equal(series.solveNearest(at(35, 100)), undefined);
    // DC 0 Hz region on log axis returns undefined.
    assert.equal(series.solveNearest(at(14, 2)), undefined);

    // Switch xAnchor to center and valueTransform to 20log10.
    series.setXAnchor("center").setValueTransform("20log10");
    const logHit = series.solveNearest(at(14, 100))!;
    assert.equal(logHit.x, 15);
    assert.ok(Math.abs(logHit.intensity - 20 * Math.log10(50)) < 1e-6);

    // Custom cursor formatting override.
    const fmt = (_h: any, rows: any[][]) => [...rows, ["Custom"]];
    series.setCursorFormattingOverride(fmt);
    assert.equal(series.getCursorFormattingOverride(), fmt);
    assert.equal(series.formatCursorRows(logHit, [["Row"]])?.length, 2);

    const stats = series.getMemoryStats();
    assert.equal(stats.columnCount, 3);
    assert.ok(stats.cpuBytes > 0);

    series.setRetention({ maxColumns: 2 });
    series.releaseGpuResources();
    series.clear();
    assert.equal(series.getRetainedColumnCount(), 0);
    assert.equal(series.isDisposed(), false);
    series.dispose();
    assert.equal(series.isDisposed(), true);
  } finally {
    chart.dispose();
  }
});

test("SpectrogramTileStore enforces tileColumns <= 4096 and Canvas2D fallback renders cleanly", () => {
  assert.throws(() => new SpectrogramTileStore(4, { tileColumns: 4097 }), RangeError);
  assert.doesNotThrow(() => new SpectrogramTileStore(4, { tileColumns: 4096 }));

  const chart = new ChartXY({ renderer: "canvas2d" });
  try {
    const series = chart.addSpectrogramSeries({
      yAxis: { kind: "uniform", start: 100, step: 100, count: 4 },
      tileColumns: 2,
    });
    series.appendColumns({
      xStarts: [0, 10, 20],
      xEnds: [10, 20, 30],
      values: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
    });
    chart.axisX.setInterval({ start: 0, end: 30 });
    chart.axisY.setInterval({ start: 100, end: 400 });
    chart.renderNow();
    assert.equal(series.getRetainedColumnCount(), 3);
  } finally {
    chart.dispose();
  }
});

test("float16 and uint16-normalized codecs preserve values, NaN bits, and halve CPU storage", () => {
  assert.equal(float32ToFloat16(NaN), 0x7e00);
  assert.ok(Number.isNaN(float16ToFloat32(0x7e00)));
  assert.equal(float16ToFloat32(float32ToFloat16(0)), 0);
  assert.equal(Object.is(float16ToFloat32(float32ToFloat16(-0)), -0), true);
  assert.equal(float16ToFloat32(float32ToFloat16(Infinity)), Infinity);
  assert.equal(float16ToFloat32(float32ToFloat16(-Infinity)), -Infinity);
  for (const v of [-120.5, -40, -0.25, 0.0001, 1.5, 94.25, 140]) {
    const decoded = float16ToFloat32(float32ToFloat16(v));
    assert.ok(Math.abs(decoded - v) <= Math.max(1e-3, Math.abs(v) * 1e-3));
  }

  const range = { min: -120, max: 140 };
  assert.equal(encodeUint16Normalized(NaN, range), 0xffff);
  assert.ok(Number.isNaN(decodeUint16Normalized(0xffff, range)));
  assert.ok(Math.abs(decodeUint16Normalized(encodeUint16Normalized(25.5, range), range) - 25.5) < 0.01);

  const f32Store = new SpectrogramTileStore(64, { tileColumns: 32, storageFormat: "float32" });
  const f16Store = new SpectrogramTileStore(64, { tileColumns: 32, storageFormat: "float16" });
  const u16Store = new SpectrogramTileStore(64, {
    tileColumns: 32,
    storageFormat: "uint16-normalized",
    valueRange: range,
  });
  const colValues = new Float32Array(64);
  for (let i = 0; i < 64; i++) colValues[i] = i === 10 ? NaN : -100 + i * 3;
  f32Store.appendColumns({ xStarts: [0], xEnds: [10], values: colValues });
  f16Store.appendColumns({ xStarts: [0], xEnds: [10], values: colValues });
  u16Store.appendColumns({ xStarts: [0], xEnds: [10], values: colValues });

  assert.ok(f16Store.getCpuBytes() < f32Store.getCpuBytes() * 0.6);
  assert.equal(f16Store.getCpuBytes(), u16Store.getCpuBytes());
  assert.ok(Number.isNaN(f16Store.getColumnAt(0)!.values[10]!));
  assert.ok(Number.isNaN(u16Store.getColumnAt(0)!.values[10]!));
  assert.ok(Math.abs(f16Store.getColumnAt(0)!.values[20]! - colValues[20]!) < 0.1);
  assert.ok(Math.abs(u16Store.getColumnAt(0)!.values[20]! - colValues[20]!) < 0.02);
});

test("per-tile time LOD preserves narrow peaks, skips NaNs, and never bridges time gaps", () => {
  const store = new SpectrogramTileStore(2, { tileColumns: 32, storageFormat: "float16" });
  // 16 columns: first 8 contiguous [0..80], gap [80..200], next 8 contiguous [200..280].
  const xStarts: number[] = [];
  const xEnds: number[] = [];
  const values = new Float32Array(32);
  for (let c = 0; c < 16; c++) {
    const base = c < 8 ? c * 10 : 200 + (c - 8) * 10;
    xStarts.push(base);
    xEnds.push(base + 10);
    values[c * 2] = c === 2 ? 99 : c === 3 ? NaN : 10;
    values[c * 2 + 1] = c >= 4 && c < 8 ? NaN : 5;
  }
  store.appendColumns({ xStarts, xEnds, values });
  const tile = store.getTiles()[0]!;
  const lod4 = ensureTileLod(tile, 4)!;
  assert.equal(lod4.count, 4);
  assert.equal(lod4.xStarts[0], 0);
  assert.equal(lod4.xEnds[0], 40);
  assert.equal(lod4.xStarts[1], 40);
  assert.equal(lod4.xEnds[1], 80);
  assert.equal(lod4.xStarts[2], 200); // Gap [80..200] preserved!
  assert.equal(lod4.xEnds[2], 240);
  // Peak 99 in bucket 0 preserved even with NaN neighbor.
  assert.ok(Math.abs(readTileValue({ ...tile, values: lod4.values }, 0, 0) - 99) < 0.2);
  // All-NaN row in bucket 1 stays NaN.
  assert.ok(Number.isNaN(readTileValue({ ...tile, values: lod4.values }, 1, 1)));

  const lod16 = ensureTileLod(tile, 16)!;
  // Must stay 2 buckets because of the [80..200] gap (never bridges gap into [0..280]).
  assert.equal(lod16.count, 2);
  assert.equal(lod16.xEnds[0], 80);
  assert.equal(lod16.xStarts[1], 200);
});

test("SpectrogramSeries dual-layer overview/detail, cursor resolution, storageFormat, GPU budget, and detailNeeded", () => {
  const chart = new ChartXY({ renderer: "canvas2d" });
  try {
    const series = chart
      .addSpectrogramSeries({
        yAxis: { kind: "uniform", start: 100, step: 100, count: 2 },
        storageFormat: "float16",
        gpuMaxBytes: 4 * 1024 * 1024,
      })
      .setStorageFormat("uint16-normalized", { min: -100, max: 100 })
      .setGpuBudgetBytes(8 * 1024 * 1024);

    assert.equal(series.getStorageFormat(), "uint16-normalized");
    assert.equal(series.getGpuBudgetBytes(), 8 * 1024 * 1024);
    assert.equal(series.hasOverview(), false);
    assert.equal(series.hasDetailWindow(), false);
    assert.equal(series.getOverviewColumnCount(), 0);

    // Load full-duration overview [0..1000].
    series.setOverview({
      xStarts: [0, 500],
      xEnds: [500, 1000],
      values: new Float32Array([10, 20, 30, 40]),
    });
    assert.equal(series.hasOverview(), true);
    assert.equal(series.getOverviewColumnCount(), 2);
    assert.equal(series.getSampleCount(), 2);
    assert.deepEqual(series.bounds("x"), { start: 0, end: 1000 });

    chart.axisX.setInterval({ start: 0, end: 1000 });
    chart.axisY.setInterval({ start: 100, end: 200 });
    const at = (x: number, y: number) =>
      chart.translatePoint({ x, y }, chart.coordsAxis, chart.coordsClient);

    // Without detail window, cursor falls back to overview with resolution === 'overview'.
    const overviewHit = series.solveNearest(at(250, 100))!;
    assert.equal(overviewHit.resolution, "overview");
    assert.ok(Math.abs(overviewHit.intensity - 10) < 0.05);

    // Load detail window covering [200..300] only.
    series.setDetailWindow({
      xStarts: [200, 250],
      xEnds: [250, 300],
      values: new Float32Array([75, 80, 85, 90]),
    });
    assert.equal(series.hasDetailWindow(), true);
    // Invalid replacement batch must fail atomically without erasing existing overview/detail data.
    assert.throws(
      () =>
        series.setDetailWindow({
          xStarts: [200],
          xEnds: [200], // invalid zero-width interval
          values: new Float32Array([1, 2]),
        }),
      RangeError,
    );
    assert.equal(series.hasDetailWindow(), true);
    assert.equal(series.getRetainedColumnCount(), 2);
    // Inside detail -> resolution === 'detail'.
    const detailHit = series.solveNearest(at(220, 100))!;
    assert.equal(detailHit.resolution, "detail");
    assert.ok(Math.abs(detailHit.intensity - 75) < 0.05);
    // Outside detail -> falls back to overview with resolution === 'overview'.
    const fallbackHit = series.solveNearest(at(700, 100))!;
    assert.equal(fallbackHit.resolution, "overview");
    assert.ok(Math.abs(fallbackHit.intensity - 30) < 0.05);

    // Canvas2D renders dual layer cleanly without throwing.
    chart.renderNow();

    // Context restore with detail present does NOT emit detailNeeded.
    let detailNeededCount = 0;
    const off = series.onDetailNeeded(() => {
      detailNeededCount += 1;
    });
    spectrogramInternals(series).handleContextRestored();
    assert.equal(detailNeededCount, 0);

    // Clearing detail preserves overview; context restore now emits detailNeeded.
    series.clearDetailWindow();
    assert.equal(series.hasDetailWindow(), false);
    assert.equal(series.hasOverview(), true);
    assert.equal(series.solveNearest(at(220, 100))?.resolution, "overview");
    spectrogramInternals(series).handleContextRestored();
    assert.equal(detailNeededCount, 1);

    off();
    spectrogramInternals(series).handleContextRestored();
    assert.equal(detailNeededCount, 1);

    series.clearOverview();
    assert.equal(series.hasOverview(), false);
    assert.equal(series.getOverviewColumnCount(), 0);
  } finally {
    chart.dispose();
  }
});

test("SpectrogramSeries validation guards, setters, Polar/Chart3D rejection, and Canvas2D fallback branches", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const polar = new Polar();
  const chart3d = new Chart3D();
  try {
    assert.throws(() => polar.addSpectrogramSeries(), UnsupportedFeatureError);
    assert.throws(() => chart3d.addSpectrogramSeries(), UnsupportedFeatureError);
    assert.equal(polar.series.length, 0);
    assert.equal(chart3d.series.length, 0);
  } finally {
    polar.dispose();
    chart3d.dispose();
  }

  const chart = new ChartXY({ container: dom.makeContainer(160, 96) });
  try {
    // Series created without Y axis rejects data mutations until setYAxis is called.
    const series = chart.addSpectrogramSeries({
      storageFormat: "uint16-normalized",
      valueRange: { min: -120, max: 0 },
      gpuMaxBytes: 1024 * 1024,
      intensityInterpolation: "bilinear",
      downsampling: "nearest",
      valueTransform: "none",
      xAnchor: "center",
    });
    assert.equal(series.rows, 0);
    assert.equal(series.getStorageFormat(), "uint16-normalized");
    assert.equal(series.getGpuBudgetBytes(), 1024 * 1024);
    assert.equal(series.getIntensityInterpolation(), "bilinear");
    assert.equal(series.getDownsampling(), "nearest");
    assert.equal(series.getValueTransform(), "none");
    assert.equal(series.getXAnchor(), "center");
    assert.equal(series.bounds("z"), undefined);
    assert.equal(series.bounds("y"), undefined);
    assert.equal(series.clearOverview(), series);
    assert.equal(series.clearDetailWindow(), series);

    assert.throws(
      () =>
        series.appendColumns({
          xStarts: [0],
          xEnds: [10],
          values: new Float32Array([1]),
        }),
      /setYAxis/,
    );
    assert.throws(
      () =>
        series.setOverview({
          xStarts: [0],
          xEnds: [10],
          values: new Float32Array([1]),
        }),
      /setYAxis/,
    );
    assert.throws(
      () =>
        series.setDetailWindow({
          xStarts: [0],
          xEnds: [10],
          values: new Float32Array([1]),
        }),
      /setYAxis/,
    );
    assert.throws(() => series.setGpuBudgetBytes(0), RangeError);
    assert.throws(() => series.setGpuBudgetBytes(NaN), RangeError);
    series.setGpuBudgetBytes(undefined);
    assert.ok(series.getGpuBudgetBytes() > 0);
    assert.throws(() => series.setIntensityInterpolation("bad" as any), TypeError);
    assert.throws(() => series.setDownsampling("bad" as any), TypeError);
    assert.throws(() => series.setValueTransform("bad" as any), TypeError);
    assert.throws(() => series.setXAnchor("bad" as any), TypeError);
    assert.throws(() => series.onDetailNeeded("bad" as any), TypeError);
    assert.throws(() => series.setCursorFormattingOverride("bad" as any), TypeError);

    series.setName("SpecA");
    assert.equal(series.getName(), "SpecA");
    series.setCursorEnabled(false);
    assert.equal(series.getCursorEnabled(), false);
    const formatter = () => [];
    series.setCursorFormattingOverride(formatter);
    assert.equal(series.getCursorFormattingOverride(), formatter);
    series.setRetention({ maxColumns: 100 });
    assert.deepEqual(series.getRetention(), { maxColumns: 100 });
    series.setRetention(undefined);
    assert.equal(series.getRetention(), undefined);
    series.setIntensityRange({ start: -100, end: 0 });
    assert.deepEqual(series.getIntensityRange(), { start: -100, end: 0 });
    series.setFillStyle(
      new PalettedFill({
        lut: new LUT({
          steps: [
            { value: -100, color: ColorRGBA(0, 0, 128) },
            { value: 0, color: ColorRGBA(255, 255, 0) },
          ],
          interpolate: true,
        }),
      }),
    );
    assert.ok(series.getFillStyle());

    // Configure Y axis + append nested number[][] data and test Canvas2D bilinear + nearest + max + 20log10 paths.
    series.setYAxis({ kind: "uniform", start: 0, step: 100, count: 4 });
    series.setStorageFormat("float32");
    series.appendColumns({
      xStarts: [0, 10, 20, 30],
      xEnds: [10, 20, 30, 40],
      values: [
        [0.01, 0.1, 0.5, 1.0],
        [0.02, 0.2, 0.4, 0.8],
        [0.03, 0.3, 0.6, 0.9],
        [0.04, 0.4, 0.7, 0.95],
      ],
    });
    // Exercise Canvas2D bilinear + nearest downsampling + 20log10 transform.
    chart.getDefaultAxisX().setInterval({ start: 0, end: 40 });
    chart.getDefaultAxisY().setInterval({ start: 0, end: 300 });
    series.setValueTransform("20log10");
    chart.renderNow();

    // Exercise Canvas2D downsampling="max" across multiple columns/rows + overview/detail + fallback palette.
    series.setDownsampling("max");
    series.setIntensityInterpolation("disabled");
    series.setOverview({
      xStarts: [0, 40],
      xEnds: [40, 80],
      values: new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]),
    });
    chart.getDefaultAxisX().setInterval({ start: 0, end: 80 });
    chart.renderNow();

    // Exercise Canvas2D nearest + disabled interpolation branch.
    series.setDownsampling("nearest");
    series.setIntensityInterpolation("disabled");
    chart.renderNow();

    // Exercise throwing listener isolation during context restoration.
    const internals = spectrogramInternals(series);
    assert.ok(internals.getVisibleTiles(0, 80).length >= 2);
    assert.ok(internals.getLiveTileIds().size >= 2);
    const yLut1 = internals.getYLut(64);
    const yLut2 = internals.getYLut(64);
    assert.equal(yLut1?.revision, yLut2?.revision);
    assert.deepEqual(series.formatCursorRows({}, [["row"]]), []);
    assert.equal(series.setEffect(false), series);
    assert.throws(() => series.setEffect(true), /not implemented/);
    assert.equal(series.getXMin(), 0);
    assert.equal(series.getXMax(), 80);

    series.clearDetailWindow();
    let secondCalled = 0;
    series.onDetailNeeded(() => {
      throw new Error("boom");
    });
    series.onDetailNeeded(() => {
      secondCalled += 1;
    });
    internals.handleContextRestored();
    assert.equal(secondCalled, 1);

    // Toggle visibility and verify disposed guards throw.
    series.setVisible(false);
    assert.equal(series.getVisible(), false);
    series.setVisible(true);
    series.dispose();
    assert.throws(() => series.setVisible(false), /disposed/);
    assert.throws(() => series.setFillStyle({}), /disposed/);
    assert.throws(() => series.setIntensityRange({ start: 0, end: 1 }), /disposed/);
    assert.throws(() => series.setName("X"), /disposed/);
  } finally {
    chart.dispose();
  }
});

test("SpectrogramTileStore validation, nested arrays, overlap/duplicate xStart, and uint16/setRows coverage", () => {
  assert.throws(() => new SpectrogramTileStore(0), RangeError);
  assert.throws(() => new SpectrogramTileStore(4, { tileColumns: 0 }), RangeError);
  assert.throws(() => new SpectrogramTileStore(4, { retention: { maxBytes: 0 } }), RangeError);
  assert.throws(() => new SpectrogramTileStore(4, { retention: { maxColumns: -1 } }), RangeError);

  const store = new SpectrogramTileStore(2, {
    tileColumns: 4,
    storageFormat: "uint16-normalized",
    valueRange: { min: -100, max: 0 },
    retention: { maxColumns: 8 },
  });
  assert.equal(store.getStorageFormat(), "uint16-normalized");
  assert.deepEqual(store.getValueRange(), { min: -100, max: 0 });
  assert.deepEqual(store.getRetention(), { maxColumns: 8 });
  assert.equal(store.setStorageFormat("uint16-normalized", { min: -100, max: 0 }), false);

  // Batch validation errors.
  assert.throws(
    () => store.appendColumns({ xStarts: [0, 10], xEnds: [10], values: new Float32Array([1, 2]) }),
    RangeError,
  );
  assert.throws(
    () => store.appendColumns({ xStarts: [0], xEnds: [10], values: new Float32Array([1]) }),
    RangeError,
  );
  assert.throws(
    () => store.appendColumns({ xStarts: [0], xEnds: [10], values: [[1, 2], [3, 4]] }),
    RangeError,
  );
  assert.throws(
    () => store.appendColumns({ xStarts: [0], xEnds: [10], values: [[1]] }),
    RangeError,
  );
  assert.throws(
    () => store.appendColumns({ xStarts: [10], xEnds: [10], values: new Float32Array([-50, -20]) }),
    RangeError,
  );

  // Append nested array + identical-xStart overwrite + overlapping xEnd clamp.
  assert.equal(store.appendColumns({ xStarts: [0, 10], xEnds: [15, 20], values: [[-80, -40], [-60, -20]] }), true);
  // Previous column [0, 15] was clamped to [0, 10] when [10, 20] arrived.
  assert.equal(store.getTiles()[0]!.xEnds[0], 10);
  // Identical xStart overwrites previous column in place.
  assert.equal(store.appendColumns({ xStarts: [10], xEnds: [25], values: [[-10, -5]] }), true);
  assert.equal(store.getRetainedColumnCount(), 2);
  assert.equal(store.getTiles()[0]!.xEnds[1], 25);
  assert.ok(Math.abs(readTileValue(store.getTiles()[0]!, 1, 0) - -10) < 0.05);

  // Non-monotonic xStart rejected.
  assert.throws(
    () => store.appendColumns({ xStarts: [5], xEnds: [15], values: new Float32Array([-50, -50]) }),
    RangeError,
  );

  // Empty replaceColumns clears store; setRows validates and clears on change.
  assert.equal(store.replaceColumns({ xStarts: [], xEnds: [], values: new Float32Array(0) }), true);
  assert.equal(store.getRetainedColumnCount(), 0);
  assert.throws(() => store.setRows(0), RangeError);
  store.setRows(2);
  store.setRows(3);
  assert.equal(store.getRows(), 3);
  assert.equal(store.setStorageFormat("float32"), true);
  assert.equal(store.appendColumns({ xStarts: [0], xEnds: [10], values: [[1, 2, 3]] }), true);
  assert.equal(readTileValue(store.getTiles()[0]!, 0, 2), 3);
});

test("ChartXY WebGL2 standalone spectrogram builds packets, renders dual layers, and reports stats", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1, allowDataCanvasWebGL2: true });
  const chart = new ChartXY({ container: dom.makeContainer(200, 120) });
  try {
    const series = chart.addSpectrogramSeries({
      yAxis: { kind: "uniform", start: 0, step: 100, count: 4 },
      storageFormat: "float16",
    });
    series.setOverview({
      xStarts: [0, 50],
      xEnds: [50, 100],
      values: new Float32Array([-60, -40, -20, -10, -50, -30, -15, -5]),
    });
    series.setDetailWindow({
      xStarts: [10, 20],
      xEnds: [20, 30],
      values: new Float32Array([-20, -10, -5, 0, -15, -8, -4, 0]),
    });
    chart.getDefaultAxisX().setInterval({ start: 0, end: 100 });
    chart.getDefaultAxisY().setInterval({ start: 0, end: 300 });
    chart.renderNow();
    const stats = chart.getRenderStats();
    assert.equal(stats.spectrogramBackend, "webgl2");
    assert.ok((stats.spectrogramStats?.drawCalls ?? 0) >= 2);
    assert.ok(series.getMemoryStats().gpuTiles >= 2);
    series.releaseGpuResources();
    assert.equal(series.getMemoryStats().gpuTiles, 0);
  } finally {
    chart.dispose();
  }
});
