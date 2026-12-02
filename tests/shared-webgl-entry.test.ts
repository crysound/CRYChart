import test from "node:test";
import assert from "node:assert/strict";
import {
  cryChart,
  Dashboard,
  SharedWebGLContext,
  createCRYChartAdapter,
} from "../src/index.js";
import { apiTest } from "./helpers/api-test.js";
import {
  createFakeWebGLCanvas,
  sharedChartDocument,
} from "./helpers/fake-shared-webgl.js";

apiTest(
  "cryChart with sharedContextOptions shares 1 WebGL2 context across 24 ChartXY, Polar, and Dashboard charts",
  ["cryChart", "cryChart().getSharedContext"],
  (t) => {
    const dom = sharedChartDocument(t, { dpr: 1, allowDataCanvasWebGL2: true });
    const sharedFake = createFakeWebGLCanvas();
    const lc = cryChart({ sharedContextOptions: { canvas: sharedFake.canvas } });
    const shared = lc.getSharedContext();
    assert.ok(shared instanceof SharedWebGLContext);

    const charts: any[] = [];
    for (let i = 0; i < 16; i++) {
      charts.push(lc.ChartXY({ container: dom.makeContainer(300, 200) }));
    }
    for (let i = 0; i < 4; i++) {
      charts.push(lc.Polar({ container: dom.makeContainer(300, 200) }));
    }
    const dash = lc.Dashboard({
      container: dom.makeContainer(600, 400),
      numberOfColumns: 2,
      numberOfRows: 2,
    });
    for (let i = 0; i < 4; i++) {
      charts.push(
        dash.createChartXY({ columnIndex: i % 2, rowIndex: Math.floor(i / 2) }),
      );
    }

    assert.equal(
      sharedFake.getContextCalls.filter((c) => c.kind === "webgl2").length,
      1,
    );
    assert.equal(dom.webgl2Calls.length, 0);
    assert.equal(shared.getChartCount(), 24);

    lc.dispose();
    assert.equal(shared.isDisposed(), true);
    assert.equal(shared.getChartCount(), 0);
  },
);

test("cryChart does not inject sharedContext into Chart3D", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1, allowDataCanvasWebGL2: true });
  const sharedFake = createFakeWebGLCanvas();
  const lc = cryChart({ sharedContextOptions: { canvas: sharedFake.canvas } });
  const shared = lc.getSharedContext()!;

  const c3d = lc.Chart3D({ container: dom.makeContainer(400, 300) });
  assert.equal(c3d.getRenderStats().backend, "webgl2-3d");
  assert.equal(dom.webgl2Calls.length, 1);
  assert.equal(shared.getChartCount(), 0);

  lc.dispose();
});

test("cryChart validates conflicting, invalid, and disposed sharedContext options", () => {
  const sharedFake = createFakeWebGLCanvas();
  const shared = new SharedWebGLContext({ canvas: sharedFake.canvas });

  assert.throws(
    () => cryChart({ sharedContext: shared, sharedContextOptions: {} }),
    TypeError,
  );
  assert.throws(() => cryChart({ sharedContext: {} as any }), TypeError);

  shared.dispose();
  assert.throws(() => cryChart({ sharedContext: shared }), /disposed/i);
});

test("charts created under shared cryChart can opt out via sharedContext: null or renderer: canvas2d", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1, allowDataCanvasWebGL2: true });
  const sharedFake = createFakeWebGLCanvas();
  const lc = cryChart({ sharedContextOptions: { canvas: sharedFake.canvas } });
  const shared = lc.getSharedContext()!;

  const ownChart = lc.ChartXY({
    container: dom.makeContainer(300, 200),
    sharedContext: null,
  });
  assert.equal(dom.webgl2Calls.length, 1);
  assert.equal(shared.getChartCount(), 0);
  assert.equal(ownChart.getRenderStats().backend, "webgl2");

  const cpuChart = lc.ChartXY({
    container: dom.makeContainer(300, 200),
    renderer: "canvas2d",
  });
  assert.equal(cpuChart.getRenderStats().backend, "canvas2d");
  assert.equal(shared.getChartCount(), 0);

  lc.dispose();
});

apiTest(
  "cryChart disposes internally created sharedContext on dispose() but leaves externally passed one alive",
  ["cryChart().dispose", "cryChart().getSharedContext"],
  (t) => {
    const dom = sharedChartDocument(t, { dpr: 1 });
    const ownedFake = createFakeWebGLCanvas();
    const lcOwned = cryChart({ sharedContextOptions: { canvas: ownedFake.canvas } });
    const ownedShared = lcOwned.getSharedContext()!;
    lcOwned.ChartXY({ container: dom.makeContainer(300, 200) });
    lcOwned.dispose();
    assert.equal(ownedShared.isDisposed(), true);

    const extFake = createFakeWebGLCanvas();
    const extShared = new SharedWebGLContext({ canvas: extFake.canvas });
    const lcExt = cryChart({ sharedContext: extShared });
    assert.equal(lcExt.getSharedContext(), extShared);
    lcExt.ChartXY({ container: dom.makeContainer(300, 200) });
    lcExt.dispose();
    assert.equal(extShared.isDisposed(), false);
    assert.equal(extShared.getChartCount(), 0);
    extShared.dispose();
  },
);

test("cryChart dispose still disposes internally created sharedContext and throws AggregateError when a chart throws", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const sharedFake = createFakeWebGLCanvas();
  const lc = cryChart({ sharedContextOptions: { canvas: sharedFake.canvas } });
  const shared = lc.getSharedContext()!;

  const chart = lc.ChartXY({ container: dom.makeContainer(300, 200) });
  chart.onDispose(() => {
    throw new Error("consumer dispose failure");
  });

  assert.throws(() => lc.dispose(), AggregateError);
  assert.equal(shared.isDisposed(), true);

  // Also cover error thrown by owned shared.dispose() being collected into AggregateError.
  const sharedFake2 = createFakeWebGLCanvas();
  const lc2 = cryChart({ sharedContextOptions: { canvas: sharedFake2.canvas } });
  const owned2 = lc2.getSharedContext()!;
  owned2.dispose = () => {
    throw new Error("shared dispose failure");
  };
  assert.throws(() => lc2.dispose(), AggregateError);
});

apiTest(
  "default cryChart() and cryChart({ license }) keep getSharedContext() undefined and use original path",
  ["cryChart", "cryChart().getSharedContext"],
  (t) => {
    const dom = sharedChartDocument(t, { dpr: 1, allowDataCanvasWebGL2: true });
    const lcDefault = cryChart();
    assert.equal(lcDefault.getSharedContext(), undefined);
    lcDefault.ChartXY({ container: dom.makeContainer(300, 200) });
    assert.equal(dom.webgl2Calls.length, 1);
    lcDefault.dispose();

    const lcLicensed = cryChart({ license: "test-key" });
    assert.equal(lcLicensed.getSharedContext(), undefined);
    lcLicensed.ChartXY({ container: dom.makeContainer(300, 200) });
    assert.equal(dom.webgl2Calls.length, 2);
    lcLicensed.dispose();
  },
);

test("direct Dashboard with sharedContext shares across ChartXY/Polar and skips Pie and Chart3D", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1, allowDataCanvasWebGL2: true });
  const sharedFake = createFakeWebGLCanvas();
  const shared = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const dash = new Dashboard({
    container: dom.makeContainer(600, 400),
    numberOfColumns: 2,
    numberOfRows: 2,
    sharedContext: shared,
  });
  const xy = dash.createChartXY({ columnIndex: 0, rowIndex: 0 });
  const polar = dash.createPolar({ columnIndex: 1, rowIndex: 0 });
  const pie = dash.createPie({ columnIndex: 0, rowIndex: 1 });
  const c3d = dash.createChart3D({ columnIndex: 1, rowIndex: 1 });

  assert.equal(shared.getChartCount(), 2);
  assert.equal(xy.getRenderStats().backend, "webgl2");
  assert.equal(polar.getRenderStats().backend, "webgl2");
  assert.ok(pie);
  assert.equal(c3d.getRenderStats().backend, "webgl2-3d");
  assert.equal(dom.webgl2Calls.length, 1);

  dash.dispose();
  assert.equal(shared.getChartCount(), 0);
  shared.dispose();
});

apiTest(
  "createCRYChartAdapter forwards sharedContext to its underlying ChartXY",
  ["createCRYChartAdapter"],
  (t) => {
    const dom = sharedChartDocument(t, { dpr: 1, allowDataCanvasWebGL2: true });
    const sharedFake = createFakeWebGLCanvas();
    const shared = new SharedWebGLContext({ canvas: sharedFake.canvas });

    const adapter = createCRYChartAdapter(dom.makeContainer(400, 300), {
      title: "Shared Adapter",
      sharedContext: shared,
    });
    assert.equal(shared.getChartCount(), 1);
    assert.equal(dom.webgl2Calls.length, 0);
    assert.equal(adapter.getChart().getRenderStats().backend, "webgl2");

    adapter.dispose();
    assert.equal(shared.getChartCount(), 0);
    shared.dispose();
  },
);
