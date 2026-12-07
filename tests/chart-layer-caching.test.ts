import test from "node:test";
import assert from "node:assert/strict";
import { ChartXY, AutoCursorModes } from "../src/chart.js";
import { SolidFill, ColorRGBA } from "../src/core/styles.js";
import { LinearGradientFill } from "../src/gradients.js";
import { invalidateChartData } from "../src/core/data-invalidation.js";
import { chartDocument } from "./helpers/chart-document.js";

function countCalls(canvas: any, op: string): number {
  return canvas.drawing.of(op).length;
}

test("ChartXY skips redundant overlay clearRect and underlay axis redraws on fixed-axis data frames", (t) => {
  const { host } = chartDocument(t);
  const chart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: false } });
  try {
    chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: -2, end: 2, stopAxisAfter: true });
    const line = chart.addLineSeries();
    line.add([{ x: 0, y: 0 }, { x: 5, y: 1 }]);
    chart.renderNow();

    const underlay = chart.underlay as any;
    const overlay = chart.overlay as any;
    const underlayClears1 = countCalls(underlay, "clearRect");
    const underlayTexts1 = countCalls(underlay, "fillText");
    const overlayClears1 = countCalls(overlay, "clearRect");
    assert.ok(underlayClears1 >= 1);
    assert.ok(underlayTexts1 >= 1);

    // Pure data update with fixed axes: underlay and overlay must not redraw or clearRect.
    line.appendSamples({ x: [6, 7], y: [0.5, -0.5] });
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), underlayClears1);
    assert.equal(countCalls(underlay, "fillText"), underlayTexts1);
    assert.equal(countCalls(overlay, "clearRect"), overlayClears1);

    // Visual edit (title) invalidates underlay and refreshes recorded fillText.
    chart.setTitle("Updated Title");
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), underlayClears1 + 1);
    assert.ok(countCalls(underlay, "fillText") > underlayTexts1);
    assert.ok(underlay.drawing.of("fillText").some((c: any) => c.args[0] === "Updated Title"));

    // Axis interval change invalidates underlay even without bump.
    const underlayClears2 = countCalls(underlay, "clearRect");
    chart.getDefaultAxisX().setInterval({ start: 2, end: 12, stopAxisAfter: true });
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), underlayClears2 + 1);

    // Axis pointer hover invalidates underlay.
    const underlayClears3 = countCalls(underlay, "clearRect");
    chart.getDefaultAxisX().setHighlightOnHover(true);
    (chart.getDefaultAxisX() as any).setPointerHover(true);
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), underlayClears3 + 1);

    // Non-onTop annotation pointer hover invalidates underlay.
    const bgLine = chart.getDefaultAxisX().addConstantLine(false).setValue(5).setHighlightOnHover(true);
    chart.renderNow();
    const underlayClears4 = countCalls(underlay, "clearRect");
    bgLine.setPointed(true);
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), underlayClears4 + 1);
    bgLine.dispose();

    // Background fill change invalidates underlay and updates root.style.background.
    chart.renderNow();
    const underlayClears5 = countCalls(underlay, "clearRect");
    chart.setBackgroundFillStyle(new SolidFill({ color: ColorRGBA(240, 245, 250) }));
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), underlayClears5 + 1);
    assert.equal(chart.root?.style.background, "rgba(240, 245, 250, 1)");
  } finally {
    chart.dispose();
  }
});

test("visual invalidation arriving while a data frame is queued still refreshes underlay", (t) => {
  const { host } = chartDocument(t);
  let queued: FrameRequestCallback | undefined;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    queued = cb;
    return 42;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {
    queued = undefined;
  }) as typeof cancelAnimationFrame;
  try {
    const chart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: false } });
    try {
      chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      chart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      const line = chart.addLineSeries();
      line.add([{ x: 1, y: 2 }, { x: 8, y: 6 }]);
      chart.renderNow();

      const underlay = chart.underlay as any;
      const before = countCalls(underlay, "clearRect");

      // Queue a data-only frame, then issue a visual edit (e.g., async font load or title/annotation).
      line.add({ x: 9, y: 7 });
      assert.ok(queued, "data frame should be queued");
      chart.setTitle("Queued Visual Edit");
      queued!(16);

      assert.equal(countCalls(underlay, "clearRect"), before + 1);
      assert.ok(underlay.drawing.of("fillText").some((c: any) => c.args[0] === "Queued Visual Edit"));
    } finally {
      chart.dispose();
    }
  } finally {
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test("overlay cursor enter and leave resets cursor state and clears overlay exactly once", (t) => {
  const { host } = chartDocument(t);
  const chart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: false } });
  try {
    chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    const line = chart.addLineSeries();
    line.add([{ x: 0, y: 5 }, { x: 5, y: 5 }, { x: 10, y: 5 }]);
    chart.renderNow();

    const overlay = chart.overlay as any;
    const clearsIdle = countCalls(overlay, "clearRect");

    // Pointer enters plot -> overlay paints cursor.
    (chart as any).pointer = { x: chart.plot.left + chart.plot.width * 0.5, y: chart.plot.top + chart.plot.height * 0.5 };
    chart.renderNow();
    assert.equal(chart.getCursor().positioned, true);
    assert.ok(chart.getCursor().resultTable.content.length > 0);
    const clearsWithCursor = countCalls(overlay, "clearRect");
    assert.equal(clearsWithCursor, clearsIdle + 1);

    // Pointer leaves -> overlay clears ONCE and cursor state resets.
    (chart as any).pointer = undefined;
    chart.renderNow();
    assert.equal(chart.getCursor().positioned, false);
    assert.deepEqual(chart.getCursor().resultTable.content, []);
    const clearsAfterLeave = countCalls(overlay, "clearRect");
    assert.equal(clearsAfterLeave, clearsWithCursor + 1);

    // Subsequent data frame with no pointer -> 0 additional overlay clears.
    line.add({ x: 9, y: 5 });
    chart.renderNow();
    assert.equal(countCalls(overlay, "clearRect"), clearsAfterLeave);
  } finally {
    chart.dispose();
  }
});

test("structured cursor without pointer or when disabled still dispatches custom cursor without touching clean overlay", (t) => {
  const { host } = chartDocument(t);
  const chart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: false } });
  try {
    chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    const line = chart.addLineSeries();
    line.add([{ x: 0, y: 5 }, { x: 5, y: 5 }, { x: 10, y: 5 }]);
    const events: number[] = [];
    chart.setCustomCursor((event) => {
      events.push(event.hits.length);
    });
    chart.renderNow();

    // Pointer inside plot -> customCursor receives hits.
    (chart as any).pointer = { x: chart.plot.left + chart.plot.width * 0.5, y: chart.plot.top + chart.plot.height * 0.5 };
    chart.renderNow();
    assert.ok(events.length >= 1 && events[events.length - 1]! > 0);

    // Pointer leaves -> overlay clears once and structured cursor dispatches empty hit list.
    const overlay = chart.overlay as any;
    const clearsBeforeLeave = countCalls(overlay, "clearRect");
    (chart as any).pointer = undefined;
    chart.renderNow();
    assert.equal(countCalls(overlay, "clearRect"), clearsBeforeLeave + 1);
    assert.equal(events[events.length - 1], 0);

    // Subsequent data frame with no pointer does not touch clean overlay.
    const clearsClean = countCalls(overlay, "clearRect");
    line.add({ x: 9, y: 5 });
    chart.renderNow();
    assert.equal(countCalls(overlay, "clearRect"), clearsClean);

    // Move pointer back in, then pause native cursor via setCursorMode(undefined) -> empty dispatch fires on disabled path.
    (chart as any).pointer = { x: chart.plot.left + chart.plot.width * 0.5, y: chart.plot.top + chart.plot.height * 0.5 };
    chart.renderNow();
    assert.ok(events[events.length - 1]! > 0);
    chart.setCursorMode(undefined);
    chart.renderNow();
    assert.equal(events[events.length - 1], 0);
    const clearsDisabled = countCalls(overlay, "clearRect");
    chart.renderNow();
    assert.equal(countCalls(overlay, "clearRect"), clearsDisabled);
  } finally {
    chart.dispose();
  }
});

test("underlay cache bypasses backdrop data series and recovers cleanly on 2D contextrestored and resize", (t) => {
  const { host } = chartDocument(t);
  const chart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: false } });
  try {
    chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    const area = chart.addAreaSeries().setAreaFillStyle(new SolidFill({ color: ColorRGBA(40, 120, 220, 100) }));
    area.add([{ x: 0, y: 2 }, { x: 10, y: 8 }]);
    chart.renderNow();

    const underlay = chart.underlay as any;
    const clearsArea1 = countCalls(underlay, "clearRect");
    area.add({ x: 5, y: 5 });
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), clearsArea1 + 1);

    // Gradient area fill also bypasses underlay cache.
    area.setAreaFillStyle(new LinearGradientFill({ stops: [{ offset: 0, color: ColorRGBA(255, 0, 0) }, { offset: 1, color: ColorRGBA(0, 0, 255) }] }));
    chart.renderNow();
    const clearsGrad1 = countCalls(underlay, "clearRect");
    area.add({ x: 6, y: 4 });
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), clearsGrad1 + 1);

    // Remove area series -> underlay cache engages again.
    area.dispose();
    const rectSeries = chart.addRectangleSeries();
    rectSeries.add({ x: 1, y: 1, width: 2, height: 2 });
    chart.renderNow();
    const clearsRect1 = countCalls(underlay, "clearRect");
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), clearsRect1 + 1);
    rectSeries.dispose();

    // Non-GPU heatmap & spectrogram bypass underlay cache.
    const hm = chart.addHeatmapGridSeries({ columns: 2, rows: 2 });
    hm.invalidateIntensityValues([[0, 1], [1, 0]]);
    chart.renderNow();
    const clearsHm1 = countCalls(underlay, "clearRect");
    hm.invalidateIntensityValues([[1, 0], [0, 1]]);
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), clearsHm1 + 1);
    hm.dispose();

    const spec = chart.addSpectrogramSeries({ yAxis: { kind: "uniform", start: 0, step: 1, count: 2 } });
    spec.appendColumns({ xStarts: [0], xEnds: [1], values: new Float32Array([0, 1]) });
    chart.renderNow();
    const clearsSpec1 = countCalls(underlay, "clearRect");
    spec.appendColumns({ xStarts: [1], xEnds: [2], values: new Float32Array([1, 0]) });
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), clearsSpec1 + 1);
    spec.dispose();

    // Pure line chart: contextrestored on underlay forces full redraw.
    chart.renderNow();
    const clearsBeforeRestore = countCalls(underlay, "clearRect");
    for (const fn of underlay.listeners.get("contextrestored") ?? []) fn({} as Event);
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), clearsBeforeRestore + 1);

    // Same-size resize still refreshes underlay cleanly; dimension change resets both caches.
    const clearsBeforeSameResize = countCalls(underlay, "clearRect");
    chart.resize(chart.width, chart.height);
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), clearsBeforeSameResize + 1);

    const clearsBeforeNewResize = countCalls(underlay, "clearRect");
    chart.resize(chart.width + 20, chart.height + 10);
    chart.renderNow();
    assert.equal(countCalls(underlay, "clearRect"), clearsBeforeNewResize + 1);

    // Missing backdrop fallback draws axes onto overlay.
    const overlay = chart.overlay as any;
    const overlayBeforeFallback = countCalls(overlay, "clearRect");
    (chart as any).underlayContext = null;
    chart.renderNow();
    assert.equal(countCalls(overlay, "clearRect"), overlayBeforeFallback + 1);
  } finally {
    chart.dispose();
  }
});

test("overlay paints when SegmentSeries, onTop annotation, zoom drag, or UI element is active, and invalidateChartData falls back for custom hosts", (t) => {
  const { host } = chartDocument(t);
  const chart = new ChartXY({ container: host, renderer: "canvas2d", legend: { visible: false } });
  try {
    chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    chart.renderNow();
    const overlay = chart.overlay as any;

    const seg = chart.addSegmentSeries().add({ startX: 1, startY: 1, endX: 9, endY: 9 });
    const c1 = countCalls(overlay, "clearRect");
    chart.renderNow();
    assert.equal(countCalls(overlay, "clearRect"), c1 + 1);
    seg.dispose();

    const cl = chart.getDefaultAxisX().addConstantLine(true).setValue(5);
    const c2 = countCalls(overlay, "clearRect");
    chart.renderNow();
    assert.equal(countCalls(overlay, "clearRect"), c2 + 1);
    cl.dispose();

    // Custom host without registered data invalidator falls back to host.invalidate().
    let fallbackCalls = 0;
    invalidateChartData({ invalidate() { fallbackCalls++; } });
    assert.equal(fallbackCalls, 1);
  } finally {
    chart.dispose();
  }
});
