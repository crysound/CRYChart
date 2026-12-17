import test from "node:test";
import assert from "node:assert/strict";
import { Chart3D, ChartXY, Polar, SharedWebGLContext } from "../src/index.js";
import { sharedContextCore } from "../src/shared-webgl-context.js";
import { DataRenderer } from "../src/render.js";
import { DataRendererHeatmap } from "../src/render-heatmap.js";
import { DataRendererSpectrogram } from "../src/render-spectrogram.js";
import { DataRenderer3D } from "../src/render3d.js";
import {
  FakeSharedWebGL2,
  createFakeWebGLCanvas,
  createRecording2DContext,
  sharedChartDocument,
} from "./helpers/fake-shared-webgl.js";

test("standalone ChartXY and Chart3D call WEBGL_lose_context.loseContext on dispose while shared ChartXY does not", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const sharedFake = createFakeWebGLCanvas({ width: 300, height: 150 });
  const sharedContext = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const sharedChart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext });
  sharedChart.renderNow();
  assert.equal(sharedFake.getGL()!.loseContextCalls, 0);
  sharedChart.dispose();
  assert.equal(sharedFake.getGL()!.loseContextCalls, 0, "disposing a shared chart must not lose the shared WebGL2 context");
  assert.equal(sharedChart.canvas?.width, 0);
  assert.equal(sharedChart.canvas?.height, 0);
  assert.equal(sharedChart.underlay?.width, 0);
  assert.equal(sharedChart.underlay?.height, 0);
  assert.equal(sharedChart.overlay?.width, 0);
  assert.equal(sharedChart.overlay?.height, 0);

  // Standalone WebGL2 canvas mock for ChartXY and Chart3D.
  const standaloneGLs: FakeSharedWebGL2[] = [];
  const origCreate = document.createElement.bind(document);
  (document as any).createElement = (tag: string) => {
    const el = origCreate(tag);
    if (tag === "canvas") {
      const origGetContext = el.getContext.bind(el);
      el.getContext = (kind: string, attrs?: any) => {
        if (kind === "webgl2") {
          const gl = new FakeSharedWebGL2(el);
          standaloneGLs.push(gl);
          return gl;
        }
        return origGetContext(kind, attrs);
      };
    }
    return el;
  };

  const standaloneXY = new ChartXY({ container: dom.makeContainer(400, 300) });
  assert.equal(standaloneGLs.length, 1);
  assert.equal(standaloneGLs[0]!.loseContextCalls, 0);
  standaloneXY.dispose();
  assert.equal(standaloneGLs[0]!.loseContextCalls, 1, "standalone ChartXY must release its WebGL2 context on dispose");
  assert.equal(standaloneXY.canvas?.width, 0);
  assert.equal(standaloneXY.canvas?.height, 0);
  // Idempotent dispose must not lose twice.
  standaloneXY.dispose();
  assert.equal(standaloneGLs[0]!.loseContextCalls, 1);

  const chart3d = new Chart3D({ container: dom.makeContainer(400, 300) });
  assert.equal(standaloneGLs.length, 2);
  assert.equal(standaloneGLs[1]!.loseContextCalls, 0);
  chart3d.dispose();
  assert.equal(standaloneGLs[1]!.loseContextCalls, 1, "Chart3D must release its standalone WebGL2 context on dispose");
  assert.equal(chart3d.canvas?.width, 0);
  assert.equal(chart3d.canvas?.height, 0);

  sharedContext.dispose();
});

test("owned SharedWebGLContext shrinks backing canvas to 1x1 when last client unregisters while external canvas preserves size", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const ownedFake = createFakeWebGLCanvas({ width: 300, height: 150 });
  const origCreate = document.createElement.bind(document);
  let returnedOwned = false;
  (document as any).createElement = (tag: string) => {
    if (tag === "canvas" && !returnedOwned) {
      returnedOwned = true;
      return ownedFake.canvas;
    }
    return origCreate(tag);
  };

  const ownedCtx = new SharedWebGLContext();
  const c1 = new ChartXY({ container: dom.makeContainer(640, 480), sharedContext: ownedCtx });
  const c2 = new ChartXY({ container: dom.makeContainer(320, 240), sharedContext: ownedCtx });
  c1.renderNow();
  assert.ok(ownedCtx.getStats().backingWidth >= 640);
  assert.ok(ownedCtx.getStats().backingHeight >= 480);

  // Disposing first chart keeps backing size while second chart is still registered.
  c1.dispose();
  assert.equal(ownedCtx.getChartCount(), 1);
  assert.ok(ownedCtx.getStats().backingWidth >= 640);

  // Disposing last chart shrinks owned backing canvas to 1x1.
  c2.dispose();
  assert.equal(ownedCtx.getChartCount(), 0);
  assert.equal(ownedCtx.getStats().backingWidth, 1);
  assert.equal(ownedCtx.getStats().backingHeight, 1);

  // Subsequent chart re-grows backing canvas cleanly.
  const c3 = new ChartXY({ container: dom.makeContainer(500, 300), sharedContext: ownedCtx });
  c3.renderNow();
  assert.ok(ownedCtx.getStats().backingWidth >= 500);
  assert.ok(ownedCtx.getStats().backingHeight >= 300);
  c3.dispose();
  ownedCtx.dispose();

  // External user-provided canvas must keep its size when last client unregisters.
  const externalFake = createFakeWebGLCanvas({ width: 400, height: 300 });
  const externalCtx = new SharedWebGLContext({ canvas: externalFake.canvas });
  const extChart = new ChartXY({ container: dom.makeContainer(640, 480), sharedContext: externalCtx });
  extChart.renderNow();
  const peakW = externalFake.canvas.width;
  const peakH = externalFake.canvas.height;
  extChart.dispose();
  assert.equal(externalFake.canvas.width, peakW);
  assert.equal(externalFake.canvas.height, peakH);
  externalCtx.dispose();
});

test("SharedWebGLContext lost on initial and cached acquire degrades ChartXY to canvas2d without Shader compilation failed and restores capabilities", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });

  // Case 1: already lost on initial acquire.
  const initialLostFake = createFakeWebGLCanvas({ width: 300, height: 150 });
  const origInitialGetCtx = initialLostFake.canvas.getContext.bind(initialLostFake.canvas);
  (initialLostFake.canvas as any).getContext = (kind: string, attrs?: any) => {
    const ctx = origInitialGetCtx(kind as any, attrs);
    if (kind === "webgl2" && initialLostFake.getGL()) initialLostFake.getGL()!.lost = true;
    return ctx;
  };
  const initialCtx = new SharedWebGLContext({ canvas: initialLostFake.canvas });
  const initialCore = sharedContextCore(initialCtx);
  assert.equal(initialCore.acquire(), null);
  assert.equal(initialCtx.isAvailable(), false);

  const fallbackChart1 = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: initialCtx });
  assert.equal(fallbackChart1.getRenderStats().backend, "canvas2d");
  assert.equal(fallbackChart1.renderer?.sharedContext, undefined);
  assert.equal(initialCtx.getChartCount(), 0);
  fallbackChart1.renderNow();
  fallbackChart1.dispose();

  // Explicit renderer:'webgl2' still throws clearly instead of silently degrading.
  assert.throws(
    () => new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: initialCtx, renderer: "webgl2" }),
    /WebGL2 renderer is unavailable/,
  );

  // Restoring the shared canvas re-reads capabilities and makes future charts use WebGL2 again.
  initialLostFake.getGL()!.lost = false;
  initialLostFake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(initialCtx.isAvailable(), true);
  assert.equal(initialCtx.getStats().contextRestores, 1);
  const restoredChart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: initialCtx });
  assert.equal(restoredChart.getRenderStats().backend, "webgl2");
  assert.equal(restoredChart.renderer?.sharedContext, initialCtx);
  restoredChart.renderNow();
  restoredChart.dispose();
  initialCtx.dispose();

  // Case 2: healthy initially, then loses context later -> cached acquire returns null and live chart emits crychartcontextlost.
  const cachedLostFake = createFakeWebGLCanvas({ width: 300, height: 150 });
  const cachedCtx = new SharedWebGLContext({ canvas: cachedLostFake.canvas });
  const liveChart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: cachedCtx });
  assert.equal(liveChart.getRenderStats().backend, "webgl2");

  let lostEvents = 0;
  liveChart.canvas?.addEventListener("crychartcontextlost", () => {
    lostEvents++;
  });

  cachedLostFake.getGL()!.lost = true;
  cachedLostFake.canvas.dispatchEvent(new Event("webglcontextlost"));
  assert.equal(lostEvents, 1, "DataRenderer.onLost must dispatch crychartcontextlost on the chart canvas");
  assert.equal(sharedContextCore(cachedCtx).acquire(), null);

  // Creating a new ChartXY while shared context is lost falls back cleanly to canvas2d.
  const fallbackChart2 = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: cachedCtx });
  assert.equal(fallbackChart2.getRenderStats().backend, "canvas2d");
  assert.equal(fallbackChart2.renderer?.sharedContext, undefined);
  fallbackChart2.renderNow();
  fallbackChart2.dispose();
  liveChart.dispose();
  cachedCtx.dispose();
});

test("standalone ChartXY swaps locked lost-WebGL2 canvas for a fresh Canvas2D canvas and throws cleanly if 2D fallback is also unavailable", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const origCreate = document.createElement.bind(document);
  let fail2dFallback = false;
  let canvasSeq = 0;

  (document as any).createElement = (tag: string) => {
    const el = origCreate(tag);
    if (tag === "canvas") {
      const id = ++canvasSeq;
      let lockedKind: string | undefined;
      el.replaceWith = function (replacement: any) {
        const parent = this.parentNode;
        if (!parent || !Array.isArray(parent.children)) return;
        const idx = parent.children.indexOf(this);
        if (idx >= 0) parent.children.splice(idx, 1, replacement);
        replacement.parentNode = parent;
        this.parentNode = null;
      };
      const origGetContext = el.getContext.bind(el);
      el.getContext = (kind: string, attrs?: any) => {
        if (lockedKind && lockedKind !== kind) return null;
        if (kind === "webgl2") {
          lockedKind = "webgl2";
          const gl = new FakeSharedWebGL2(el);
          gl.lost = true;
          return gl;
        }
        if (kind === "2d") {
          if (fail2dFallback && id > 3) return null;
          lockedKind = "2d";
          return origGetContext(kind, attrs) ?? createRecording2DContext().ctx;
        }
        return origGetContext(kind, attrs);
      };
    }
    return el;
  };

  const chart = new ChartXY({ container: dom.makeContainer(400, 300) });
  assert.equal(chart.getRenderStats().backend, "canvas2d");
  assert.equal(chart.renderer?.hasCanvas2DContext, true);
  assert.equal(chart.renderer?.standaloneWebglLost, false);
  chart.addLineSeries().appendSamples({ x: [0, 1], y: [0, 1] });
  chart.renderNow();
  chart.dispose();

  // If the replacement canvas also fails to provide a 2D context, throw cleanly with no leftover root.
  fail2dFallback = true;
  const host = dom.makeContainer(400, 300);
  assert.throws(() => new ChartXY({ container: host }), /Canvas2D fallback context is unavailable/);
  assert.equal((host as any).children.length, 0);
});

test("sub-renderers handle lost-context construction, init-before-listen rollback, restore order, and 3D lazy worldProgram failure", (t) => {
  const fake = createFakeWebGLCanvas({ width: 300, height: 150 });
  const gl = fake.canvas.getContext("webgl2") as unknown as FakeSharedWebGL2;

  // 1. Live context shader failure throws BEFORE attaching listeners (zero listener leak on shared canvas).
  const origGetShaderParam = gl.getShaderParameter.bind(gl);
  gl.getShaderParameter = () => false;
  assert.throws(() => new DataRendererHeatmap(gl as any, fake.canvas), /Heatmap shader compilation failed/);
  assert.throws(() => new DataRendererSpectrogram(gl as any, fake.canvas), /Spectrogram shader compilation failed/);
  assert.throws(() => new DataRenderer3D(gl as any, fake.canvas), /3D shader compilation failed/);
  assert.equal(fake.listeners.get("webglcontextlost")?.size ?? 0, 0);
  assert.equal(fake.listeners.get("webglcontextrestored")?.size ?? 0, 0);
  gl.getShaderParameter = origGetShaderParam;

  // 2. Already-lost context construction succeeds without throwing, attaches listeners, skips render, and restores cleanly.
  gl.lost = true;
  const eventsOrder: string[] = [];
  const hm = new DataRendererHeatmap(gl as any, fake.canvas);
  const sp = new DataRendererSpectrogram(gl as any, fake.canvas, {
    onContextRestored: () => eventsOrder.push("callback"),
  });
  const r3 = new DataRenderer3D(gl as any, fake.canvas);
  fake.canvas.addEventListener("crychartcontextrestored", () => eventsOrder.push("event"));

  hm.render([], { left: 0, top: 0, width: 100, height: 100 }, 1);
  sp.render([], { left: 0, top: 0, width: 100, height: 100 }, 1);
  r3.render([], { left: 0, top: 0, width: 100, height: 100 }, 1, { azimuth: 0, elevation: 0, zoom: 1 });

  gl.lost = false;
  fake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(hm.stats.contextRestores, 1);
  assert.equal(sp.stats.contextRestores, 1);
  assert.equal(r3.stats.contextRestores, 1);
  assert.ok(eventsOrder.includes("callback"), "spectrogram onContextRestored callback must fire");
  assert.ok(eventsOrder.includes("event"), "crychartcontextrestored event must fire");
  assert.equal(eventsOrder.indexOf("callback") < eventsOrder.lastIndexOf("event"), true);

  // 2b. Mid-shader-compilation context loss: each sub-renderer & main DataRenderer has its own independent FakeGL.
  const makeMidCompileFake = () => {
    const f = createFakeWebGLCanvas({ width: 300, height: 150 });
    const g = f.canvas.getContext("webgl2") as unknown as FakeSharedWebGL2;
    const orig = g.getShaderParameter.bind(g);
    let dropNext = true;
    let failedCompileCount = 0;
    g.getShaderParameter = (s: any, p: number) => {
      if (dropNext && p === g.COMPILE_STATUS) {
        dropNext = false;
        failedCompileCount++;
        g.lost = true;
        return false;
      }
      return orig(s, p);
    };
    return { fake: f, gl: g, getFailedCompileCount: () => failedCompileCount };
  };

  const hmCase = makeMidCompileFake();
  const midHm = new DataRendererHeatmap(hmCase.gl as any, hmCase.fake.canvas);
  assert.equal(hmCase.getFailedCompileCount(), 1, "HeatmapRenderer must enter compile-failure branch");
  hmCase.gl.lost = false;
  hmCase.fake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(midHm.stats.contextRestores, 1);
  midHm.dispose();

  const spCase = makeMidCompileFake();
  const midSp = new DataRendererSpectrogram(spCase.gl as any, spCase.fake.canvas);
  assert.equal(spCase.getFailedCompileCount(), 1, "SpectrogramRenderer must enter compile-failure branch");
  spCase.gl.lost = false;
  spCase.fake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(midSp.stats.contextRestores, 1);
  midSp.dispose();

  const r3Case = makeMidCompileFake();
  const mid3d = new DataRenderer3D(r3Case.gl as any, r3Case.fake.canvas);
  assert.equal(r3Case.getFailedCompileCount(), 1, "DataRenderer3D must enter compile-failure branch");
  r3Case.gl.lost = false;
  r3Case.fake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(mid3d.stats.contextRestores, 1);
  mid3d.dispose();

  // 2c. Main DataRenderer mid-compile context loss degrades cleanly in auto mode (shared & standalone)
  // while still throwing in explicit webgl2 mode or on real compile errors with a live context.
  const domMid = sharedChartDocument(t, { dpr: 1 });
  const sharedMidCase = makeMidCompileFake();
  const sharedMidCtx = new SharedWebGLContext({ canvas: sharedMidCase.fake.canvas });
  const sharedMidChart = new ChartXY({ container: domMid.makeContainer(300, 200), sharedContext: sharedMidCtx });
  assert.equal(sharedMidCase.getFailedCompileCount(), 1, "Shared DataRenderer must enter compile-failure branch");
  assert.equal(sharedMidChart.renderer.backend, "canvas2d");
  assert.equal(sharedMidChart.renderer.hasCanvas2DContext, true);
  sharedMidChart.dispose();
  sharedMidCtx.dispose();

  // Standalone DataRenderer mid-compile loss swaps locked WebGL2 canvas for a fresh Canvas2D canvas.
  const origDocCreate = globalThis.document.createElement.bind(globalThis.document);
  let standaloneMidFails = 0;
  let createdCanvases = 0;
  (globalThis.document as any).createElement = (tag: string) => {
    const el = origDocCreate(tag);
    if (tag === "canvas") {
      createdCanvases++;
      if (createdCanvases === 2) {
        (el as any).replaceWith = function (replacement: any) {
          const parent = this.parentNode;
          if (!parent || !Array.isArray(parent.children)) return;
          const idx = parent.children.indexOf(this);
          if (idx >= 0) parent.children.splice(idx, 1, replacement);
          replacement.parentNode = parent;
          this.parentNode = null;
        };
        const fakeGl = createFakeWebGLCanvas({ width: 300, height: 200 }).canvas.getContext("webgl2") as unknown as FakeSharedWebGL2;
        const origP = fakeGl.getShaderParameter.bind(fakeGl);
        fakeGl.getShaderParameter = (s: any, p: number) => {
          if (p === fakeGl.COMPILE_STATUS) {
            standaloneMidFails++;
            fakeGl.lost = true;
            return false;
          }
          return origP(s, p);
        };
        const origGet = el.getContext.bind(el);
        (el as any).getContext = (kind: string, attrs?: any) => {
          if (kind === "webgl2") return fakeGl;
          if (kind === "2d") return null; // locked canvas after webgl2
          return origGet(kind, attrs);
        };
      }
    }
    return el;
  };
  try {
    const standaloneMidChart = new ChartXY({ container: domMid.makeContainer(300, 200) });
    assert.equal(standaloneMidFails, 1, "Standalone DataRenderer must enter compile-failure branch");
    assert.equal(standaloneMidChart.renderer.backend, "canvas2d");
    assert.equal(standaloneMidChart.renderer.hasCanvas2DContext, true);
    standaloneMidChart.dispose();
  } finally {
    (globalThis.document as any).createElement = origDocCreate;
  }

  // Explicit renderer:'webgl2' mid-compile loss must still throw.
  const explicitCase = makeMidCompileFake();
  const explicitShared = new SharedWebGLContext({ canvas: explicitCase.fake.canvas });
  assert.throws(
    () => new ChartXY({ container: domMid.makeContainer(300, 200), renderer: "webgl2", sharedContext: explicitShared }),
    /Shader compilation failed/,
  );
  assert.equal(explicitCase.getFailedCompileCount(), 1, "Explicit webgl2 DataRenderer must enter compile-failure branch");
  explicitShared.dispose();

  // Shared context mid-compile loss when Canvas2D fallback is also unavailable must throw and roll back root.
  const sharedNo2dCase = makeMidCompileFake();
  const sharedNo2dCtx = new SharedWebGLContext({ canvas: sharedNo2dCase.fake.canvas });
  let no2dCanvasCount = 0;
  (globalThis.document as any).createElement = (tag: string) => {
    const el = origDocCreate(tag);
    if (tag === "canvas") {
      no2dCanvasCount++;
      if (no2dCanvasCount === 2) {
        const origGet = el.getContext.bind(el);
        (el as any).getContext = (kind: string, attrs?: any) => (kind === "2d" ? null : origGet(kind, attrs));
      }
    }
    return el;
  };
  const sharedNo2dHost = domMid.makeContainer(300, 200);
  try {
    assert.throws(
      () => new ChartXY({ container: sharedNo2dHost, sharedContext: sharedNo2dCtx }),
      /Canvas2D fallback context is unavailable/,
    );
    assert.equal(sharedNo2dCase.getFailedCompileCount(), 1);
    assert.equal((sharedNo2dHost as any).children.length, 0);
  } finally {
    (globalThis.document as any).createElement = origDocCreate;
    sharedNo2dCtx.dispose();
  }

  // 3. DataRenderer3D lazy worldProgram init failing when context drops mid-frame exits without throwing.
  let lostChecks = 0;
  gl.isContextLost = () => {
    lostChecks++;
    if (lostChecks >= 2) gl.lost = true;
    return gl.lost;
  };
  assert.doesNotThrow(() => {
    r3.render([], { left: 0, top: 0, width: 100, height: 100 }, 1, {
      azimuth: 0,
      elevation: 0,
      zoom: 1,
      worldFrame: {
        projection: "perspective",
        focal: 1,
        radius: 1,
        viewport: { left: 0, top: 0, width: 100, height: 100 },
        clip: { left: 0, top: 0, width: 100, height: 100 },
        matrix: new Float32Array(16),
        rotation: new Float32Array(9),
        scale: { x: 1, y: 1, z: 1 },
      } as any,
    });
  });
  assert.equal(r3.stats.drawCalls, 0);

  hm.dispose();
  sp.dispose();
  r3.dispose();
});

test("Chart3D constructor rolls back standalone WebGL2 context and preserves original error when DataRenderer3D fails", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const gls: FakeSharedWebGL2[] = [];
  const origCreate = document.createElement.bind(document);
  (document as any).createElement = (tag: string) => {
    const el = origCreate(tag);
    if (tag === "canvas") {
      const origGetContext = el.getContext.bind(el);
      el.getContext = (kind: string, attrs?: any) => {
        if (kind === "webgl2") {
          const gl = new FakeSharedWebGL2(el);
          // Let DataRenderer's 2D program succeed (first 2 shaders), then fail DataRenderer3D's shader.
          let compileCount = 0;
          const origParam = gl.getShaderParameter.bind(gl);
          gl.getShaderParameter = (s: any, p: number) => {
            if (p === gl.COMPILE_STATUS && ++compileCount > 2) return false;
            return origParam(s, p);
          };
          gls.push(gl);
          return gl;
        }
        return origGetContext(kind, attrs);
      };
    }
    return el;
  };

  const host = dom.makeContainer(400, 300);
  assert.throws(() => new Chart3D({ container: host }), /3D shader compilation failed/);
  assert.equal(gls.length, 1);
  assert.equal(gls[0]!.loseContextCalls, 1, "Chart3D rollback must release its standalone WebGL2 context");
  assert.equal((host as any).children.length, 0);
});

test("Polar removeSeries releases only removed series cache while PolarHeatmapSeries redraw reuses its cached canvas", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const chart = new Polar({ container: dom.makeContainer(400, 300), renderer: "canvas2d" });
  const hmSeries = chart.addHeatmapSeries({ sectors: 4, annuli: 2 });
  hmSeries.invalidateIntensityValues([
    [1, 2, 3, 4],
    [5, 6, 7, 8],
  ]);
  chart.renderNow();
  const firstCachedCanvas = (chart as any).polarHeatCache.get(hmSeries.id)?.canvas as HTMLCanvasElement | undefined;
  assert.ok(firstCachedCanvas, "Polar heatmap redraw must populate polarHeatCache");

  // Mutate values and redraw: polarHeatCache must reuse the exact same canvas object.
  hmSeries.invalidateIntensityValues([
    [2, 4, 6, 8],
    [10, 12, 14, 16],
  ]);
  chart.renderNow();
  const secondCachedCanvas = (chart as any).polarHeatCache.get(hmSeries.id)?.canvas as HTMLCanvasElement | undefined;
  assert.equal(secondCachedCanvas, firstCachedCanvas, "Polar heatmap redraw must reuse cached canvas instead of leaking a new one");

  chart.removeSeries(hmSeries);
  assert.equal(firstCachedCanvas.width, 0);
  assert.equal(firstCachedCanvas.height, 0);
  assert.ok((chart.canvas?.width ?? 0) > 0, "removeSeries must not shrink chart main canvas");

  chart.dispose();
  assert.equal(chart.canvas?.width, 0);
  assert.equal(chart.canvas?.height, 0);
});

test("ChartXY disposes borrowing sub-renderers before standalone DataRenderer calls loseContext and zeroes offscreen caches", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const order: string[] = [];
  const origCreate = document.createElement.bind(document);
  (document as any).createElement = (tag: string) => {
    const el = origCreate(tag);
    if (tag === "canvas") {
      const origGetCtx = el.getContext.bind(el);
      el.getContext = (kind: string, attrs?: any) => {
        if (kind === "webgl2") {
          const gl = new FakeSharedWebGL2(el);
          const origGetExt = gl.getExtension.bind(gl);
          gl.getExtension = (name: string) => {
            if (name === "WEBGL_lose_context") {
              return {
                loseContext: () => {
                  order.push("loseContext");
                  gl.loseContextCalls++;
                },
              };
            }
            return origGetExt(name);
          };
          return gl;
        }
        return origGetCtx(kind, attrs);
      };
    }
    return el;
  };

  const chart = new ChartXY({ container: dom.makeContainer(400, 300) });
  const heatCanvas = document.createElement("canvas");
  heatCanvas.width = 120;
  heatCanvas.height = 80;
  const specCanvas = document.createElement("canvas");
  specCanvas.width = 120;
  specCanvas.height = 80;
  (chart as any).heatCache.set(1, { revision: 1, canvas: heatCanvas });
  (chart as any).spectrogramCache.set(2, { revision: 1, canvas: specCanvas, samplingKey: "k" });
  (chart as any).heatmapRenderer = { dispose: () => order.push("heatmap.dispose") };
  (chart as any).spectrogramRenderer = { dispose: () => order.push("spectrogram.dispose") };

  chart.dispose();
  assert.deepEqual(order, ["heatmap.dispose", "spectrogram.dispose", "loseContext"]);
  assert.equal(heatCanvas.width, 0);
  assert.equal(heatCanvas.height, 0);
  assert.equal(specCanvas.width, 0);
  assert.equal(specCanvas.height, 0);
});
