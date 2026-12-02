import test from "node:test";
import assert from "node:assert/strict";
import {
  cryChart,
  DataSetXY,
  FontSettings,
  SharedWebGLContext,
} from "../src/index.js";
import { Axis } from "../src/axis.js";
import { drawAxisCanvas, getAxisTextMetricsCache } from "../src/axis-canvas.js";
import { DataRenderer } from "../src/render.js";
import { sharedContextCore } from "../src/shared-webgl-context.js";
import type { DrawPacket } from "../src/contracts.js";
import { createFakeWebGLCanvas } from "./helpers/fake-shared-webgl.js";

function monotonicLinePacket(id: number, count = 4, revision = 1): DrawPacket {
  const positions = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    positions[i * 2] = i;
    positions[i * 2 + 1] = Math.sin(i);
  }
  return {
    id,
    revision,
    positions,
    count,
    dimensions: 2,
    mode: "line",
    strictlyMonotonicX: true,
    color: [0.2, 0.8, 0.6, 1],
    thickness: 2,
    pointSize: 0,
    origin: { x: 0, y: 0, z: 0 },
    domain: { x: { start: 0, end: count - 1 }, y: { start: -1, end: 1 } },
  };
}

function pointPacket(id: number): DrawPacket {
  return {
    id,
    revision: 1,
    positions: new Float32Array([0, 0, 1, 1]),
    count: 2,
    dimensions: 2,
    mode: "points",
    color: [1, 0.4, 0.2, 1],
    thickness: 1,
    pointSize: 4,
    origin: { x: 0, y: 0, z: 0 },
    domain: { x: { start: 0, end: 1 }, y: { start: 0, end: 1 } },
  };
}

const plotRect = { left: 10, top: 10, width: 200, height: 100 };

test("WP1: shared WebGL2 monotonic line draws avoid getParameter and isEnabled IPCs for both non-union and union renderers", () => {
  const sharedFake = createFakeWebGLCanvas();
  const dataNonUnion = createFakeWebGLCanvas();
  const dataUnion = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });
  const core = sharedContextCore(sharedContext);

  const nonUnion = new DataRenderer(dataNonUnion.canvas, { sharedContext });
  const dataUnionShared = createFakeWebGLCanvas();
  const unionShared = new DataRenderer(dataUnionShared.canvas, {
    sharedContext,
    lineCoverageUnion: true,
    ownedCoverageFrame: false,
  });
  const unionOwned = new DataRenderer(dataUnion.canvas, {
    sharedContext,
    lineCoverageUnion: true,
    ownedCoverageFrame: true,
  });

  const gl = sharedFake.getGL() as any;
  let getParameterCalls = 0;
  let isEnabledCalls = 0;
  const origGetParameter = gl.getParameter.bind(gl);
  const origIsEnabled = gl.isEnabled.bind(gl);
  gl.getParameter = (...args: any[]) => {
    getParameterCalls++;
    return origGetParameter(...args);
  };
  gl.isEnabled = (...args: any[]) => {
    isEnabledCalls++;
    return origIsEnabled(...args);
  };

  // Warm up lazy coverage pipeline shader compilation and scratch texture allocation on first frame.
  for (const renderer of [nonUnion, unionShared, unionOwned]) {
    assert.equal(core.beginChartDraw(220, 120), true);
    renderer.render([monotonicLinePacket(1), monotonicLinePacket(2)], plotRect, 1);
    core.present(null, 220, 120);
  }

  getParameterCalls = 0;
  isEnabledCalls = 0;

  // Steady-state non-union shared draw: zero synchronous GL state queries.
  assert.equal(core.beginChartDraw(220, 120), true);
  nonUnion.render([monotonicLinePacket(1), monotonicLinePacket(2)], plotRect, 1);
  core.present(null, 220, 120);

  assert.equal(getParameterCalls, 0);
  assert.equal(isEnabledCalls, 0);
  const covStats = (nonUnion as any).lineStrip?.getCoverageStats();
  assert.ok(covStats);
  assert.equal(covStats!.stateCaptures, 0);
  assert.equal(covStats!.knownFrameBaselines, 1);

  // Steady-state union shared (non-owned) draw: zero synchronous GL state queries.
  assert.equal(core.beginChartDraw(220, 120), true);
  unionShared.render([monotonicLinePacket(3), monotonicLinePacket(4)], plotRect, 1);
  core.present(null, 220, 120);
  assert.equal(getParameterCalls, 0);
  assert.equal(isEnabledCalls, 0);

  // Interleaving union owned draw keeps state clean with zero queries.
  assert.equal(core.beginChartDraw(220, 120), true);
  unionOwned.render([monotonicLinePacket(5), monotonicLinePacket(6)], plotRect, 1);
  core.present(null, 220, 120);
  assert.equal(getParameterCalls, 0);
  assert.equal(isEnabledCalls, 0);

  // A second draw in the same chart frame (clear=false) or after acquire() must fall back to real saveState.
  assert.equal(core.beginChartDraw(220, 120), true);
  nonUnion.render([monotonicLinePacket(1)], plotRect, 1);
  assert.equal(getParameterCalls, 0);
  nonUnion.render([monotonicLinePacket(2)], plotRect, 1, { clear: false });
  assert.ok(getParameterCalls > 0);
  core.present(null, 220, 120);

  getParameterCalls = 0;
  assert.equal(core.beginChartDraw(220, 120), true);
  core.acquire();
  nonUnion.render([monotonicLinePacket(1)], plotRect, 1);
  assert.ok(getParameterCalls > 0);
  core.present(null, 220, 120);

  // Mixed pipeline draw (line + points) followed by next clean shared frame stays valid.
  assert.equal(core.beginChartDraw(220, 120), true);
  nonUnion.render([monotonicLinePacket(1), pointPacket(99)], plotRect, 1);
  core.present(null, 220, 120);

  getParameterCalls = 0;
  isEnabledCalls = 0;
  assert.equal(core.beginChartDraw(220, 120), true);
  nonUnion.render([monotonicLinePacket(1)], plotRect, 1);
  core.present(null, 220, 120);
  assert.equal(getParameterCalls, 0);
  assert.equal(isEnabledCalls, 0);

  // A clear=false draw consumes the clean baseline unconditionally so a subsequent
  // clear=true draw in the same frame cannot reuse a stale clean flag.
  getParameterCalls = 0;
  assert.equal(core.beginChartDraw(220, 120), true);
  nonUnion.render([monotonicLinePacket(1)], plotRect, 1, { clear: false });
  assert.ok(getParameterCalls > 0);
  getParameterCalls = 0;
  nonUnion.render([monotonicLinePacket(2)], plotRect, 1, { clear: true });
  assert.ok(getParameterCalls > 0);
  core.present(null, 220, 120);

  // After a known shared frame, verify restored GL state via recorded GL commands (VAO=null, blend & scissor enabled).
  const callsBeforeKnown = gl.calls.length;
  assert.equal(core.beginChartDraw(220, 120), true);
  nonUnion.render([monotonicLinePacket(1)], plotRect, 1);
  const frameCalls = gl.calls.slice(callsBeforeKnown);
  const lastVaoCall = [...frameCalls].reverse().find((c) => c.name === "bindVertexArray");
  assert.deepEqual(lastVaoCall?.args, [null]);
  const lastScissorToggle = [...frameCalls]
    .reverse()
    .find((c) => (c.name === "enable" || c.name === "disable") && c.args[0] === gl.SCISSOR_TEST);
  assert.equal(lastScissorToggle?.name, "enable");
  const lastBlendToggle = [...frameCalls]
    .reverse()
    .find((c) => (c.name === "enable" || c.name === "disable") && c.args[0] === gl.BLEND);
  assert.equal(lastBlendToggle?.name, "enable");
  core.present(null, 220, 120);

  // Context lost & restored resets baseline cleanly and next frame succeeds with zero queries.
  gl.lost = true;
  sharedFake.canvas.dispatchEvent(new Event("webglcontextlost"));
  gl.lost = false;
  sharedFake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(core.beginChartDraw(220, 120), true);
  nonUnion.render([monotonicLinePacket(1, 4, 2)], plotRect, 1);
  core.present(null, 220, 120);
  getParameterCalls = 0;
  isEnabledCalls = 0;
  const callsBeforeRestored = gl.calls.length;
  assert.equal(core.beginChartDraw(220, 120), true);
  nonUnion.render([monotonicLinePacket(1, 4, 3)], plotRect, 1);
  core.present(null, 220, 120);
  assert.equal(getParameterCalls, 0);
  assert.equal(isEnabledCalls, 0);
  const restoredCalls = gl.calls.slice(callsBeforeRestored);
  assert.deepEqual([...restoredCalls].reverse().find((c) => c.name === "bindVertexArray")?.args, [null]);

  nonUnion.dispose();
  unionShared.dispose();
  unionOwned.dispose();
  sharedContext.dispose();
});

test("WP2: drawAxisCanvas reuses bounded per-context text metrics cache across frames", () => {
  const host = {
    invalidate() {},
    getPlotRect: () => ({ left: 60, top: 20, width: 400, height: 240 }),
    getPlotLength: (dir: "x" | "y") => (dir === "x" ? 400 : 240),
  } as any;
  const x = new Axis(host, "x").setInterval({ start: 0, end: 100 }).setTitle("Frequency (Hz)");
  const y = new Axis(host, "y").setInterval({ start: -80, end: 20 }).setTitle("Level (dB)");
  const yRight = new Axis(host, "y", { opposite: true }).setInterval({ start: -80, end: 20 }).setTitle("Right");
  x.tickStrategy.major.setLabelFont(new FontSettings({ size: 12 }));
  y.tickStrategy.major.setLabelFont(new FontSettings({ size: 12 }));
  yRight.tickStrategy.major.setLabelFont(new FontSettings({ size: 12 }));

  const fontListeners = new Set<() => void>();
  const prevDocument = (globalThis as any).document;
  (globalThis as any).document = {
    fonts: {
      addEventListener(type: string, cb: () => void) {
        if (type === "loadingdone") fontListeners.add(cb);
      },
    },
  };

  let measureCalls = 0;
  let shouldThrow = false;
  const ctx = {
    font: "12px sans-serif",
    textBaseline: "alphabetic",
    textAlign: "left",
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 1,
    save() {},
    restore() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    setLineDash() {},
    fillRect() {},
    fillText() {},
    translate() {},
    rotate() {},
    measureText(text: string) {
      if (shouldThrow) throw new Error("measureText failure");
      measureCalls++;
      return {
        width: text.length * 7,
        actualBoundingBoxAscent: 9,
        actualBoundingBoxDescent: 3,
        actualBoundingBoxLeft: this.textAlign === "right" ? text.length * 7 : text.length * 3.5,
        actualBoundingBoxRight: this.textAlign === "right" ? 0 : text.length * 3.5,
      };
    },
  } as unknown as CanvasRenderingContext2D;

  try {
    // Draw both left (right-aligned) and right (left-aligned) Y axes with identical labels to verify textAlign isolation.
    const opts = { plot: { left: 60, top: 20, width: 400, height: 240 }, axesX: [x], axesY: [y, yRight] };
    drawAxisCanvas(ctx, opts);
    const firstFrameCalls = measureCalls;
    assert.ok(firstFrameCalls > 0);

    // Subsequent identical frame hits persistent bounded cache: zero new measureText calls.
    drawAxisCanvas(ctx, opts);
    assert.equal(measureCalls, firstFrameCalls);

    const cache = getAxisTextMetricsCache(ctx)!;
    // Left Y axis ('right' align) and right Y axis ('left' align) have isolated cache keys for the same label.
    const keysForZero = [...cache.keys()].filter((k) => k.endsWith("\x000"));
    assert.ok(keysForZero.some((k) => k.includes("\x00left\x00")));
    assert.ok(keysForZero.some((k) => k.includes("\x00right\x00")));

    // document.fonts 'loadingdone' bumps epoch and invalidates cached entries.
    assert.ok(fontListeners.size >= 1);
    for (const cb of fontListeners) cb();
    drawAxisCanvas(ctx, opts);
    assert.ok(measureCalls > firstFrameCalls);

    // Exceptions from measureText propagate without poisoning the cache.
    shouldThrow = true;
    const xErr = new Axis(host, "x").setInterval({ start: 900, end: 1000 });
    assert.throws(() => drawAxisCanvas(ctx, { plot: opts.plot, axesX: [xErr], axesY: [] }), /measureText failure/);
    shouldThrow = false;

    // Cache respects 1024 upper bound under real drawAxisCanvas calls with distinct tick intervals.
    for (let step = 0; step < 180; step++) {
      x.setInterval({ start: step * 1000, end: step * 1000 + 100 });
      drawAxisCanvas(ctx, { plot: opts.plot, axesX: [x], axesY: [] });
      assert.ok(getAxisTextMetricsCache(ctx)!.size <= 1024);
    }
  } finally {
    (globalThis as any).document = prevDocument;
  }
});

function oracleRange(values: ArrayLike<number>, min: number, max: number): [number, number] {
  let from = values.length;
  let to = values.length;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (v >= min && v <= max) {
      from = Math.min(from, i);
      to = i + 1;
    }
  }
  return [from, to];
}

test("WP3: findRange binary search matches brute-force oracle across affine runs, dense wrapped rings, paged storage, duplicates, and non-monotonic fallbacks", () => {
  // 1. Multi-batch affine auto-X runs with ring wrap (like 60s Record Waveform).
  const runsSet = new DataSetXY({
    schema: {
      x: { storage: Float64Array, auto: true, pattern: "progressive" },
      y: { storage: Float64Array },
    },
  }).setMaxSampleCount(250);
  for (let b = 0; b < 40; b++) {
    runsSet.appendSamples({ y: Float64Array.from({ length: 10 }, (_, i) => b * 10 + i) }, { start: b * 10, step: 1 });
  }
  const fullRuns = runsSet.readBack();
  for (const [a, b] of [[-10, 0], [149, 150], [150, 150], [175, 223], [399, 450], [500, 600], [200, 200.5]]) {
    const got = runsSet.readBack({ onlyInRange: { key: "x", start: a, end: b } });
    const [from, to] = oracleRange(fullRuns.data.x!, Math.min(a, b), Math.max(a, b));
    assert.deepEqual(Array.from(got.data.x!), Array.from(fullRuns.data.x!.slice(from, to)));
    assert.equal(got.iSampleFirst, fullRuns.iSampleFirst + from);
  }

  // Non-monotonic jump across affine runs falls back safely.
  const jumpRuns = new DataSetXY({
    schema: { x: { storage: Float64Array, auto: true }, y: { storage: Float64Array } },
  });
  jumpRuns.appendSamples({ y: [1, 2, 3, 4] }, { start: 100, step: 1 });
  jumpRuns.appendSamples({ y: [5, 6, 7, 8] }, { start: 10, step: 1 });
  const jumpFull = jumpRuns.readBack();
  for (const [a, b] of [[11, 102], [12, 13], [101, 103]]) {
    const got = jumpRuns.readBack({ onlyInRange: { key: "x", start: a, end: b } });
    const [from, to] = oracleRange(jumpFull.data.x!, a, b);
    assert.deepEqual(Array.from(got.data.x!), Array.from(jumpFull.data.x!.slice(from, to)));
  }

  // 2. Dense wrapped ring with duplicates and non-monotonic fallback.
  const dense = new DataSetXY({
    schema: { x: { storage: Float64Array }, y: { storage: Float64Array } },
  }).setMaxSampleCount(12);
  dense.appendSamples({ x: [1, 2, 2, 3, 4, 5, 6, 7], y: [0, 0, 0, 0, 0, 0, 0, 0] });
  dense.appendSamples({ x: [8, 9, 9, 9, 10, 11, 12, 13], y: [0, 0, 0, 0, 0, 0, 0, 0] });
  const denseFull = dense.readBack();
  for (const [a, b] of [[0, 3], [4, 4], [9, 9], [8.5, 11.5], [13, 20], [14, 20]]) {
    const got = dense.readBack({ onlyInRange: { key: "x", start: a, end: b } });
    const [from, to] = oracleRange(denseFull.data.x!, a, b);
    assert.deepEqual(Array.from(got.data.x!), Array.from(denseFull.data.x!.slice(from, to)));
  }

  // 3. Paged column across page boundaries + ±Infinity fallback.
  const paged = new DataSetXY({
    schema: { x: { storage: Float64Array }, y: { storage: Float64Array } },
    columnStorage: { mode: "paged", pageSize: 8 },
  }).setMaxSampleCount(30);
  for (let b = 0; b < 6; b++) {
    const xs = Float64Array.from({ length: 7 }, (_, i) => b * 7 + i);
    paged.appendSamples({ x: xs, y: xs });
  }
  const pagedFull = paged.readBack();
  for (const [a, b] of [[0, 11], [12, 12], [15, 24], [24, 32], [40, 41], [42, 50]]) {
    const got = paged.readBack({ onlyInRange: { key: "x", start: a, end: b } });
    const [from, to] = oracleRange(pagedFull.data.x!, a, b);
    assert.deepEqual(Array.from(got.data.x!), Array.from(pagedFull.data.x!.slice(from, to)));
  }

  // Appending Infinity degrades monotonicity and still matches brute-force oracle.
  paged.appendSamples({ x: [Infinity], y: [1] });
  const infFull = paged.readBack();
  const infGot = paged.readBack({ onlyInRange: { key: "x", start: 20, end: Infinity } });
  const [infFrom, infTo] = oracleRange(infFull.data.x!, 20, Infinity);
  assert.deepEqual(Array.from(infGot.data.x!), Array.from(infFull.data.x!.slice(infFrom, infTo)));

  // 4. Seeded random oracle across affine runs (duplicates, -0, multi-run boundaries, post-materialize).
  let seed = 0x51a7b3c9;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const randRuns = new DataSetXY({
    schema: { x: { storage: Float64Array, auto: true, pattern: "progressive" }, y: { storage: Float64Array } },
  }).setMaxSampleCount(120);
  // Multi-run including -0 and boundary duplicates.
  randRuns.appendSamples({ y: [1, 2, 3, 4] }, { start: -2, step: 1 });
  randRuns.appendSamples({ y: [5, 6, 7, 8] }, { start: -0, step: 0.5 });
  for (let b = 0; b < 25; b++) {
    randRuns.appendSamples({ y: Float64Array.from({ length: 7 }, (_, i) => i) }, { start: 2 + b * 6, step: 0.75 });
  }
  const randFull = randRuns.readBack();
  for (let q = 0; q < 50; q++) {
    const a = -5 + nextRand() * 170;
    const b = -5 + nextRand() * 170;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const got = randRuns.readBack({ onlyInRange: { key: "x", start: lo, end: hi } });
    const [from, to] = oracleRange(randFull.data.x!, lo, hi);
    assert.deepEqual(Array.from(got.data.x!), Array.from(randFull.data.x!.slice(from, to)));
    assert.equal(got.iSampleFirst, randFull.iSampleFirst + from);
  }
  // Post-materialize dense fallback produces identical ranges.
  randRuns.getColumnSlices("x");
  for (let q = 0; q < 20; q++) {
    const lo = 40 + q * 3.5;
    const hi = lo + 12.25;
    const got = randRuns.readBack({ onlyInRange: { key: "x", start: lo, end: hi } });
    const [from, to] = oracleRange(randFull.data.x!, lo, hi);
    assert.deepEqual(Array.from(got.data.x!), Array.from(randFull.data.x!.slice(from, to)));
  }
});

test("WP4: SeriesOptions.columnStorage enables PagedColumns with copy-on-write page sharing for identical yValues/renderYValues", () => {
  const engine = cryChart();
  const chart = engine.ChartXY({ renderer: "canvas2d" });
  const series = chart
    .addLineSeries({
      includesNaN: true,
      schema: {
        xValues: { storage: Float64Array, auto: true, pattern: "progressive" },
        yValues: { storage: Float64Array, pattern: null },
        renderYValues: { storage: Float64Array, pattern: null },
      },
      columnStorage: { mode: "paged", pageSize: 1024 },
    })
    .setDataMapping({ x: "xValues", y: "renderYValues" })
    .setMaxSampleCount(8192);

  const batch1 = Float64Array.from({ length: 2048 }, (_, i) => Math.sin(i * 0.01));
  series.appendSamples({ yValues: batch1, renderYValues: batch1 }, { start: 0, step: 1 });

  const ds = series.getDataSet();
  const stats1 = ds.getStorageStats();
  assert.equal(stats1.pagedColumnCount, 2);
  assert.equal(stats1.pagedPromotionCount, 0);
  // Two Float64 columns share the exact same physical pages.
  assert.equal(stats1.pagedUniqueBytes * 2, stats1.pagedLogicalPageBytes);
  const pagedStats1 = (ds as any).paged?.getStorageStats?.();
  assert.ok(pagedStats1);
  assert.ok(pagedStats1.identityInputMatches > 0);
  assert.ok(pagedStats1.sharedPageCount > 0);

  // Batch containing Infinity splits only the affected page, keeping raw yValues exact.
  const infRaw = new Float64Array(1024);
  const infRender = new Float64Array(1024);
  infRaw[10] = Infinity;
  infRender[10] = NaN;
  series.appendSamples({ yValues: infRaw, renderYValues: infRender }, { start: 2048, step: 1 });

  // Subsequent finite page resumes sharing.
  const batch3 = Float64Array.from({ length: 2048 }, (_, i) => i * 0.5);
  series.appendSamples({ yValues: batch3, renderYValues: batch3 }, { start: 3072, step: 1 });

  const stats2 = series.getDataSet().getStorageStats();
  assert.equal(stats2.pagedPromotionCount, 0);
  assert.ok(stats2.pagedUniqueBytes < stats2.pagedLogicalPageBytes);

  const rb = series.getDataSet().readBack();
  assert.equal(rb.data.yValues![2058], Infinity);
  assert.ok(Number.isNaN(rb.data.renderYValues![2058]));
  assert.equal(rb.data.yValues![3072], 0);
  assert.equal(rb.data.renderYValues![3072], 0);

  engine.dispose();
});
