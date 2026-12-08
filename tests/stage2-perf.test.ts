import test from "node:test";
import assert from "node:assert/strict";
import { ChartXY } from "../src/chart.js";
import { DataSetXY } from "../src/core/data.js";
import { DataRenderer } from "../src/render.js";
import { LineStripRenderer } from "../src/render-line-strip.js";
import { projectXYRuns } from "../src/data-runs.js";
import {
  isDenseStreamingLineWindow,
  isDenseStreamingLineViewport,
} from "../src/streaming-line-policy.js";
import { SolidFill, SolidLine, ColorRGBA } from "../src/core/styles.js";
import type { DrawPacket } from "../src/contracts.js";
import { chartDocument } from "./helpers/chart-document.js";

class CompactRecordingGL {
  [key: string]: any;
  drawingBufferWidth = 1000;
  drawingBufferHeight = 600;
  identity = 0;
  enabled = new Set<number>();
  parameters = new Map<number, any>();
  textures = new Map<number, any>();
  samplers = new Map<number, any>();
  deleted = new Set<any>();
  uploads: { buffer: any; offset: number; bytes: number; values: number[] }[] = [];
  constructor() {
    const names =
      "VERTEX_SHADER FRAGMENT_SHADER COMPILE_STATUS LINK_STATUS DRAW_FRAMEBUFFER READ_FRAMEBUFFER DRAW_FRAMEBUFFER_BINDING READ_FRAMEBUFFER_BINDING VIEWPORT SCISSOR_BOX COLOR_CLEAR_VALUE COLOR_WRITEMASK CURRENT_PROGRAM VERTEX_ARRAY_BINDING ARRAY_BUFFER_BINDING ACTIVE_TEXTURE TEXTURE_BINDING_2D SAMPLER_BINDING SCISSOR_TEST BLEND DEPTH_TEST STENCIL_TEST CULL_FACE RASTERIZER_DISCARD SAMPLE_ALPHA_TO_COVERAGE SAMPLE_COVERAGE DITHER BLEND_SRC_RGB BLEND_SRC_ALPHA BLEND_DST_RGB BLEND_DST_ALPHA BLEND_EQUATION_RGB BLEND_EQUATION_ALPHA TEXTURE0 TEXTURE_2D COLOR_ATTACHMENT0 FRAMEBUFFER_COMPLETE MAX_TEXTURE_SIZE TEXTURE_MIN_FILTER TEXTURE_MAG_FILTER TEXTURE_WRAP_S TEXTURE_WRAP_T NEAREST CLAMP_TO_EDGE R8 MAX ONE FUNC_ADD SRC_ALPHA ONE_MINUS_SRC_ALPHA ARRAY_BUFFER DYNAMIC_DRAW FLOAT TRIANGLE_STRIP COLOR_BUFFER_BIT POINTS".split(
        " ",
      );
    names.forEach((n, i) => (this[n] = i + 1));
    this.parameters.set(this.ACTIVE_TEXTURE, this.TEXTURE0);
    this.parameters.set(this.DRAW_FRAMEBUFFER_BINDING, null);
    this.parameters.set(this.READ_FRAMEBUFFER_BINDING, null);
    this.parameters.set(this.VIEWPORT, [0, 0, 1000, 600]);
    this.parameters.set(this.SCISSOR_BOX, [0, 0, 1000, 600]);
    this.parameters.set(this.COLOR_CLEAR_VALUE, [0, 0, 0, 0]);
    this.parameters.set(this.COLOR_WRITEMASK, [true, true, true, true]);
    for (const k of [
      this.CURRENT_PROGRAM,
      this.VERTEX_ARRAY_BINDING,
      this.ARRAY_BUFFER_BINDING,
    ])
      this.parameters.set(k, null);
    for (const k of [
      this.BLEND_SRC_RGB,
      this.BLEND_SRC_ALPHA,
      this.BLEND_DST_RGB,
      this.BLEND_DST_ALPHA,
      this.BLEND_EQUATION_RGB,
      this.BLEND_EQUATION_ALPHA,
    ])
      this.parameters.set(k, this.ONE);
    this.parameters.set(this.MAX_TEXTURE_SIZE, 4096);
    this.textures.set(this.TEXTURE0, null);
    this.samplers.set(0, null);
  }
  getParameter(k: number) {
    if (k === this.TEXTURE_BINDING_2D)
      return this.textures.get(this.parameters.get(this.ACTIVE_TEXTURE)) ?? null;
    if (k === this.SAMPLER_BINDING)
      return (
        this.samplers.get(this.parameters.get(this.ACTIVE_TEXTURE) - this.TEXTURE0) ??
        null
      );
    return this.parameters.get(k);
  }
  isEnabled(k: number) { return this.enabled.has(k); }
  enable(k: number) { this.enabled.add(k); }
  disable(k: number) { this.enabled.delete(k); }
  isContextLost() { return false; }
  make(type: string) { return { type, id: ++this.identity }; }
  createShader() { return this.make("shader"); }
  shaderSource() {}
  compileShader() {}
  getShaderParameter() { return true; }
  getShaderInfoLog() { return ""; }
  deleteShader(v: any) { this.deleted.add(v); }
  createProgram() { return this.make("program"); }
  attachShader() {}
  linkProgram() {}
  getProgramParameter() { return true; }
  getProgramInfoLog() { return ""; }
  deleteProgram(v: any) { this.deleted.add(v); }
  getAttribLocation() { return 0; }
  getUniformLocation(_p: any, name: string) { return name; }
  createVertexArray() { return this.make("vao"); }
  deleteVertexArray(v: any) { this.deleted.add(v); }
  bindVertexArray(v: any) { this.parameters.set(this.VERTEX_ARRAY_BINDING, v); }
  createFramebuffer() { return this.make("fbo"); }
  deleteFramebuffer(v: any) { this.deleted.add(v); }
  bindFramebuffer(t: number, v: any) {
    this.parameters.set(
      t === this.DRAW_FRAMEBUFFER
        ? this.DRAW_FRAMEBUFFER_BINDING
        : this.READ_FRAMEBUFFER_BINDING,
      v,
    );
  }
  framebufferTexture2D() {}
  checkFramebufferStatus() { return this.FRAMEBUFFER_COMPLETE; }
  createTexture() { return this.make("texture"); }
  deleteTexture(v: any) { this.deleted.add(v); }
  texParameteri() {}
  texStorage2D() {}
  activeTexture(v: number) { this.parameters.set(this.ACTIVE_TEXTURE, v); }
  bindTexture(_t: number, v: any) {
    this.textures.set(this.parameters.get(this.ACTIVE_TEXTURE), v);
  }
  bindSampler(u: number, v: any) { this.samplers.set(u, v); }
  createBuffer() { return this.make("buffer"); }
  deleteBuffer(v: any) { this.deleted.add(v); }
  bindBuffer(_t: number, v: any) { this.parameters.set(this.ARRAY_BUFFER_BINDING, v); }
  bufferData() {}
  bufferSubData(
    _t: number,
    offset: number,
    data: Float32Array,
    first = 0,
    count = data.length - first,
  ) {
    const slice = data.subarray(first, first + count);
    this.uploads.push({
      buffer: this.parameters.get(this.ARRAY_BUFFER_BINDING),
      offset,
      bytes: slice.byteLength,
      values: [...slice],
    });
  }
  enableVertexAttribArray() {}
  disableVertexAttribArray() {}
  vertexAttribDivisor() {}
  vertexAttribPointer() {}
  vertexAttrib2f() {}
  viewport(...v: number[]) { this.parameters.set(this.VIEWPORT, v); }
  scissor(...v: number[]) { this.parameters.set(this.SCISSOR_BOX, v); }
  clearColor(...v: number[]) { this.parameters.set(this.COLOR_CLEAR_VALUE, v); }
  colorMask(...v: boolean[]) { this.parameters.set(this.COLOR_WRITEMASK, v); }
  clear() {}
  blendEquationSeparate(a: number, b: number) {
    this.parameters.set(this.BLEND_EQUATION_RGB, a);
    this.parameters.set(this.BLEND_EQUATION_ALPHA, b);
  }
  blendFuncSeparate(a: number, b: number, c: number, d: number) {
    this.parameters.set(this.BLEND_SRC_RGB, a);
    this.parameters.set(this.BLEND_DST_RGB, b);
    this.parameters.set(this.BLEND_SRC_ALPHA, c);
    this.parameters.set(this.BLEND_DST_ALPHA, d);
  }
  useProgram(v: any) { this.parameters.set(this.CURRENT_PROGRAM, v); }
  uniform1f() {}
  uniform1i() {}
  uniform1fv() {}
  uniform2f() {}
  uniform4f() {}
  uniform4fv() {}
  drawArraysInstanced() {}
  drawArrays() {}
}

test("WP1: 192k bounded stream transitions growing -> full -> wrapped with round-trip hysteresis across 4K/DPR3", () => {
  assert.equal(isDenseStreamingLineWindow(100_000, 100_000, 800, 1), false);
  assert.equal(isDenseStreamingLineWindow(131_072, 192_000, 1200, 2), false);
  assert.equal(isDenseStreamingLineWindow(192_000, 192_000, 1920, 2), true);
  assert.equal(isDenseStreamingLineViewport(192_000, 1920, 2, false), true); // 50 samples/physPx >= 32
  assert.equal(isDenseStreamingLineViewport(192_000, 1280, 3, false), true); // 50 samples/physPx >= 32
  assert.equal(isDenseStreamingLineViewport(28_000, 1000, 1, false), false); // 28 < 32 enter
  assert.equal(isDenseStreamingLineViewport(28_000, 1000, 1, true), true); // 28 >= 24 stay active
  assert.equal(isDenseStreamingLineViewport(20_000, 1000, 1, true), false); // 20 < 24 exit

  const chart = new ChartXY({ defaultAxisX: { type: "linear-highPrecision" } });
  const base = 1_700_000_000_000;
  const step = 1000 / 192_000;
  const limit = 192_000;
  const data = new DataSetXY({
    schema: {
      x: { storage: Float64Array, pattern: "progressive", auto: true },
      y: { storage: Float64Array },
    },
  }).setMaxSampleCount(limit);
  try {
    const val = (i: number) => Math.sin(i * 0.017) * 1.2 + (i % 997 === 0 ? 1.8 : 0);
    // Growing phase (100k < 192k): stays on LineBlockCache, NOT display cache.
    data.appendSamples({ y: Float64Array.from({ length: 100_000 }, (_, i) => val(i)) }, { start: base, step });
    const series = chart.addLineSeries({ dataSet: data }).setStrokeStyle(
      new SolidLine({ thickness: 1.5, fillStyle: new SolidFill({ color: ColorRGBA(40, 180, 240) }) }),
    );
    const rect4k = { left: 0, top: 0, width: 1920, height: 400 };
    chart.getDefaultAxisX().setInterval({ start: base, end: base + 99_999 * step, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: -3, end: 3, stopAxisAfter: true });
    series.drawStreamingLinePackets(rect4k, rect4k, 2);
    assert.equal(series.getLineDisplayStats(), undefined, "growing 100k/192k must stay on LineBlockCache");

    // Full 192k phase at 1248xDPR2 (~77 samples/physPx) and 1920xDPR2 (50 samples/physPx): admits LineDisplayCache + arena.
    const rect1248 = { left: 0, top: 0, width: 1248, height: 400 };
    data.appendSamples({ y: Float64Array.from({ length: 92_000 }, (_, i) => val(100_000 + i)) }, { step });
    chart.getDefaultAxisX().setInterval({ start: base, end: base + (limit - 1) * step, stopAxisAfter: true });
    const full1248 = series.drawStreamingLinePackets(rect1248, rect1248, 2);
    assert.ok(series.getLineDisplayStats()?.arena, "full 192k at 1248xDPR2 must admit LineDisplayCache arena");
    assert.ok(full1248.length > 0 && full1248.every((p) => "arenaStorage" in p));
    const fullPackets = series.drawStreamingLinePackets(rect4k, rect4k, 2);
    assert.ok(series.getLineDisplayStats()?.arena, "full 192k at 1920xDPR2 must admit LineDisplayCache arena");
    assert.ok(fullPackets.length > 0 && fullPackets.every((p) => "arenaStorage" in p));

    // Wrapped ring append: retains exact raw F64 readback & solveNearest.
    data.appendSamples({ y: Float64Array.from({ length: 3840 }, (_, i) => val(limit + i)) }, { step });
    const firstIdx = data.getNextSampleIndex() - limit;
    chart.getDefaultAxisX().setInterval({ start: base + firstIdx * step, end: base + (firstIdx + limit - 1) * step, stopAxisAfter: true });
    series.drawStreamingLinePackets(rect4k, rect4k, 2);
    assert.ok(series.getLineDisplayStats()?.arena, "wrapped 192k remains on LineDisplayCache arena");
    const targetIdx = firstIdx + 50_000;
    const hit = series.solveNearest({ x: base + targetIdx * step, y: 0 });
    assert.equal(hit.x, base + targetIdx * step);
    assert.equal(hit.y, val(targetIdx));

    // Complete hysteresis round-trip on 1000px DPR=1:
    // 1) Enter at 40 samples/px (>=32) -> active
    const rect1k = { left: 0, top: 0, width: 1000, height: 300 };
    chart.getDefaultAxisX().setInterval({ start: base + firstIdx * step, end: base + (firstIdx + 40_000) * step, stopAxisAfter: true });
    const enterPackets = series.drawStreamingLinePackets(rect1k, rect1k, 1);
    const arenaIdBeforeHysteresis = (enterPackets[0] as any)?.arenaStorage?.id;
    assert.ok(series.getLineDisplayStats() && arenaIdBeforeHysteresis !== undefined, "40 samples/px must enter dense display");

    // 2) Stay active at 28 samples/px (between 24 and 32) without arena rebuild
    chart.getDefaultAxisX().setInterval({ start: base + firstIdx * step, end: base + (firstIdx + 28_000) * step, stopAxisAfter: true });
    const stayPackets = series.drawStreamingLinePackets(rect1k, rect1k, 1);
    assert.ok(series.getLineDisplayStats(), "28 samples/px while active must stay in dense display");
    assert.equal((stayPackets[0] as any)?.arenaStorage?.id, arenaIdBeforeHysteresis, "28 samples/px hysteresis band must keep same arena without rebuild");

    // 3) Exit at 20 samples/px (<24)
    chart.getDefaultAxisX().setInterval({ start: base + firstIdx * step, end: base + (firstIdx + 20_000) * step, stopAxisAfter: true });
    series.drawStreamingLinePackets(rect1k, rect1k, 1);
    assert.equal(series.getLineDisplayStats(), undefined, "20 samples/px must exit dense display");

    // 4) Return to 28 samples/px after exit -> MUST remain on block cache (has not crossed 32 enter threshold!)
    chart.getDefaultAxisX().setInterval({ start: base + firstIdx * step, end: base + (firstIdx + 28_000) * step, stopAxisAfter: true });
    series.drawStreamingLinePackets(rect1k, rect1k, 1);
    assert.equal(series.getLineDisplayStats(), undefined, "28 samples/px after exit must stay on block cache until >=32");
  } finally {
    chart.dispose();
    data.dispose();
  }
});

test("WP2: DataRenderer uploads compact 8-byte positions with 1-frame hidden-owner grace while direct LineStripRenderer stays backward-compatible", () => {
  const gl = new CompactRecordingGL();
  const canvas = Object.assign(new EventTarget(), {
    width: 1000,
    height: 600,
    getContext: (kind: string) => (kind === "webgl2" ? gl : null),
  }) as unknown as HTMLCanvasElement;
  const renderer = new DataRenderer(canvas, { renderer: "webgl2" });
  const rect = { left: 10, top: 10, width: 400, height: 200 };
  const makePacket = (over: Partial<DrawPacket> = {}): DrawPacket => ({
    id: 7,
    revision: 1,
    positions: new Float32Array([0, 0, 1, 1, 2, 0, 3, 1, 4, 0]),
    count: 5,
    dimensions: 2,
    mode: "line",
    color: [0.2, 0.8, 1, 1],
    thickness: 2,
    pointSize: 0,
    origin: { x: 0, y: 0, z: 0 },
    domain: { x: { start: 0, end: 4 }, y: { start: -1, end: 2 } },
    monotonicX: true,
    strictlyMonotonicX: true,
    ...over,
  });
  try {
    // Frame 1: ordinary monotonic line uploads exact 8 bytes/vertex (40 bytes, NOT 112 bytes pair-expanded).
    const p1 = makePacket();
    renderer.render([p1], rect, 1, { clear: false });
    assert.equal(gl.uploads.length, 1);
    assert.equal(gl.uploads[0]!.bytes, 40);
    assert.deepEqual(gl.uploads[0]!.values, [...p1.positions]);
    const buf = gl.uploads[0]!.buffer;

    // Frame 2: unchanged revision still stamps experimentalLastUsed before early return.
    renderer.render([p1], rect, 1, { clear: false });
    assert.equal(gl.uploads.length, 1);

    // Frame 3: series hidden (absent from packets, present in experimentalHiddenLineOwners) -> buffer retained for 1 grace frame!
    renderer.render([], rect, 1, { clear: false, experimentalHiddenLineOwners: new Set([7]) });
    assert.equal(gl.deleted.has(buf), false, "hidden owner VBO must survive 1 grace frame even after unchanged revision frame");

    // Frame 4: still hidden on next frame -> buffer released cleanly.
    renderer.render([], rect, 1, { clear: false, experimentalHiddenLineOwners: new Set([7]) });
    assert.equal(gl.deleted.has(buf), true, "hidden owner VBO must be deleted after grace frame expires");

    // Frame 5: incremental tail append uploads only new 8-byte tail at offset 40.
    renderer.render([p1], rect, 1, { clear: false });
    const uploadsBeforeAppend = gl.uploads.length;
    const p2 = makePacket({
      revision: 2,
      previousRevision: 1,
      updateFrom: 5,
      count: 6,
      positions: new Float32Array([0, 0, 1, 1, 2, 0, 3, 1, 4, 0, 5, 1]),
    });
    renderer.render([p2], rect, 1, { clear: false });
    assert.equal(gl.uploads.length, uploadsBeforeAppend + 1);
    assert.equal(gl.uploads.at(-1)!.offset, 40);
    assert.equal(gl.uploads.at(-1)!.bytes, 8);

    // Frame 6: restoreContext clears hidden-owner grace state cleanly before rebuilding.
    const cov = (renderer as any).lineStrip.coverage;
    assert.ok(cov.buffers.has(7));
    renderer.render([], rect, 1, { clear: false, experimentalHiddenLineOwners: new Set([7]) });
    assert.ok(cov.buffers.has(7), "grace active before restoreContext");
    (renderer as any).lineStrip.restoreContext();
    assert.equal(cov.buffers.size, 0, "restoreContext must clear retained buffers and grace state");
    assert.equal(cov.experimentalAliveOwners, undefined);
  } finally {
    renderer.dispose();
  }
  assert.equal((renderer as any).lineStrip.coverage.experimentalAliveOwners, undefined, "dispose must clear grace state");

  // Direct LineStripRenderer without compactPositions keeps legacy 16-byte duplicated layout.
  const legacyGL = new CompactRecordingGL();
  const strip = new LineStripRenderer(legacyGL as unknown as WebGL2RenderingContext);
  try {
    strip.beginFrame();
    strip.draw(makePacket(), rect, 1);
    strip.endFrame();
    assert.equal(legacyGL.uploads[0]!.bytes, 112);
  } finally {
    strip.dispose();
  }
});

test("WP3: idle ChartXY lazily defers overlay getContext(2d), still draws underlay axes, and handles hover/leave/resize/null/structuredCursor", (t) => {
  const { host } = chartDocument(t);
  let overlayGetContextCalls = 0;
  const origCreate = document.createElement.bind(document);
  let overlayNode: any;
  let createdCanvases = 0;
  (document as any).createElement = (tag: string) => {
    const el = origCreate(tag);
    if (tag === "canvas") {
      createdCanvases++;
      // 3rd canvas in Chart constructor is overlay (underlay=1, data=2, overlay=3).
      if (createdCanvases === 3) {
        overlayNode = el;
        const origGetCtx = el.getContext.bind(el);
        el.getContext = (kind: string) => {
          if (kind === "2d") overlayGetContextCalls++;
          return origGetCtx(kind);
        };
      }
    }
    return el;
  };

  const chart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: false } });
  try {
    chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: -1, end: 1, stopAxisAfter: true });
    const line = chart.addLineSeries();
    line.add([{ x: 0, y: 0 }, { x: 10, y: 1 }]);

    // Frame 1: overlay.getContext("2d") MUST NOT be called, yet underlay MUST draw axes (stroke + fillText).
    chart.renderNow();
    assert.equal(overlayGetContextCalls, 0, "idle XY chart must not acquire overlay 2D context on Frame 1");
    const underlay = chart.underlay as any;
    assert.ok(underlay.drawing.of("stroke").length > 0, "idle XY chart must draw axis strokes onto underlay");
    assert.ok(underlay.drawing.of("fillText").length > 0, "idle XY chart must draw axis labels onto underlay");
    assert.equal(overlayNode.drawing.of("clearRect").length, 0);

    // Pure data update + resize + contextrestored on untouched overlay: still 0 overlay getContext calls!
    line.appendSamples({ x: [5], y: [0.5] });
    chart.renderNow();
    chart.resize(700, 420);
    chart.renderNow();
    for (const fn of overlayNode.listeners.get("contextrestored") ?? []) fn({} as Event);
    chart.renderNow();
    assert.equal(overlayGetContextCalls, 0, "data updates, resize, and untouched contextrestored must not acquire overlay 2D context");

    // Hover inside plot -> lazily acquires overlay 2D context once and paints cursor.
    (chart as any).pointer = { x: chart.plot.left + chart.plot.width * 0.5, y: chart.plot.top + chart.plot.height * 0.5 };
    chart.renderNow();
    assert.equal(overlayGetContextCalls, 1);
    assert.equal(chart.getCursor().positioned, true);
    const clearsWithCursor = overlayNode.drawing.of("clearRect").length;
    assert.equal(clearsWithCursor, 1);

    // Pointer leaves -> clears overlay once and resets cursor state; subsequent resize does NOT add extra clearRect.
    (chart as any).pointer = undefined;
    chart.renderNow();
    assert.equal(chart.getCursor().positioned, false);
    assert.equal(overlayNode.drawing.of("clearRect").length, clearsWithCursor + 1);
    const clearsAfterLeave = overlayNode.drawing.of("clearRect").length;
    chart.resize(720, 440);
    chart.renderNow();
    assert.equal(overlayNode.drawing.of("clearRect").length, clearsAfterLeave, "resize after leave must not clear clean overlay");
  } finally {
    chart.dispose();
  }

  // Unavailable overlay getContext("2d") returning null must not retry every frame or throw.
  createdCanvases = 0;
  let nullCalls = 0;
  (document as any).createElement = (tag: string) => {
    const el = origCreate(tag);
    if (tag === "canvas") {
      createdCanvases++;
      if (createdCanvases === 3) {
        el.getContext = () => { nullCalls++; return null; };
      }
    }
    return el;
  };
  const nullChart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: true } });
  try {
    nullChart.renderNow();
    assert.equal(nullCalls, 0, "empty legend must not attempt overlay getContext(2d)");
    nullChart.addLineSeries({ name: "s" });
    nullChart.renderNow();
    nullChart.renderNow();
    assert.equal(nullCalls, 1, "null overlay getContext(2d) must only be attempted once");
  } finally {
    nullChart.dispose();
  }

    // Structured cursor disabled with untouched overlay still dispatches empty custom cursor cleanly.
  (document as any).createElement = origCreate;
  const scChart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: false } });
  try {
    const events: number[] = [];
    scChart.setCustomCursor((e) => events.push(e.hits.length));
    scChart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    scChart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    scChart.addLineSeries().add([{ x: 0, y: 5 }, { x: 10, y: 5 }]);
    (scChart as any).lastCursorClient = { clientX: 50, clientY: 50 };
    scChart.setCursorMode(undefined);
    scChart.renderNow();
    assert.deepEqual(events, [0], "disabled structured cursor must dispatch empty event even when overlay context was never acquired");
  } finally {
    scChart.dispose();
  }

  // Externally injected overlayContext and underlayContext===null fallback both paint cleanly without throwing.
  const extChart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: false } });
  try {
    const injectedDraws: string[] = [];
    const fakeCtx = new Proxy(
      { clearRect() { injectedDraws.push("clearRect"); }, measureText: () => ({ width: 20 }) } as Record<string, any>,
      { get: (t, k) => (k in t ? t[k as string] : () => {}) },
    ) as unknown as CanvasRenderingContext2D;
    (extChart as any).overlayContext = fakeCtx;
    (extChart as any).underlayContext = null;
    extChart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    extChart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    extChart.renderNow();
    assert.ok(injectedDraws.includes("clearRect"), "underlay===null must fall back to externally injected overlayContext");
  } finally {
    extChart.dispose();
  }

  // Real pointermove & zoom-drag interaction lazily acquires overlay context on demand.
  createdCanvases = 0;
  let interactiveOverlayCalls = 0;
  (document as any).createElement = (tag: string) => {
    const el = origCreate(tag);
    if (tag === "canvas") {
      createdCanvases++;
      if (createdCanvases === 3) {
        const origGet = el.getContext.bind(el);
        el.getContext = (kind: string, attrs?: any) => {
          if (kind === "2d") interactiveOverlayCalls++;
          return origGet(kind, attrs);
        };
      }
    }
    return el;
  };
  const dragChart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: false } });
  try {
    dragChart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    dragChart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    dragChart.addLineSeries().add([{ x: 0, y: 5 }, { x: 10, y: 5 }]);
    dragChart.renderNow();
    assert.equal(interactiveOverlayCalls, 0, "idle chart before zoom drag must not touch overlay");
    (dragChart as any).drag = { mode: "zoom", startX: 100, startY: 100, x: 180, y: 160 };
    (dragChart as any).pointer = { x: 180, y: 160 };
    dragChart.renderNow();
    assert.equal(interactiveOverlayCalls, 1, "zoom drag must lazily acquire overlay 2D context on first drag frame");
  } finally {
    dragChart.dispose();
  }
});

test("WP4: projectXYRuns linear fast path preserves Float32 monotonicity across multi-slice boundaries and mid-slice appends", () => {
  const xSlices = [new Float64Array([10, 20, 30]), new Float64Array([40, 50, 60])];
  const ySlices = [new Float64Array([1, 2, 3]), new Float64Array([4, 5, 6])];
  const positions = new Float32Array(12);
  const full = projectXYRuns(
    { kind: "dense", count: 6, firstIndex: 0, slices: xSlices },
    { kind: "dense", count: 6, firstIndex: 0, slices: ySlices },
    positions,
    0,
    { x: 10, y: 1 },
    false,
    false,
  );
  assert.deepEqual(full, { monotonic: true, strict: true });
  assert.deepEqual([...positions], [0, 0, 10, 1, 20, 2, 30, 3, 40, 4, 50, 5]);

  // Mid-slice append (from = 4) with equal X after Float32 rounding -> monotonic true, strict false.
  const xTie = [new Float64Array([10, 20, 30]), new Float64Array([40, 40, 60])];
  const tie = projectXYRuns(
    { kind: "dense", count: 6, firstIndex: 0, slices: xTie },
    { kind: "dense", count: 6, firstIndex: 0, slices: ySlices },
    positions,
    4,
    { x: 10, y: 1 },
    false,
    false,
  );
  assert.deepEqual(tie, { monotonic: true, strict: false });

  // Cross-slice decrease (30 -> 25) -> monotonic false, strict false.
  const xDec = [new Float64Array([10, 20, 30]), new Float64Array([25, 50, 60])];
  const dec = projectXYRuns(
    { kind: "dense", count: 6, firstIndex: 0, slices: xDec },
    { kind: "dense", count: 6, firstIndex: 0, slices: ySlices },
    new Float32Array(12),
    0,
    { x: 10, y: 1 },
    false,
    false,
  );
  assert.deepEqual(dec, { monotonic: false, strict: false });

  // NaN in second slice -> monotonic false, strict false.
  const xNan = [new Float64Array([10, 20, 30]), new Float64Array([40, NaN, 60])];
  const nanRes = projectXYRuns(
    { kind: "dense", count: 6, firstIndex: 0, slices: xNan },
    { kind: "dense", count: 6, firstIndex: 0, slices: ySlices },
    new Float32Array(12),
    0,
    { x: 10, y: 1 },
    false,
    false,
  );
  assert.deepEqual(nanRes, { monotonic: false, strict: false });
});
