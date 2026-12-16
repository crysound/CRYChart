import test from "node:test";
import assert from "node:assert/strict";
import { SharedWebGLContext } from "../src/index.js";
import { DataRenderer } from "../src/render.js";
import { DataRendererHeatmap } from "../src/render-heatmap.js";
import type { DrawPacket } from "../src/contracts.js";
import { createFakeWebGLCanvas } from "./helpers/fake-shared-webgl.js";

function linePacket(): DrawPacket {
  return {
    id: 1,
    revision: 1,
    positions: new Float32Array([0, 0, 1, 1]),
    count: 2,
    dimensions: 2,
    mode: "line",
    color: [0.2, 0.8, 0.6, 1],
    thickness: 2,
    pointSize: 0,
    origin: { x: 0, y: 0, z: 0 },
    domain: { x: { start: 0, end: 1 }, y: { start: 0, end: 1 } },
  };
}

const plotRect = { left: 10, top: 10, width: 200, height: 100 };

test("DataRenderer with sharedContext never calls webgl2 on data canvas", () => {
  const sharedFake = createFakeWebGLCanvas();
  const dataFake = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const renderer = new DataRenderer(dataFake.canvas, { sharedContext });
  assert.equal(
    dataFake.getContextCalls.some((c) => c.kind === "webgl2"),
    false,
  );
  assert.equal(renderer.gl, sharedFake.getGL());
  assert.equal(renderer.backend, "webgl2");
  assert.equal(renderer.sharedContext, sharedContext);
  assert.equal(renderer.contextEvents, sharedFake.canvas);

  renderer.dispose();
  sharedContext.dispose();
});

test("two DataRenderers share one WebGL2 context and compile independent programs", () => {
  const sharedFake = createFakeWebGLCanvas();
  const dataA = createFakeWebGLCanvas();
  const dataB = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const rA = new DataRenderer(dataA.canvas, { sharedContext });
  const rB = new DataRenderer(dataB.canvas, { sharedContext });
  assert.equal(rA.gl, rB.gl);
  assert.equal(
    sharedFake.getContextCalls.filter((c) => c.kind === "webgl2").length,
    1,
  );
  assert.equal(sharedFake.getGL()!.createdPrograms, 2);

  rA.dispose();
  rB.dispose();
  sharedContext.dispose();
});

test("DataRenderer falls back to canvas2d in auto mode and throws in webgl2 mode when sharedContext is unavailable", () => {
  const unavailableFake = createFakeWebGLCanvas({ webgl2: "null" });
  const sharedContext = new SharedWebGLContext({ canvas: unavailableFake.canvas });

  const dataAuto = createFakeWebGLCanvas();
  const autoRenderer = new DataRenderer(dataAuto.canvas, { renderer: "auto", sharedContext });
  assert.equal(autoRenderer.backend, "canvas2d");
  assert.equal(autoRenderer.sharedContext, undefined);
  assert.equal(
    dataAuto.getContextCalls.some((c) => c.kind === "2d"),
    true,
  );
  assert.equal(
    dataAuto.getContextCalls.some((c) => c.kind === "webgl2"),
    false,
  );
  autoRenderer.dispose();

  const dataStrict = createFakeWebGLCanvas();
  assert.throws(
    () => new DataRenderer(dataStrict.canvas, { renderer: "webgl2", sharedContext }),
    /CRYChart WebGL2 renderer is unavailable/,
  );

  sharedContext.dispose();
});

test("DataRenderer with renderer canvas2d ignores sharedContext without calling acquire", () => {
  const sharedFake = createFakeWebGLCanvas();
  const dataFake = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const renderer = new DataRenderer(dataFake.canvas, { renderer: "canvas2d", sharedContext });
  assert.equal(renderer.backend, "canvas2d");
  assert.equal(renderer.sharedContext, undefined);
  assert.equal(sharedFake.getContextCalls.length, 0);

  renderer.dispose();
  sharedContext.dispose();
});

test("shared canvas webglcontextlost and webglcontextrestored notify all attached DataRenderers", () => {
  const sharedFake = createFakeWebGLCanvas();
  const dataA = createFakeWebGLCanvas();
  const dataB = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const rA = new DataRenderer(dataA.canvas, { sharedContext });
  const rB = new DataRenderer(dataB.canvas, { sharedContext });
  const gl = sharedFake.getGL()!;

  let restoredA = 0;
  let restoredB = 0;
  dataA.canvas.addEventListener("crychartcontextrestored", () => restoredA++);
  dataB.canvas.addEventListener("crychartcontextrestored", () => restoredB++);

  rA.render([linePacket()], plotRect, 1);
  rB.render([linePacket()], plotRect, 1);
  const drawsBeforeLoss = gl.calls.filter((c) => c.name === "drawArraysInstanced").length;
  assert.ok(drawsBeforeLoss >= 2);

  sharedFake.canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
  rA.render([linePacket()], plotRect, 1);
  rB.render([linePacket()], plotRect, 1);
  assert.equal(
    gl.calls.filter((c) => c.name === "drawArraysInstanced").length,
    drawsBeforeLoss,
  );

  const programsBeforeRestore = gl.createdPrograms;
  sharedFake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  // Each active DataRenderer rebuilds its main program plus its 2 LineCoverageRenderer programs (mask + composite).
  assert.equal(gl.createdPrograms, programsBeforeRestore + 6);
  assert.equal(restoredA, 1);
  assert.equal(restoredB, 1);

  rA.dispose();
  rB.dispose();
  sharedContext.dispose();
});

test("disposed DataRenderer unsubscribes from shared canvas restore events while siblings stay active", () => {
  const sharedFake = createFakeWebGLCanvas();
  const dataA = createFakeWebGLCanvas();
  const dataB = createFakeWebGLCanvas();
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const rA = new DataRenderer(dataA.canvas, { sharedContext });
  const rB = new DataRenderer(dataB.canvas, { sharedContext });
  const gl = sharedFake.getGL()!;

  let restoredA = 0;
  let restoredB = 0;
  dataA.canvas.addEventListener("crychartcontextrestored", () => restoredA++);
  dataB.canvas.addEventListener("crychartcontextrestored", () => restoredB++);

  rA.dispose();
  const programsBeforeRestore = gl.createdPrograms;
  sharedFake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(gl.createdPrograms, programsBeforeRestore + 1);
  assert.equal(restoredA, 0);
  assert.equal(restoredB, 1);

  rB.dispose();
  sharedContext.dispose();
});

test("DataRendererHeatmap listens for context events on contextEvents target and unbinds on dispose", () => {
  const sharedFake = createFakeWebGLCanvas();
  const dataFake = createFakeWebGLCanvas();
  const gl = sharedFake.canvas.getContext("webgl2") as unknown as WebGL2RenderingContext;
  const fakeGL = sharedFake.getGL()!;

  const heatmap = new DataRendererHeatmap(gl, dataFake.canvas, {
    contextEvents: sharedFake.canvas,
  });
  let restored = 0;
  dataFake.canvas.addEventListener("crychartcontextrestored", () => restored++);

  assert.equal(sharedFake.listeners.get("webglcontextlost")?.size, 1);
  assert.equal(sharedFake.listeners.get("webglcontextrestored")?.size, 1);
  assert.equal(dataFake.listeners.get("webglcontextlost")?.size ?? 0, 0);

  const lostEvent = new Event("webglcontextlost", { cancelable: true });
  sharedFake.canvas.dispatchEvent(lostEvent);
  assert.equal(lostEvent.defaultPrevented, true);

  const programsBefore = fakeGL.createdPrograms;
  sharedFake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(fakeGL.createdPrograms, programsBefore + 1);
  assert.equal(restored, 1);

  heatmap.dispose();
  assert.equal(sharedFake.listeners.get("webglcontextlost")?.size ?? 0, 0);
  assert.equal(sharedFake.listeners.get("webglcontextrestored")?.size ?? 0, 0);
  sharedFake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(restored, 1);
});

test("default DataRenderer path without sharedContext keeps preserveDrawingBuffer and dataCanvas listeners", () => {
  const dataFake = createFakeWebGLCanvas();
  const renderer = new DataRenderer(dataFake.canvas, { antialias: true });
  assert.equal(renderer.backend, "webgl2");
  assert.equal(renderer.sharedContext, undefined);
  assert.equal(renderer.contextEvents, dataFake.canvas);
  assert.equal(dataFake.getContextCalls.length, 1);
  assert.equal(dataFake.getContextCalls[0]!.kind, "webgl2");
  assert.deepEqual(dataFake.getContextCalls[0]!.attrs, {
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
    premultipliedAlpha: true,
  });
  assert.equal(dataFake.listeners.get("webglcontextlost")?.size, 1);
  assert.equal(dataFake.listeners.get("webglcontextrestored")?.size, 1);

  renderer.dispose();
  assert.equal(dataFake.listeners.get("webglcontextlost")?.size ?? 0, 0);
  assert.equal(dataFake.listeners.get("webglcontextrestored")?.size ?? 0, 0);
});
