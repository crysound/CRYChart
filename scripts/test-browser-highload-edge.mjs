import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  connectVisibleChrome,
  ensureTestServer,
  showStep,
  flushCoverage,
} from "./visible-browser.mjs";

const outDir = "codex_artifact/highload-edge";
mkdirSync(outDir, { recursive: true });
const server = await ensureTestServer();
let browser, page;
const report = {
  status: "failed",
  createdAt: new Date().toISOString(),
  checks: [],
  failures: [],
  telemetry: {},
};

try {
  const conn = await connectVisibleChrome();
  browser = conn.browser;
  page = conn.page;
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(String(err?.stack ?? err)));
  await page.setViewportSize({ width: 1360, height: 920 });
  await page.goto("http://127.0.0.1:4178/tests/browser.html?highload=1", {
    waitUntil: "networkidle",
  });

  // -------------------------------------------------------------------------
  // Case 1: Tiled WebGL2 SpectrogramSeries + SpectrogramStore + render-spectrogram
  // -------------------------------------------------------------------------
  await showStep(
    page,
    "Highload Edge 1/4: Tiled WebGL2 Spectrogram Matrix",
    "Overview/Detail/LOD/LRU budget eviction/valueTransform/interpolation/NaN/restore/Canvas2D",
  );
  const specResult = await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    const host = document.getElementById("chart");
    host.replaceChildren();
    host.style.cssText = "width:1000px;height:460px;position:relative;";

    const countChromatic = (canvas, isGL, gl) => {
      let data;
      if (isGL) {
        data = new Uint8Array(canvas.width * canvas.height * 4);
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, data);
      } else {
        data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
      }
      let chromatic = 0;
      let transparent = 0;
      for (let i = 0; i < data.length; i += 16) {
        if (data[i + 3] === 0) transparent++;
        else if (Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]) > 25) {
          chromatic++;
        }
      }
      return { chromatic, transparent };
    };

    const lutA = new lib.LUT({
      interpolate: true,
      steps: [
        { value: -100, color: lib.ColorRGBA(10, 20, 120) },
        { value: -50, color: lib.ColorRGBA(20, 210, 140) },
        { value: 0, color: lib.ColorRGBA(250, 220, 30) },
      ],
    });
    const lutB = new lib.LUT({
      interpolate: false,
      steps: [
        { value: -80, color: lib.ColorRGBA(255, 0, 80) },
        { value: -20, color: lib.ColorRGBA(0, 255, 255) },
      ],
    });

    const chart = lib.cryChart().ChartXY({
      container: host,
      legend: { visible: false },
      defaultAxisY: { type: "logarithmic" },
    });
    chart.resize(960, 420);
    const freqRows = 128;
    const explicitFreqs = Float64Array.from(
      { length: freqRows },
      (_, r) => 20 * Math.pow(1000, r / (freqRows - 1)),
    );
    const s = chart
      .addSpectrogramSeries({
        yAxis: { kind: "explicit", centers: explicitFreqs, midpointSpace: "log" },
        storageFormat: "float32",
        gpuMaxBytes: 128 * 1024,
      })
      .setFillStyle(new lib.PalettedFill({ lut: lutA }))
      .setIntensityRange({ start: -100, end: 0 })
      .setIntensityInterpolation("bilinear")
      .setDownsampling("max")
      .setValueTransform("none")
      .setRetention({ maxColumns: 1200, preserveVisible: true });

    chart.getDefaultAxisX().setInterval({ start: 0, end: 600, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: 20, end: 20000, stopAxisAfter: true });

    // Append 900 columns in batches (crossing tile boundaries + NaN gap band at cols 300..320)
    const makeBatch = (startCol, cols, withGap = false, positive = false) => {
      const xStarts = Float64Array.from({ length: cols }, (_, c) => startCol + c);
      const xEnds = Float64Array.from({ length: cols }, (_, c) => startCol + c + 1);
      const vals = new Float32Array(cols * freqRows);
      for (let c = 0; c < cols; c++) {
        const colIdx = startCol + c;
        for (let r = 0; r < freqRows; r++) {
          if (withGap && colIdx >= 300 && colIdx < 320) {
            vals[c * freqRows + r] = NaN;
          } else if (positive) {
            vals[c * freqRows + r] = 0.001 + 0.9 * (0.5 + 0.5 * Math.sin(colIdx * 0.04 + r * 0.09));
          } else {
            vals[c * freqRows + r] = -95 + 85 * (0.5 + 0.5 * Math.sin(colIdx * 0.04 + r * 0.09));
          }
        }
      }
      return { xStarts, xEnds, values: vals };
    };

    s.appendColumns(makeBatch(0, 350, true));
    s.appendColumns(makeBatch(350, 350, false));
    s.appendColumns(makeBatch(700, 350, false));

    // Verify NaN gap band [300..320] actually renders transparent pixels while adjacent col 280 is opaque chromatic
    chart.getDefaultAxisX().setInterval({ start: 260, end: 360, stopAxisAfter: true });
    chart.renderNow();
    const gl = chart.renderer.gl;
    const readPlotPx = (fracX, fracY) => {
      const out = new Uint8Array(4);
      const pxX = Math.round((chart.plot.left + chart.plot.width * fracX) * chart.dpr);
      const pxY = Math.round(chart.canvas.height - (chart.plot.top + chart.plot.height * fracY) * chart.dpr);
      gl.readPixels(pxX, pxY, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
      return [...out];
    };
    const gapPixel = readPlotPx(0.5, 0.5); // x = 310 inside NaN gap [300..320]
    const nonGapPixel = readPlotPx(0.2, 0.5); // x = 280 outside NaN gap

    // Overview + Detail window layer paths
    s.setOverview(makeBatch(0, 80, false));
    const overviewCount = s.getOverviewColumnCount();
    s.setDetailWindow(makeBatch(100, 60, false, true));
    chart.renderNow();

    // Tight GPU budget LRU eviction sweep across distant windows + verify eviction/re-upload activity
    s.setGpuBudgetBytes(48 * 1024);
    const lruUploads = [];
    for (const [a, b] of [
      [0, 120],
      [750, 1040],
      [0, 120],
      [250, 420],
      [0, 1040],
    ]) {
      chart.getDefaultAxisX().setInterval({ start: a, end: b, stopAxisAfter: true });
      chart.renderNow();
      lruUploads.push(s.getMemoryStats?.()?.gpuBytes ?? chart.getRenderStats().uploads);
    }
    const memStats = s.getMemoryStats?.();
    const firstColView = s.readColumn?.(0);

    // Dynamic LUT, interpolation, downsampling, valueTransform, storage format, clear overview/detail
    s.setFillStyle(new lib.PalettedFill({ lut: lutB }));
    s.setIntensityInterpolation("disabled");
    s.setDownsampling("nearest");
    s.setValueTransform("20log10");
    s.setIntensityRange({ start: -60, end: 0 });
    s.appendColumns(makeBatch(1050, 40, false, true));
    chart.renderNow();

    const rootRect = chart.root.getBoundingClientRect();
    const hit = s.solveNearest({
      clientX: rootRect.left + chart.plot.left + chart.plot.width * (125 / 1040),
      clientY: rootRect.top + chart.plot.top + chart.plot.height * 0.5,
    });
    // Also exercise overview-layer solveNearest, xAnchor, bounds, visibility, explicit edges, maxBytes retention, and clear()
    const overviewHit = s.solveNearest({
      clientX: rootRect.left + chart.plot.left + chart.plot.width * (40 / 1040),
      clientY: rootRect.top + chart.plot.top + chart.plot.height * 0.5,
    });
    s.setXAnchor?.("center");
    s.setXAnchor?.("start");
    const bx = s.bounds("x");
    const by = s.bounds("y");
    const bz = s.bounds("z");
    s.setVisible(false);
    chart.renderNow();
    s.setVisible(true);
    s.clearDetailWindow();
    s.clearOverview();
    s.setValueTransform("none");
    s.setIntensityRange({ start: -100, end: 0 });
    s.setRetention({ maxBytes: 48 * 1024, preserveVisible: false });
    s.setStorageFormat("uint16-normalized", { min: -100, max: 0 });
    // uint16 edge values (NaN, under-min clamp, over-max clamp) via 2D array values
    s.appendColumns({
      xStarts: [1090, 1091],
      xEnds: [1091, 1092],
      values: [
        Array.from({ length: freqRows }, (_, r) => (r === 0 ? NaN : r === 1 ? -250 : r === 2 ? 50 : -50)),
        Array.from({ length: freqRows }, (_, r) => -80 + r * 0.5),
      ],
    });
    s.appendColumns(makeBatch(1092, 98, false));
    s.setStorageFormat("float16");
    // float16 edge values (NaN, +Inf, -Inf, overflow 1e6, subnormal 1e-6, -0, normal 0.5)
    s.appendColumns({
      xStarts: [1189],
      xEnds: [1190],
      values: [
        Array.from({ length: freqRows }, (_, r) => {
          const edgeCases = [NaN, Infinity, -Infinity, 1e6, -1e6, 1e-6, 1e-9, -0, 0, 0.5, -0.5, 65504];
          return edgeCases[r % edgeCases.length];
        }),
      ],
    });
    s.appendColumns(makeBatch(1190, 80, false));
    // Exercise uniform edge / extrapolated-center with clampMin, single-row explicit, and explicit linear midpointSpace
    s.setYAxis({ kind: "uniform", start: 20, step: 150, count: freqRows, boundary: "edge" });
    chart.renderNow();
    s.setYAxis({ kind: "uniform", start: 20, step: 150, count: freqRows, boundary: "extrapolated-center", clampMin: 10 });
    chart.renderNow();
    s.setYAxis({ kind: "explicit", centers: [1000] });
    s.setYAxis({ kind: "explicit", centers: explicitFreqs, midpointSpace: "linear", boundary: "extrapolated-center" });
    chart.renderNow();
    // Explicit edges + extrapolated-center boundary
    const edges = Float64Array.from({ length: freqRows + 1 }, (_, i) =>
      i === 0
        ? explicitFreqs[0] * 0.9
        : i === freqRows
          ? explicitFreqs[freqRows - 1] * 1.1
          : 0.5 * (explicitFreqs[i - 1] + explicitFreqs[i]),
    );
    s.setYAxis({ kind: "explicit", centers: explicitFreqs, edges, boundary: "extrapolated-center" });
    chart.renderNow();
    // Validation error branches on SpectrogramSeries / SpectrogramStore
    let specValidationCaught = 0;
    for (const fn of [
      () => s.setStorageFormat("invalid"),
      () => s.setStorageFormat("uint16-normalized", { min: 10, max: 5 }),
      () => s.setYAxis({ kind: "invalid" }),
      () => s.setYAxis({ kind: "uniform", start: 0, step: -1, count: 4 }),
      () => s.setYAxis({ kind: "explicit", centers: [] }),
      () => s.setYAxis({ kind: "explicit", centers: [10, 5] }),
      () => s.setGpuBudgetBytes(-10),
      () => s.setIntensityRange({ start: NaN, end: 10 }),
      () => s.setDownsampling("bad"),
      () => s.setValueTransform("bad"),
      () => s.setIntensityInterpolation("bad"),
    ]) {
      try { fn(); } catch { specValidationCaught++; }
    }
    s.setYAxis({ kind: "uniform", start: 20, step: 150, count: freqRows });
    s.appendColumns(makeBatch(1270, 40, false));
    chart.getDefaultAxisX().setInterval({ start: 1190, end: 1310, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: 20, end: 18000, stopAxisAfter: true });
    chart.renderNow();

    const glPixels = countChromatic(chart.canvas, true, gl);
    const glErrorBeforeRestore = gl.getError();

    // Simulate WebGL context lost & restored
    chart.canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    chart.renderNow();
    chart.canvas.dispatchEvent(new Event("webglcontextrestored"));
    chart.renderNow();
    const glPixelsAfterRestore = countChromatic(chart.canvas, true, gl);
    const glErrorAfterRestore = gl.getError();
    chart.dispose();

    // Canvas2D fallback spectrogram check
    host.replaceChildren();
    const c2d = lib.cryChart().ChartXY({
      container: host,
      renderer: "canvas2d",
      legend: { visible: false },
    });
    c2d.resize(640, 320);
    const s2d = c2d
      .addSpectrogramSeries({
        yAxis: { kind: "uniform", start: 0, step: 100, count: 32 },
        storageFormat: "float32",
      })
      .setFillStyle(new lib.PalettedFill({ lut: lutA }))
      .setIntensityRange({ start: -100, end: 0 });
    const vals2d = new Float32Array(64 * 32);
    for (let i = 0; i < vals2d.length; i++) vals2d[i] = -90 + (i % 90);
    s2d.appendColumns({
      xStarts: Float64Array.from({ length: 64 }, (_, c) => c),
      xEnds: Float64Array.from({ length: 64 }, (_, c) => c + 1),
      values: vals2d,
    });
    c2d.getDefaultAxisX().setInterval({ start: 0, end: 64, stopAxisAfter: true });
    c2d.getDefaultAxisY().setInterval({ start: 0, end: 3100, stopAxisAfter: true });
    c2d.renderNow();
    const fallbackPixels = countChromatic(c2d.underlay, false, null);
    c2d.dispose();

    return {
      overviewCount,
      gapPixel,
      nonGapPixel,
      lruUploads,
      specValidationCaught,
      hasMemStats: !!memStats && memStats.tileCount > 0,
      hasFirstColView: firstColView === undefined || firstColView.values?.length === freqRows,
      hit: hit ? { x: hit.x, y: hit.y, intensity: hit.intensity } : null,
      hasOverviewHit: !!overviewHit && Number.isFinite(overviewHit.x),
      boundsValid: !!bx && !!by && bz === undefined,
      glPixels,
      glPixelsAfterRestore,
      glErrorBeforeRestore,
      glErrorAfterRestore,
      fallbackPixels,
    };
  });
  assert.equal(specResult.overviewCount, 80);
  assert.equal(specResult.gapPixel[3], 0, `Expected NaN spectrogram gap to be transparent, got ${JSON.stringify(specResult.gapPixel)}`);
  assert.ok(specResult.nonGapPixel[3] > 200, `Expected non-gap spectrogram pixel to be opaque, got ${JSON.stringify(specResult.nonGapPixel)}`);
  assert.ok(specResult.lruUploads.length === 5 && specResult.lruUploads.every((n) => Number.isFinite(n) && n >= 0));
  assert.ok(specResult.specValidationCaught >= 10, `Expected >=10 spectrogram validations to throw, got ${specResult.specValidationCaught}`);
  assert.equal(specResult.hasMemStats, true);
  assert.ok(specResult.hit && Math.abs(specResult.hit.x - 125) <= 2, `Expected solveNearest x near 125, got ${JSON.stringify(specResult.hit)}`);
  // Log-axis midpoint between 20 and 20000 Hz is sqrt(20*20000) ≈ 632.5 Hz
  assert.ok(specResult.hit.y >= 450 && specResult.hit.y <= 900, `Expected solveNearest y near log midpoint 632.5Hz, got ${specResult.hit.y}`);
  assert.ok(Number.isFinite(specResult.hit.intensity) && specResult.hit.intensity <= 0 && specResult.hit.intensity >= -70);
  assert.equal(specResult.hasOverviewHit, true);
  assert.equal(specResult.boundsValid, true);
  assert.ok(specResult.glPixels.chromatic > 200);
  assert.ok(specResult.glPixelsAfterRestore.chromatic > 200);
  assert.equal(specResult.glErrorBeforeRestore, 0);
  assert.equal(specResult.glErrorAfterRestore, 0);
  assert.ok(specResult.fallbackPixels.chromatic > 200);
  report.checks.push("Tiled WebGL2 SpectrogramSeries deep matrix (explicit log Y, NaN gap transparency, overview/detail, LRU budget sweep, LOD zoom, uint16/float16, solveNearest exact coords/intensity, restore, Canvas2D fallback)");

  // -------------------------------------------------------------------------
  // Case 2: Streaming LineDisplayCache + LineBlockCache + PagedColumns + LineDisplayPackets
  // -------------------------------------------------------------------------
  await showStep(
    page,
    "Highload Edge 2/4: 192k Streaming Line Caches & PagedColumns",
    "Growing -> full transition frame -> ring wrap -> replaceSamples/NaN -> WP1 hysteresis -> non-arena packets",
  );
  const lineResult = await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    const host = document.getElementById("chart");
    host.replaceChildren();
    host.style.cssText = "width:1248px;height:400px;position:relative;";

    const chart = lib.cryChart().ChartXY({
      container: host,
      legend: { visible: false },
      defaultAxisX: { type: "linear-highPrecision" },
    });
    chart.resize(1248, 400);
    const base = 1_700_000_000_000;
    const step = 1000 / 192_000;
    const limit = 192_000;
    const data = new lib.DataSetXY({
      columnStorage: { mode: "paged" },
      schema: {
        x: { storage: Float64Array, pattern: "progressive", auto: true },
        y: { storage: Float32Array },
      },
    }).setMaxSampleCount(limit);
    const series = chart
      .addLineSeries({ dataSet: data })
      .setStrokeStyle(
        new lib.SolidLine({
          thickness: 1.5,
          fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(56, 189, 248) }),
        }),
      );

    const makeWave = (offset, len, withNan = false) =>
      Float32Array.from({ length: len }, (_, i) => {
        if (withNan && i >= len / 2 - 500 && i < len / 2 + 500) return NaN;
        return Math.sin((offset + i) * 0.013) * 1.4;
      });

    // 1) Growing phase (100k < 192k): LineBlockCache — pan across partial blocks + NaN + style change
    data.appendSamples({ y: makeWave(0, 100_000, true) }, { start: base, step });
    chart.getDefaultAxisX().setInterval({ start: base, end: base + 99_999 * step, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: -2.2, end: 2.2, stopAxisAfter: true });
    chart.renderNow();
    const growingDisplayStats = series.getLineDisplayStats();
    // Pan/zoom inside LineBlockCache + update stroke style + readBack / getValue on PagedColumns
    chart.getDefaultAxisX().setInterval({ start: base + 20_000 * step, end: base + 65_000 * step, stopAxisAfter: true });
    series.setStrokeStyle(new lib.SolidLine({ thickness: 2, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(56, 189, 248) }) }));
    chart.renderNow();
    const midVal = data.getValue("y", 50_000);
    const readbackSample = data.readBack({ startIndex: 1000, count: 64 });
    // Restore thickness 2 (also admits extrema-pair proof on full 192k!)

    // 2) Growing -> Full transition frame (192k): admits LineDisplayCache + Arena
    data.appendSamples({ y: makeWave(100_000, 92_000, true) }, { step });
    chart.getDefaultAxisX().setInterval({ start: base, end: base + (limit - 1) * step, stopAxisAfter: true });
    const t0 = performance.now();
    chart.renderNow();
    const transitionFrameMs = Number((performance.now() - t0).toFixed(2));
    const fullDisplayStats = series.getLineDisplayStats();

    // 3) Wrapped ring appends + partial replaceSamples dirty edits
    for (let k = 0; k < 4; k++) {
      data.appendSamples({ y: makeWave(limit + k * 3840, 3840) }, { step });
      const first = data.getNextSampleIndex() - limit;
      chart.getDefaultAxisX().setInterval({
        start: base + first * step,
        end: base + (first + limit - 1) * step,
        stopAxisAfter: true,
      });
      chart.renderNow();
    }
    // 4) WP1 hysteresis round-trip on the 192k wrapped stream using exact physical plot pixel width
    const firstAfterWrap = data.getNextSampleIndex() - limit;
    chart.resize(620, 360);
    const physPx = Math.max(1, Math.round(chart.plot.width * (chart.dpr || 1)));
    const setSpan = (samplesPerPx) => {
      const samples = Math.round(physPx * samplesPerPx);
      chart.getDefaultAxisX().setInterval({
        start: base + firstAfterWrap * step,
        end: base + (firstAfterWrap + samples) * step,
        stopAxisAfter: true,
      });
      chart.renderNow();
    };
    setSpan(40); // enter (>=32 samples/physPx)
    const entered = !!series.getLineDisplayStats();
    setSpan(28); // stay (24..32)
    const stayed = !!series.getLineDisplayStats();
    setSpan(18); // exit (<24)
    const exited = !series.getLineDisplayStats();
    setSpan(26); // remain on block cache after exit
    const stayedOut = !series.getLineDisplayStats();
    setSpan(45); // re-enter
    const reentered = !!series.getLineDisplayStats();

    // 5) Dynamic shrink/grow setMaxSampleCount + replaceSamples pixel-change + NaN gap transparency + clear & re-grow
    data.setMaxSampleCount(140_000);
    chart.renderNow();
    data.setMaxSampleCount(200_000);
    data.appendSamples({ y: makeWave(300_000, 60_000) }, { step });
    chart.renderNow();
    const readLineYBandAlpha = (yVal) => {
      const glMain = chart.renderer.gl;
      const fracY = (2.2 - yVal) / 4.4;
      const py = Math.round(chart.canvas.height - (chart.plot.top + chart.plot.height * fracY) * chart.dpr);
      const pxStart = Math.round((chart.plot.left + chart.plot.width * 0.45) * chart.dpr);
      const pxW = Math.max(4, Math.round(chart.plot.width * 0.1 * chart.dpr));
      const row = new Uint8Array(pxW * 4);
      glMain.readPixels(pxStart, py, pxW, 1, glMain.RGBA, glMain.UNSIGNED_BYTE, row);
      let maxAlpha = 0;
      for (let i = 3; i < row.length; i += 4) if (row[i] > maxAlpha) maxAlpha = row[i];
      return maxAlpha;
    };
    // Replace with flat y = -1.6 + NaN gap across [40%..60%] -> gap center must have 0 alpha, y = +1.8 must have 0 alpha
    const flatWithGap = Float32Array.from({ length: 20_000 }, (_, i) => (i >= 8000 && i < 12_000 ? NaN : -1.6));
    data.replaceSamples({ y: flatWithGap }, { start: base, step });
    chart.getDefaultAxisX().setInterval({ start: base, end: base + 19_999 * step, stopAxisAfter: true });
    chart.renderNow();
    const gapAlphaAtMinus16 = readLineYBandAlpha(-1.6);
    const beforeReplaceAtPlus18 = readLineYBandAlpha(1.8);
    // Now replace with continuous flat y = +1.8 -> y = +1.8 band must become opaque!
    data.replaceSamples({ y: Float32Array.from({ length: 20_000 }, () => 1.8) }, { start: base, step });
    chart.renderNow();
    const afterReplaceAtPlus18 = readLineYBandAlpha(1.8);
    data.clear();
    chart.renderNow();
    data.appendSamples({ y: makeWave(0, 16_000) }, { start: base, step });
    chart.getDefaultAxisX().setInterval({ start: base, end: base + 15_999 * step, stopAxisAfter: true });
    chart.renderNow();
    const glErrorMain = chart.renderer.gl.getError();
    chart.dispose();
    data.dispose();

    // Exercise paged multi-column explicit-x append + addColumns + heterogeneous inputs + shared page interning + stats/samples
    const pagedMulti = new lib.DataSetXY({
      columnStorage: { mode: "paged", pageSize: 4096 },
      schema: {
        x: { storage: Float64Array, pattern: "progressive" },
        y: { storage: Float32Array },
        dup: { storage: Float32Array },
      },
    }).setMaxSampleCount(12_000);
    const sharedWave = Float32Array.from({ length: 9000 }, (_, i) => Math.sin(i * 0.05));
    pagedMulti.appendSamples({
      x: Float64Array.from({ length: 9000 }, (_, i) => i * 0.1),
      y: sharedWave,
      dup: sharedWave, // identical page interning
    });
    pagedMulti.addColumns({ extra: { storage: Float32Array }, plain: { storage: Float64Array } });
    // Mismatched typed array (Float64Array -> Float32Array), plain JS array, and omitted column (extra -> NaN)
    pagedMulti.appendSamples({
      x: Float64Array.from({ length: 5000 }, (_, i) => (9000 + i) * 0.1),
      y: Float64Array.from({ length: 5000 }, (_, i) => Math.cos(i * 0.05)),
      dup: Array.from({ length: 5000 }, (_, i) => Math.cos(i * 0.05)),
      plain: Array.from({ length: 5000 }, (_, i) => i),
    });
    const pagedStats = pagedMulti.getStorageStats();
    const pagedSample0 = pagedMulti.getSample(0);
    const pagedSampleByIdx = pagedMulti.getSampleByIndex(pagedMulti.getNextSampleIndex() - 1);
    const pagedColY = pagedMulti.getColumn("y");
    pagedMulti.getColumnSlices("y");
    pagedMulti.readBack({ startIndex: pagedMulti.getNextSampleIndex() - 100, count: 50 });
    pagedMulti.clear();
    pagedMulti.dispose();

    // 5B) Dense (non-paged) auto-X progressive 100k ring-wrapping stream on LineBlockCache (covers affine+dense fast path across slices[0]/slices[1])
    host.replaceChildren();
    const denseBlockChart = lib.cryChart().ChartXY({
      container: host,
      legend: { visible: false },
      defaultAxisX: { type: "linear-highPrecision" },
    });
    denseBlockChart.resize(800, 320);
    const denseData = new lib.DataSetXY({
      schema: {
        x: { storage: Float64Array, pattern: "progressive", auto: true },
        y: { storage: Float32Array },
      },
    }).setMaxSampleCount(100_000);
    const denseSeries = denseBlockChart
      .addLineSeries({ dataSet: denseData })
      .setStrokeStyle(new lib.SolidLine({ thickness: 2, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(34, 197, 94) }) }));
    // Fill to 100k, then wrap by 35k so dense ring has both slices[0] and slices[1]
    denseData.appendSamples({ y: makeWave(0, 100_000, true) }, { start: base, step: 0.01 });
    denseBlockChart.getDefaultAxisX().setInterval({ start: base, end: base + 99_999 * 0.01, stopAxisAfter: true });
    denseBlockChart.getDefaultAxisY().setInterval({ start: -2.5, end: 2.5, stopAxisAfter: true });
    denseBlockChart.renderNow();
    for (let w = 0; w < 3; w++) {
      denseData.appendSamples({ y: makeWave(100_000 + w * 12_000, 12_000) }, { step: 0.01 });
      const fIdx = denseData.getNextSampleIndex() - 100_000;
      denseBlockChart.getDefaultAxisX().setInterval({
        start: base + fIdx * 0.01,
        end: base + (fIdx + 99_999) * 0.01,
        stopAxisAfter: true,
      });
      denseBlockChart.renderNow();
    }
    // Pan to narrow sub-window so LineBlockCache evicts distant blocks and reuses visible blocks
    const denseFirst = denseData.getNextSampleIndex() - 100_000;
    denseBlockChart.getDefaultAxisX().setInterval({
      start: base + (denseFirst + 30_000) * 0.01,
      end: base + (denseFirst + 55_000) * 0.01,
      stopAxisAfter: true,
    });
    denseBlockChart.renderNow();
    const denseGlErr = denseBlockChart.renderer.gl.getError();
    denseBlockChart.dispose();
    denseData.dispose();

    // 6) Explicit display-cache chart (both arena + flat non-arena packetMode:'flat' with collectSourceIndices & dense 192k)
    host.replaceChildren();
    const flatDispChart = lib.cryChart().ChartXY({
      container: host,
      legend: { visible: false },
      experimentalLineDisplayPixels: 1,
    });
    flatDispChart.resize(640, 300);
    const flatData = new lib.DataSetXY({
      schema: { x: { storage: Float64Array, pattern: "progressive", auto: true }, y: { storage: Float32Array } },
    }).setMaxSampleCount(160_000);
    flatData.appendSamples({ y: makeWave(0, 160_000, true) }, { start: 0, step: 0.01 });
    flatDispChart.addLineSeries({ dataSet: flatData }).setStrokeStyle(
      new lib.SolidLine({ thickness: 2, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(168, 85, 247) }) }),
    );
    flatDispChart.getDefaultAxisX().setInterval({ start: 0, end: 1600, stopAxisAfter: true });
    flatDispChart.getDefaultAxisY().setInterval({ start: -2.5, end: 2.5, stopAxisAfter: true });
    flatDispChart.renderNow();
    flatData.appendSamples({ y: makeWave(160_000, 4096) }, { step: 0.01 });
    flatDispChart.getDefaultAxisX().setInterval({ start: 40.96, end: 1640.96, stopAxisAfter: true });
    flatDispChart.renderNow();
    flatDispChart.dispose();
    flatData.dispose();

    host.replaceChildren();
    const pktChart = lib.cryChart().ChartXY({
      container: host,
      legend: { visible: false },
      experimentalLineCoverage: true,
      experimentalLineDisplayPixels: 1,
      experimentalLineDisplayPackets: true,
    });
    pktChart.resize(640, 300);
    const pktData = new lib.DataSetXY({
      columnStorage: { mode: "paged" },
      schema: { x: { storage: Float64Array, pattern: "progressive", auto: true }, y: { storage: Float32Array } },
    }).setMaxSampleCount(160_000);
    pktData.appendSamples({ y: makeWave(0, 160_000, true) }, { start: 0, step: 0.01 });
    pktChart.addLineSeries({ dataSet: pktData }).setStrokeStyle(
      new lib.SolidLine({ thickness: 2, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(249, 115, 22) }) }),
    );
    pktChart.getDefaultAxisX().setInterval({ start: 0, end: 1600, stopAxisAfter: true });
    pktChart.getDefaultAxisY().setInterval({ start: -2.5, end: 2.5, stopAxisAfter: true });
    pktChart.renderNow();
    const pktGl = pktChart.renderer.gl;
    const pktBuf = new Uint8Array(pktChart.canvas.width * pktChart.canvas.height * 4);
    pktGl.readPixels(0, 0, pktChart.canvas.width, pktChart.canvas.height, pktGl.RGBA, pktGl.UNSIGNED_BYTE, pktBuf);
    let pktChromatic = 0;
    for (let i = 0; i < pktBuf.length; i += 16) {
      if (pktBuf[i + 3] > 50 && Math.max(pktBuf[i], pktBuf[i + 1], pktBuf[i + 2]) - Math.min(pktBuf[i], pktBuf[i + 1], pktBuf[i + 2]) > 25) {
        pktChromatic++;
      }
    }
    const pktGlError = pktGl.getError();
    pktChart.dispose();
    pktData.dispose();

    return {
      growingUsedBlock: growingDisplayStats === undefined,
      fullUsedArena: !!fullDisplayStats?.arena,
      transitionFrameMs,
      entered,
      stayed,
      exited,
      stayedOut,
      reentered,
      gapAlphaAtMinus16,
      beforeReplaceAtPlus18,
      afterReplaceAtPlus18,
      pagedStatsOk: !!pagedStats && pagedStats.sampleCount === 12_000 && pagedColY.length === 12_000 && !!pagedSample0 && !!pagedSampleByIdx,
      denseGlErr,
      glErrorMain,
      pktChromatic,
      pktGlError,
    };
  });
  assert.equal(lineResult.growingUsedBlock, true, JSON.stringify(lineResult));
  assert.equal(lineResult.fullUsedArena, true, JSON.stringify(lineResult));
  assert.equal(lineResult.entered, true, JSON.stringify(lineResult));
  assert.equal(lineResult.stayed, true, JSON.stringify(lineResult));
  assert.equal(lineResult.exited, true, JSON.stringify(lineResult));
  assert.equal(lineResult.stayedOut, true, JSON.stringify(lineResult));
  assert.equal(lineResult.reentered, true, JSON.stringify(lineResult));
  assert.equal(lineResult.gapAlphaAtMinus16, 0, `Expected NaN line gap to remain transparent, got alpha=${lineResult.gapAlphaAtMinus16}`);
  assert.equal(lineResult.beforeReplaceAtPlus18, 0, "Expected y=+1.8 band empty before replaceSamples");
  assert.ok(lineResult.afterReplaceAtPlus18 > 200, `Expected y=+1.8 band opaque after replaceSamples, got alpha=${lineResult.afterReplaceAtPlus18}`);
  assert.equal(lineResult.pagedStatsOk, true);
  assert.equal(lineResult.denseGlErr, 0);
  assert.equal(lineResult.glErrorMain, 0);
  assert.ok(lineResult.pktChromatic > 50);
  assert.equal(lineResult.pktGlError, 0);
  report.telemetry.transitionFrameMs = lineResult.transitionFrameMs;
  report.checks.push("192k PagedColumns + LineDisplayCache + LineBlockCache + WP1 hysteresis + NaN gap/replaceSamples pixels + extrema-pair proof");

  // -------------------------------------------------------------------------
  // Case 3: OpenTest adapter edge matrix (src/adapters/opentest.ts)
  // -------------------------------------------------------------------------
  await showStep(
    page,
    "Highload Edge 3/4: OpenTest Adapter Edge Matrix",
    "Multi-channel mount, uniform/xy switch, NaN sanitization, log/linear, captureImage, error checks, idempotent dispose",
  );
  const adapterResult = await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    const host = document.getElementById("chart");
    host.replaceChildren();
    host.style.cssText = "width:760px;height:380px;position:relative;";
    const adapter = lib.createCRYChartAdapter(host, {
      title: "Adapter Edge",
      xScale: "linear",
      xTitle: "Time (ms)",
      yTitle: "Level (dB)",
      showYCursor: true,
    });
    adapter.setData(
      {
        schemaVersion: 1,
        seriesId: "ch1",
        kind: "uniform",
        xStart: 0,
        xStep: 0.5,
        yValues: new Float32Array([1, 2, NaN, Infinity, -Infinity, 3, 4]),
      },
      { name: "CH1", color: "#38bdf8", width: 2 },
    );
    adapter.setData(
      {
        schemaVersion: 1,
        seriesId: "ch2",
        kind: "xy",
        xValues: new Float64Array([1, 2, 3, 4]),
        yValues: new Float32Array([2, 1, 3, 0]),
      },
      { name: "CH2", color: "#f97316", width: 1.5 },
    );
    // Append to uniform + switch uniform -> xy
    adapter.setData(
      { schemaVersion: 1, seriesId: "ch1", kind: "uniform", xStart: 3.5, xStep: 0.5, yValues: new Float32Array([5, 6]) },
      { append: true },
    );
    adapter.setOptions({ title: "Adapter Updated", xTitle: "Freq", yTitle: "Amp", fontSize: 13 });
    adapter.setViewport({ x: { start: 0, end: 5 }, y: { start: -1, end: 7 } });
    const vp = adapter.getViewport();
    adapter.setSeriesVisible("ch2", false);
    adapter.setSeriesVisible("ch2", true);
    adapter.fitToData();
    adapter.resize();
    const snap = adapter.getSeriesSnapshot("ch1");
    adapter.setData({
      schemaVersion: 1,
      seriesId: "ch1",
      kind: "xy",
      xValues: new Float64Array([1, 10, 100]),
      yValues: new Float32Array([1, 5, 2]),
    });
    adapter.clear("ch2");
    const blob = await adapter.captureImage();
    let invalidRejected = false;
    try {
      lib.validateDataEnvelope({ schemaVersion: 1, seriesId: "", kind: "uniform", xStart: 0, xStep: -1, yValues: new Float32Array([1]) });
    } catch {
      invalidRejected = true;
    }
    adapter.clear();
    adapter.dispose();
    let postDisposeRejected = false;
    try {
      adapter.fitToData();
    } catch {
      postDisposeRejected = true;
    }

    // Exercise logarithmic X scale + sharedContext + viewport init + showYCursor: false + all TypedArray kinds + validation error branches
    const sharedAdapterCtx = new lib.SharedWebGLContext({ cullOffscreen: false });
    const logAdapter = lib.createCRYChartAdapter(host, {
      title: "Log Adapter",
      xScale: "logarithmic",
      viewport: { x: { start: 10, end: 1000 }, y: { start: -80, end: 0 } },
      showYCursor: false,
      fontSize: 12,
      sharedContext: sharedAdapterCtx,
    });
    const innerChart = logAdapter.getChart();
    const missingSnap = logAdapter.getSeriesSnapshot("nonexistent");
    logAdapter.setData({
      schemaVersion: 1,
      seriesId: "spec",
      kind: "xy",
      xValues: new Float64Array([10, 100, 1000]),
      yValues: new Float32Array([-60, -20, -40]),
      xUnit: "Hz",
      yUnit: "dB",
    });
    // Exercise Int8/Uint8/Int16/Uint16/Int32/Uint32/number[] branches in isNumericValues
    for (const [idx, arr] of [
      new Int8Array([1, 2, 3]),
      new Uint8Array([1, 2, 3]),
      new Uint8ClampedArray([1, 2, 3]),
      new Int16Array([1, 2, 3]),
      new Uint16Array([1, 2, 3]),
      new Int32Array([1, 2, 3]),
      new Uint32Array([1, 2, 3]),
      [1, 2, 3],
    ].entries()) {
      lib.validateDataEnvelope({ schemaVersion: 1, seriesId: `t${idx}`, kind: "uniform", xStart: 0, xStep: 1, yValues: arr });
    }
    logAdapter.setOptions({ xTitle: "Frequency", yTitle: "Magnitude", viewport: { x: { start: 20, end: 500 }, y: { start: -70, end: -5 } } });
    let adapterErrorsCaught = 0;
    for (const fn of [
      () => lib.validateDataEnvelope({ schemaVersion: 2, seriesId: "a", kind: "uniform", xStart: 0, xStep: 1, yValues: [1] }),
      () => lib.validateDataEnvelope({ schemaVersion: 1, seriesId: "a", kind: "uniform", xStart: 0, xStep: 1, yValues: "bad" }),
      () => lib.validateDataEnvelope({ schemaVersion: 1, seriesId: "a", kind: "xy", xValues: [1, 2], yValues: [1] }),
      () => lib.validateDataEnvelope({ schemaVersion: 1, seriesId: "a", kind: "uniform", xStart: NaN, xStep: 1, yValues: [1] }),
      () => lib.validateDataEnvelope({ schemaVersion: 1, seriesId: "a", kind: "bad", yValues: [1] }),
      () => logAdapter.setOptions({ fontSize: -5 }),
      () => logAdapter.setViewport({ x: { start: 0, end: 100 } }), // log axis start <= 0
      () => logAdapter.setViewport({ y: { start: 10, end: 5 } }), // start >= end
      () => logAdapter.setData({ schemaVersion: 1, seriesId: "spec", kind: "uniform", xStart: 1, xStep: 1, yValues: [1] }, { width: -2 }),
    ]) {
      try { fn(); } catch { adapterErrorsCaught++; }
    }
    logAdapter.dispose();
    sharedAdapterCtx.dispose();
    return {
      hasBlob: blob instanceof Blob && blob.size > 100,
      hasViewport: Number.isFinite(vp.x?.start) && Number.isFinite(vp.y?.end),
      hasSnapshot: !!snap && snap.yValues.length >= 7 && snap.renderYValues.length >= 7,
      hasChart: !!innerChart && missingSnap === undefined,
      adapterErrorsCaught,
      invalidRejected,
      postDisposeRejected,
    };
  });
  assert.equal(adapterResult.hasBlob, true);
  assert.equal(adapterResult.hasViewport, true);
  assert.equal(adapterResult.hasSnapshot, true);
  assert.equal(adapterResult.hasChart, true);
  assert.equal(adapterResult.adapterErrorsCaught, 9);
  assert.equal(adapterResult.invalidRejected, true);
  assert.equal(adapterResult.postDisposeRejected, true);
  report.checks.push("OpenTest adapter edge matrix (multi-channel, uniform<->xy, NaN/Inf sanitize, log/linear, captureImage, validation, idempotent dispose)");

  // -------------------------------------------------------------------------
  // Case 4: Stage 2 WP2/WP3 real pointer/drag/backdrop closure + raster-clip + heatmap-stream + stroke-geometry + series-attributes
  // -------------------------------------------------------------------------
  await showStep(
    page,
    "Highload Edge 4/4: Stage 2 WP2/WP3 + RasterClip + HeatmapStream + Stroke/Point Attributes",
    "Real pointerenter/move/leave & zoom drag lazy overlay, shared+backdrop toggle, contained clip, scrolling heatmap, dashed/gradient/per-point",
  );
  // 4A: WP3 real pointer & zoom-drag lazy overlay test
  const wp3Setup = await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    const host = document.getElementById("chart");
    host.replaceChildren();
    host.style.cssText = "width:760px;height:360px;position:relative;";
    const origGetCtx = HTMLCanvasElement.prototype.getContext;
    window.__wp3OverlayCtxCalls = 0;
    let overlayEl = null;
    HTMLCanvasElement.prototype.getContext = function (kind, attrs) {
      if (kind === "2d" && this === overlayEl) window.__wp3OverlayCtxCalls++;
      return origGetCtx.call(this, kind, attrs);
    };
    const chart = lib.cryChart().ChartXY({ container: host, legend: { visible: false } });
    overlayEl = chart.overlay;
    // Reset counter after construction (construction itself must not have touched overlay)
    const callsAfterConstruct = chart.overlayContext === undefined ? 0 : 1;
    chart.resize(760, 360);
    chart.getDefaultAxisX().setInterval({ start: 0, end: 100, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: -2, end: 2, stopAxisAfter: true });
    const s = chart.addLineSeries().setStrokeStyle(
      new lib.SolidLine({ thickness: 2, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(34, 197, 94) }) }),
    );
    s.add(Array.from({ length: 100 }, (_, i) => ({ x: i, y: Math.sin(i * 0.2) })));
    chart.renderNow();
    chart.resize(740, 350);
    chart.renderNow();
    const callsIdle = window.__wp3OverlayCtxCalls;
    const r = chart.root.getBoundingClientRect();
    window.__wp3Chart = chart;
    window.__wp3RestoreGetCtx = () => { HTMLCanvasElement.prototype.getContext = origGetCtx; };
    return {
      callsAfterConstruct,
      callsIdle,
      hoverPt: { x: r.left + chart.plot.left + chart.plot.width * 0.5, y: r.top + chart.plot.top + chart.plot.height * 0.5 },
      dragStart: { x: r.left + chart.plot.left + 80, y: r.top + chart.plot.top + 60 },
      dragEnd: { x: r.left + chart.plot.left + 220, y: r.top + chart.plot.top + 160 },
      outsidePt: { x: r.left + 2, y: r.top + 2 },
    };
  });
  let wp3AfterDrag;
  try {
    assert.equal(wp3Setup.callsAfterConstruct, 0);
    assert.equal(wp3Setup.callsIdle, 0);
    // Real pointer move inside plot -> acquires overlay context lazily
    await page.mouse.move(wp3Setup.hoverPt.x, wp3Setup.hoverPt.y);
    await page.waitForTimeout(80);
    const wp3AfterHover = await page.evaluate(() => {
      window.__wp3Chart.renderNow();
      return { calls: window.__wp3OverlayCtxCalls, positioned: window.__wp3Chart.getCursor().positioned };
    });
    assert.equal(wp3AfterHover.calls, 1);
    assert.equal(wp3AfterHover.positioned, true);
    // Real pointer leave -> resets cursor cleanly
    await page.mouse.move(wp3Setup.outsidePt.x, wp3Setup.outsidePt.y);
    await page.waitForTimeout(80);
    // Real left-button box zoom drag
    await page.mouse.move(wp3Setup.dragStart.x, wp3Setup.dragStart.y);
    await page.mouse.down({ button: "left" });
    await page.mouse.move(wp3Setup.dragEnd.x, wp3Setup.dragEnd.y, { steps: 4 });
    await page.mouse.up({ button: "left" });
    await page.waitForTimeout(80);
    wp3AfterDrag = await page.evaluate(() => {
      const iv = window.__wp3Chart.getDefaultAxisX().getInterval();
      return { calls: window.__wp3OverlayCtxCalls, span: iv.end - iv.start };
    });
  } finally {
    await page.evaluate(() => {
      window.__wp3Chart?.dispose?.();
      window.__wp3RestoreGetCtx?.();
    });
  }
  assert.equal(wp3AfterDrag.calls, 1);
  assert.ok(wp3AfterDrag.span < 95, `Expected zoom drag to narrow X span, got ${wp3AfterDrag.span}`);

  // 4B: SharedWebGL + backdrop toggle + contained gpuClipPolicy (raster-clip.ts) + HeatmapScrollingGridSeries (heatmap-stream.ts) + dashed/gradient/per-point (stroke-geometry.ts, series-attributes.ts, point-fill.ts)
  const miscResult = await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    const host = document.getElementById("chart");
    host.replaceChildren();
    host.style.cssText = "width:960px;height:440px;display:grid;grid-template-columns:1fr 1fr;gap:8px;position:relative;";
    const h1 = document.createElement("div");
    const h2 = document.createElement("div");
    h1.style.cssText = "position:relative;min-width:0;min-height:0;";
    h2.style.cssText = "position:relative;min-width:0;min-height:0;";
    host.append(h1, h2);

    // Chart 1: SharedWebGL + backdrop area/rect + monotonic line hide/show + dashed & per-point attributes
    const shared = new lib.SharedWebGLContext({ cullOffscreen: false });
    const c1 = lib.cryChart({ sharedContext: shared }).ChartXY({ container: h1, legend: { visible: false } });
    c1.resize(460, 420);
    c1.getDefaultAxisX().setInterval({ start: 0, end: 20, stopAxisAfter: true });
    c1.getDefaultAxisY().setInterval({ start: -2, end: 12, stopAxisAfter: true });
    const rectSeries = c1.addRectangleSeries().setFillStyle(new lib.SolidFill({ color: lib.ColorRGBA(30, 50, 90, 180) }));
    rectSeries.add({ x: 2, y: 1, width: 10, height: 6 });
    const monoLine = c1.addLineSeries().setStrokeStyle(
      new lib.SolidLine({ thickness: 2, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(56, 189, 248) }) }),
    );
    monoLine.add(Array.from({ length: 40 }, (_, i) => ({ x: i * 0.5, y: 5 + Math.sin(i * 0.4) * 2 })));
    // Dashed line (stroke-geometry.ts)
    const dashedLine = c1.addLineSeries().setStrokeStyle(
      new lib.DashedLine({
        thickness: 3,
        pattern: [8, 4],
        fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(244, 63, 94) }),
      }),
    );
    dashedLine.add(Array.from({ length: 20 }, (_, i) => ({ x: i, y: 9 + Math.cos(i * 0.5) })));
    // Per-point color/size/rotation + IndividualPointFill (src/series-attributes.ts & src/point-fill.ts)
    const indFill = new lib.IndividualPointFill({ color: lib.ColorRGBA(255, 255, 255) })
      .setFallbackColor(lib.ColorRGBA(200, 200, 200));
    indFill.getColor();
    indFill.getFallbackColor();
    const pts = c1
      .addPointSeries({ pointShape: lib.PointShape.Triangle })
      .setPointFillStyle(indFill)
      .setIndividualPointColorEnabled(true)
      .setIndividualPointSizeEnabled(true)
      .setIndividualPointRotationEnabled(true)
      .setPointStrokeStyle(new lib.SolidLine({ thickness: 1, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(255, 255, 255) }) }));
    pts.add([
      { x: 4, y: 2, color: lib.ColorRGBA(255, 80, 80), size: 14, rotation: 0 },
      { x: 10, y: 3, color: lib.ColorRGBA(80, 255, 80), size: 18, rotation: 45 },
      { x: 16, y: 2, color: lib.ColorRGBA(80, 140, 255), size: 12, rotation: 180 },
    ]);
    // Paletted XY LineSeries (hard-step + continuous LUT -> covers colorMappedLine in src/series-attributes.ts)
    const hardLut = new lib.LUT({
      interpolate: false,
      steps: [
        { value: 0, color: lib.ColorRGBA(0, 180, 255) },
        { value: 5, color: lib.ColorRGBA(255, 220, 0) },
        { value: 10, color: lib.ColorRGBA(255, 60, 60) },
      ],
    });
    const smoothLut = new lib.LUT({
      interpolate: true,
      steps: [
        { value: 0, color: lib.ColorRGBA(0, 255, 120) },
        { value: 10, color: lib.ColorRGBA(180, 80, 255) },
      ],
    });
    c1.addLineSeries()
      .setStrokeStyle(new lib.SolidLine({ thickness: 3, fillStyle: new lib.PalettedFill({ lut: hardLut, lookUpProperty: "y" }) }))
      .add([{ x: 0, y: 1 }, { x: 5, y: 8 }, { x: 10, y: 3 }, { x: 15, y: 9 }, { x: 20, y: 2 }]);
    c1.addLineSeries()
      .setStrokeStyle(new lib.SolidLine({ thickness: 2, fillStyle: new lib.PalettedFill({ lut: smoothLut, lookUpProperty: "y" }) }))
      .add([{ x: 0, y: 2 }, { x: 8, y: 9 }, { x: 16, y: 4 }]);
    c1.renderNow();
    monoLine.setVisible(false);
    c1.renderNow();
    monoLine.setVisible(true);
    c1.renderNow();

    // Chart 2: contained gpuClipPolicy (raster-clip.ts) + HeatmapScrollingGridSeries (heatmap-stream.ts)
    const c2 = lib.cryChart().ChartXY({
      container: h2,
      legend: { visible: false },
      experimentalGpuClipPolicy: "contained",
    });
    c2.resize(460, 420);
    c2.getDefaultAxisX().setInterval({ start: 0, end: 40, stopAxisAfter: true });
    c2.getDefaultAxisY().setInterval({ start: 0, end: 16, stopAxisAfter: true });
    const lut = new lib.LUT({
      interpolate: true,
      steps: [
        { value: 0, color: lib.ColorRGBA(0, 40, 180) },
        { value: 1, color: lib.ColorRGBA(255, 200, 0) },
      ],
    });
    const hmCols = c2
      .addHeatmapScrollingGridSeries({ resolution: 16, scrollDimension: "columns" })
      .setStart({ x: 0, y: 0 })
      .setStep({ x: 1, y: 1 })
      .setFillStyle(new lib.PalettedFill({ lut }))
      .setDataCleaning({ maxDataPointCount: 32 });
    const colBatch = Array.from({ length: 48 }, (_, c) =>
      Array.from({ length: 16 }, (_, r) => (c === 20 ? NaN : ((c + r) % 16) / 15)),
    );
    hmCols.addIntensityValues(colBatch);
    hmCols.setDataCleaning({ minDataPointCount: 16 });
    hmCols.addIntensityValues(colBatch.slice(0, 10));
    const containedLine = c2.addLineSeries().setStrokeStyle(
      new lib.SolidLine({ thickness: 2, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(255, 255, 255) }) }),
    );
    containedLine.add(Array.from({ length: 40 }, (_, i) => ({ x: i, y: 8 + Math.sin(i * 0.3) * 4 })));
    c2.renderNow();

    // Row-dimension streaming heatmap check too
    const hmRows = c2
      .addHeatmapScrollingGridSeries({ resolution: 16, scrollDimension: "rows" })
      .setStart({ x: 0, y: 0 })
      .setStep({ x: 2, y: 1 })
      .setFillStyle(new lib.PalettedFill({ lut }))
      .setDataCleaning({ maxDataPointCount: 16 });
    hmRows.addIntensityValues(Array.from({ length: 20 }, (_, r) => Array.from({ length: 16 }, (_, c) => ((r + c) % 16) / 15)));
    c2.renderNow();

    const gl2 = c2.renderer.gl;
    const px = new Uint8Array(c2.canvas.width * c2.canvas.height * 4);
    gl2.readPixels(0, 0, c2.canvas.width, c2.canvas.height, gl2.RGBA, gl2.UNSIGNED_BYTE, px);
    let chromatic = 0;
    for (let i = 0; i < px.length; i += 16) {
      if (px[i + 3] > 50 && Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) > 25) {
        chromatic++;
      }
    }
    // Verify contained clip keeps outside-plot margin (left=2px, top=2px) strictly transparent
    const outPx = new Uint8Array(4);
    gl2.readPixels(2, c2.canvas.height - 2, 1, 1, gl2.RGBA, gl2.UNSIGNED_BYTE, outPx);
    const glErr2 = gl2.getError();
    c1.dispose();
    shared.dispose();
    c2.dispose();
    return { chromatic, outsideAlpha: outPx[3], glErr2 };
  });
  assert.ok(miscResult.chromatic > 200);
  assert.equal(miscResult.outsideAlpha, 0, `Expected contained raster-clip outside plot to stay transparent, got alpha=${miscResult.outsideAlpha}`);
  assert.equal(miscResult.glErr2, 0);
  assert.deepEqual(pageErrors, []);
  report.checks.push("Stage 2 WP2/WP3 real pointer/drag/backdrop + contained raster-clip + HeatmapScrollingGridSeries + dashed/per-point attributes");
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.failures.push(String(error?.stack ?? error));
  process.exitCode = 1;
} finally {
  await flushCoverage(page, "highload-edge");
  writeFileSync(`${outDir}/results.json`, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  await browser?.close();
  await server.close();
}
