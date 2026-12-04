import test from "node:test";
import assert from "node:assert/strict";
import {
  ChartXY,
  Polar,
  Chart3D,
  SharedWebGLContext,
  UnsupportedFeatureError,
  SolidFill,
  ColorRGBA,
  LUT,
  PalettedFill,
} from "../src/index.js";
import {
  createFakeWebGLCanvas,
  sharedChartDocument,
  type SharedGLCall,
} from "./helpers/fake-shared-webgl.js";

test("shared ChartXY renderNow follows resize -> baseline -> clear -> draw -> 2D drawImage order", (t) => {
  const sharedLog: SharedGLCall[] = [];
  const dom = sharedChartDocument(t, { dpr: 1, sharedLog });
  const sharedFake = createFakeWebGLCanvas({ width: 300, height: 150, sharedLog });
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const container = dom.makeContainer(640, 400);
  const chart = new ChartXY({ container, sharedContext });
  const line = chart.addLineSeries();
  line.appendSamples({ x: [0, 1, 2], y: [1, 2, 1.5] });

  sharedLog.length = 0;
  chart.renderNow();

  const idxResize = sharedLog.findIndex((c) => c.name === "canvas.width" || c.name === "canvas.height");
  const idxBaseline = sharedLog.findIndex((c) => c.name === "bindFramebuffer");
  const idxClear = sharedLog.findIndex((c) => c.name === "clear");
  const idxDraw = sharedLog.findIndex((c) => c.name === "drawArraysInstanced");
  const idxPresent = sharedLog.findIndex(
    (c) => c.name === "ctx2d.drawImage" && c.args[0] === sharedFake.canvas && c.args[1] === 0 && c.args[2] === 0,
  );

  assert.ok(idxResize >= 0, "expected shared canvas resize");
  assert.ok(idxBaseline > idxResize, "baseline must run after resize");
  assert.ok(idxClear > idxBaseline, "clear must run after baseline");
  assert.ok(idxDraw > idxClear, "line draw must run after clear");
  assert.ok(idxPresent > idxDraw, "2D present drawImage must run after line draw");
  assert.equal(chart.getRenderStats().backend, "webgl2");

  chart.dispose();
  sharedContext.dispose();
});

test("two differently sized shared charts use high-water-mark backing without thrashing across A, B, A and A, A", (t) => {
  const sharedLog: SharedGLCall[] = [];
  const dom = sharedChartDocument(t, { dpr: 1, sharedLog });
  const sharedFake = createFakeWebGLCanvas({ width: 300, height: 150, sharedLog });
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const chartA = new ChartXY({ container: dom.makeContainer(640, 400), sharedContext });
  const chartB = new ChartXY({ container: dom.makeContainer(300, 200), sharedContext });
  chartA.addLineSeries().appendSamples({ x: [0, 1], y: [0, 1] });
  chartB.addLineSeries().appendSamples({ x: [0, 1], y: [1, 0] });

  chartA.renderNow();
  assert.equal(sharedFake.canvas.width, 640);
  assert.equal(sharedFake.canvas.height, 400);
  assert.equal(sharedContext.getStats().backingResizes, 1);

  // Smaller chart B reuses the 640x400 backing canvas without resizing and blits its 300x200 sub-rect.
  sharedLog.length = 0;
  chartB.renderNow();
  assert.equal(sharedFake.canvas.width, 640);
  assert.equal(sharedFake.canvas.height, 400);
  assert.equal(sharedContext.getStats().backingResizes, 1);
  const blitB = sharedLog.find((c) => c.name === "ctx2d.drawImage");
  assert.ok(blitB);
  assert.deepEqual(blitB!.args, [sharedFake.canvas, 0, 0, 300, 200, 0, 0, 300, 200]);

  // Returning to chart A also triggers zero resizes.
  chartA.renderNow();
  assert.equal(sharedFake.canvas.width, 640);
  assert.equal(sharedFake.canvas.height, 400);
  assert.equal(sharedContext.getStats().backingResizes, 1);

  // Consecutive renders of A do not resize again.
  chartA.renderNow();
  chartA.renderNow();
  assert.equal(sharedContext.getStats().backingResizes, 1);

  chartA.dispose();
  chartB.dispose();
  sharedContext.dispose();
});

test("smaller shared chart aligns heatmap, spectrogram, and line viewports to backing drawingBufferHeight", (t) => {
  const sharedLog: SharedGLCall[] = [];
  const dom = sharedChartDocument(t, { dpr: 1, sharedLog });
  const sharedFake = createFakeWebGLCanvas({ width: 300, height: 150, sharedLog });
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const large = new ChartXY({ container: dom.makeContainer(800, 600), sharedContext });
  large.addLineSeries().appendSamples({ x: [0, 1], y: [0, 1] });
  large.renderNow();
  assert.equal(sharedFake.canvas.width, 800);
  assert.equal(sharedFake.canvas.height, 600);

  const small = new ChartXY({ container: dom.makeContainer(320, 200), sharedContext });
  const hm = small.addHeatmapGridSeries({ columns: 2, rows: 2 });
  hm.invalidateIntensityValues([[0.2, 0.8], [0.4, 0.9]]);
  small.addLineSeries().appendSamples({ x: [0, 1], y: [0, 1] });

  sharedLog.length = 0;
  small.renderNow();
  const plot = (small as any).plot;
  const expectedY = Math.round(600 - (plot.top + plot.height));
  const viewports = sharedLog.filter((c) => c.name === "viewport");
  assert.ok(
    viewports.some((v) => v.args[1] === expectedY),
    `expected renderer viewport y=${expectedY} relative to backingHeight=600, saw ${JSON.stringify(viewports.map((v) => v.args))}`,
  );
  const blit = sharedLog.find((c) => c.name === "ctx2d.drawImage");
  assert.deepEqual(blit?.args, [sharedFake.canvas, 0, 0, 320, 200, 0, 0, 320, 200]);

  small.dispose();
  large.dispose();
  sharedContext.dispose();
});

test("shared ChartXY with heatmap and line series presents once after both draws and binds heatmap events to shared canvas", (t) => {
  const sharedLog: SharedGLCall[] = [];
  const dom = sharedChartDocument(t, { dpr: 1, sharedLog });
  const sharedFake = createFakeWebGLCanvas({ sharedLog });
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const chart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext });
  const heatmap = chart.addHeatmapGridSeries({ columns: 2, rows: 2 });
  heatmap.setFillStyle(
    new PalettedFill({
      lut: new LUT({
        steps: [
          { value: 0, color: ColorRGBA(0, 0, 255) },
          { value: 1, color: ColorRGBA(255, 0, 0) },
        ],
      }),
    }),
  );
  heatmap.invalidateIntensityValues([
    [0.2, 0.8],
    [0.4, 0.9],
  ]);
  chart.addLineSeries().appendSamples({ x: [0, 1], y: [0, 1] });

  sharedLog.length = 0;
  chart.renderNow();

  const presentCalls = sharedLog.filter(
    (c) => c.name === "ctx2d.drawImage" && c.args[0] === sharedFake.canvas,
  );
  assert.equal(presentCalls.length, 1);
  const presentIdx = sharedLog.lastIndexOf(presentCalls[0]!);
  const lastDrawArrays = sharedLog.findLastIndex((c) => c.name === "drawArrays");
  const lastDrawInstanced = sharedLog.findLastIndex((c) => c.name === "drawArraysInstanced");
  assert.ok(lastDrawArrays >= 0, "heatmap drawArrays expected");
  assert.ok(lastDrawInstanced >= 0, "line drawArraysInstanced expected");
  assert.ok(presentIdx > lastDrawArrays && presentIdx > lastDrawInstanced);

  // Both DataRenderer, SharedContextCore, and DataRendererHeatmap listen on sharedFake.canvas.
  assert.equal(sharedFake.listeners.get("webglcontextlost")?.size, 3);
  assert.equal(sharedFake.listeners.get("webglcontextrestored")?.size, 3);

  chart.dispose();
  sharedContext.dispose();
});

test("Polar chart shares the same WebGL2 context and presents to its 2D data canvas", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const sharedFake = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const xy = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext });
  const polar = new Polar({ container: dom.makeContainer(400, 300), sharedContext });
  polar.addPointLineSeries().setData([
    { angle: 0, amplitude: 1 },
    { angle: 90, amplitude: 2 },
  ]);

  xy.renderNow();
  polar.renderNow();

  assert.equal(sharedContext.getChartCount(), 2);
  assert.equal(sharedContext.getStats().blits, 2);
  assert.equal(
    sharedFake.getContextCalls.filter((c) => c.kind === "webgl2").length,
    1,
  );

  polar.dispose();
  xy.dispose();
  sharedContext.dispose();
});

test("shared ChartXY preserves previous 2D frame while lost (unchanged size) and redraws at new size if resized then restored", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const sharedFake = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const container = dom.makeContainer(400, 300);
  const chart = new ChartXY({ container, sharedContext });
  chart.addLineSeries().appendSamples({ x: [0, 1], y: [0, 1] });
  chart.renderNow();
  assert.equal(sharedContext.getStats().blits, 1);

  const dataCanvas: any = chart.canvas!;
  const callsBeforeLoss = dataCanvas.drawing.calls.length;

  // Lose context without resizing: no drawImage, no clearRect on data canvas.
  sharedFake.getGL()!.lost = true;
  sharedFake.canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
  chart.renderNow();
  const callsDuringLoss = dataCanvas.drawing.calls.slice(callsBeforeLoss);
  assert.equal(callsDuringLoss.some((c: any) => c.name === "drawImage"), false);
  assert.equal(callsDuringLoss.some((c: any) => c.name === "clearRect"), false);
  assert.equal(sharedContext.getStats().blits, 1);

  // Resizing during context loss updates canvas dimensions as in default mode; restore redraws at new size.
  chart.resize(500, 260);
  assert.equal(dataCanvas.width, 500);
  assert.equal(dataCanvas.height, 260);
  chart.renderNow();
  assert.equal(sharedContext.getStats().blits, 1);

  sharedFake.getGL()!.lost = false;
  sharedFake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  chart.renderNow();
  assert.equal(sharedContext.getStats().blits, 2);
  assert.equal(sharedFake.canvas.width, 500);
  assert.equal(sharedFake.canvas.height, 300);
  const restoreBlit = dataCanvas.drawing.calls.filter((c: any) => c.name === "drawImage").at(-1);
  assert.deepEqual(restoreBlit?.args, [sharedFake.canvas, 0, 0, 500, 260, 0, 0, 500, 260]);

  chart.dispose();
  sharedContext.dispose();
});

test("shared canvas webglcontextrestored triggers crychartcontextrestored and queues a rAF frame", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const sharedFake = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const chart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext });
  // Drain initial scheduled frame.
  chart.renderNow();
  assert.equal(dom.frames.size, 0);

  let restoredEvents = 0;
  chart.canvas!.addEventListener("crychartcontextrestored", () => restoredEvents++);

  sharedFake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(restoredEvents, 1);
  assert.equal(dom.frames.size, 1);

  chart.dispose();
  sharedContext.dispose();
});

test("Chart3D rejects sharedContext with UnsupportedFeatureError and keeps default behavior unchanged", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1, allowDataCanvasWebGL2: true });
  const sharedFake = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  assert.throws(
    () => new Chart3D({ container: dom.makeContainer(400, 300), sharedContext }),
    UnsupportedFeatureError,
  );
  assert.equal(sharedContext.getChartCount(), 0);

  const chart3d = new Chart3D({ container: dom.makeContainer(400, 300) });
  assert.equal(chart3d.getRenderStats().backend, "webgl2-3d");
  chart3d.dispose();
  sharedContext.dispose();
});

test("disposing a shared chart unregisters it and removes its shared canvas listeners without affecting siblings", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const sharedFake = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const chartA = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext });
  const chartB = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext });
  assert.equal(sharedContext.getChartCount(), 2);
  // 1 core listener + 2 DataRenderer listeners
  assert.equal(sharedFake.listeners.get("webglcontextlost")?.size, 3);

  chartA.dispose();
  assert.equal(sharedContext.getChartCount(), 1);
  assert.equal(sharedFake.listeners.get("webglcontextlost")?.size, 2);
  assert.equal(sharedFake.listeners.get("webglcontextrestored")?.size, 2);

  chartB.renderNow();
  assert.equal(sharedContext.getStats().blits, 1);

  chartB.dispose();
  assert.equal(sharedContext.getChartCount(), 0);
  sharedContext.dispose();
});

test("captureFrame composites underlay, data canvas, and overlay in shared mode", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const sharedFake = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const chart = new ChartXY({ container: dom.makeContainer(320, 200), sharedContext });
  chart.setBackgroundFillStyle(new SolidFill({ color: ColorRGBA(10, 20, 30) }));
  chart.addLineSeries().appendSamples({ x: [0, 1], y: [0, 1] });

  const nodesBefore = dom.nodes.length;
  const blob = chart.captureFrame();
  assert.equal(blob instanceof Blob, true);
  const compositeCanvas = dom.nodes.slice(nodesBefore).find((n) => n.tagName === "CANVAS");
  assert.ok(compositeCanvas, "expected composite export canvas");
  const drawnSources = compositeCanvas.drawing
    .of("drawImage")
    .map((call: any) => call.args[0]);
  assert.equal(drawnSources.length, 3);
  assert.equal(drawnSources[1], chart.canvas);

  chart.dispose();
  sharedContext.dispose();
});

test("default ChartXY without sharedContext calls webgl2 on its own data canvas with zero shared presents", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1, allowDataCanvasWebGL2: true });
  const chart = new ChartXY({ container: dom.makeContainer(320, 200) });
  chart.addLineSeries().appendSamples({ x: [0, 1], y: [0, 1] });
  chart.renderNow();

  const dataCanvas: any = chart.canvas!;
  assert.equal(
    dataCanvas.getContextCalls.some((c: any) => c.kind === "webgl2"),
    true,
  );
  assert.equal(dataCanvas.drawing.of("drawImage").length, 0);
  assert.equal((chart as any).sharedCore, undefined);

  chart.dispose();
});
