import test from "node:test";
import assert from "node:assert/strict";
import { ChartXY, SharedWebGLContext } from "../src/index.js";
import {
  createFakeWebGLCanvas,
  sharedChartDocument,
} from "./helpers/fake-shared-webgl.js";

function installFakeIntersectionObserver(t: test.TestContext) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
  const instances: FakeIntersectionObserver[] = [];

  class FakeIntersectionObserver {
    readonly observed: Element[] = [];
    readonly unobserved: Element[] = [];
    disconnected = false;
    constructor(
      private readonly callback: IntersectionObserverCallback,
      readonly options?: IntersectionObserverInit,
    ) {
      instances.push(this);
    }
    observe(target: Element) {
      this.observed.push(target);
    }
    unobserve(target: Element) {
      this.unobserved.push(target);
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger(target: Element, isIntersecting: boolean) {
      this.callback(
        [{ target, isIntersecting } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      );
    }
  }

  Object.defineProperty(globalThis, "IntersectionObserver", {
    value: FakeIntersectionObserver,
    writable: true,
    configurable: true,
  });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, "IntersectionObserver", prev);
    else Reflect.deleteProperty(globalThis, "IntersectionObserver");
  });

  return { instances };
}

test("offscreen shared chart skips scheduling rAF on invalidate", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const io = installFakeIntersectionObserver(t);
  const sharedFake = createFakeWebGLCanvas();
  const shared = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const chart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: shared });
  chart.renderNow();
  assert.equal(dom.frames.size, 0);
  assert.equal(io.instances.length, 1);

  io.instances[0]!.trigger(chart.root!, false);
  // Repeated same state is a no-op.
  io.instances[0]!.trigger(chart.root!, false);
  // Unknown target entry is ignored.
  io.instances[0]!.trigger({} as Element, false);

  chart.invalidate();
  assert.equal(dom.frames.size, 0);

  chart.dispose();
  shared.dispose();
});

test("returning to viewport after multiple offscreen invalidates schedules exactly one frame and clears deferred state", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const io = installFakeIntersectionObserver(t);
  const sharedFake = createFakeWebGLCanvas();
  const shared = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const chart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: shared });
  chart.renderNow();
  assert.equal(dom.frames.size, 0);

  io.instances[0]!.trigger(chart.root!, false);
  chart.invalidate();
  chart.invalidate();
  chart.invalidate();
  assert.equal(dom.frames.size, 0);
  assert.equal((chart as any).sharedDeferred, true);

  io.instances[0]!.trigger(chart.root!, true);
  assert.equal(dom.frames.size, 1);
  assert.equal((chart as any).sharedDeferred, false);

  // Returning to viewport when no invalidate occurred does not schedule a frame.
  chart.renderNow();
  io.instances[0]!.trigger(chart.root!, false);
  io.instances[0]!.trigger(chart.root!, true);
  assert.equal(dom.frames.size, 0);

  chart.dispose();
  shared.dispose();
});

test("going offscreen cancels a pending rAF and reschedules one frame upon re-entering viewport", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const io = installFakeIntersectionObserver(t);
  const sharedFake = createFakeWebGLCanvas();
  const shared = new SharedWebGLContext({ canvas: sharedFake.canvas });

  let cancelled = 0;
  const origCancel = globalThis.cancelAnimationFrame;
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    value: (id: number) => {
      cancelled++;
      return origCancel(id);
    },
    writable: true,
    configurable: true,
  });

  const chart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: shared });
  // Constructor scheduled an initial rAF frame.
  assert.equal(dom.frames.size, 1);

  io.instances[0]!.trigger(chart.root!, false);
  assert.equal(cancelled, 1);
  assert.equal(dom.frames.size, 0);

  io.instances[0]!.trigger(chart.root!, true);
  assert.equal(dom.frames.size, 1);

  chart.dispose();
  shared.dispose();
});

test("explicit renderNow and captureFrame continue working while chart is offscreen", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const io = installFakeIntersectionObserver(t);
  const sharedFake = createFakeWebGLCanvas();
  const shared = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const chart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: shared });
  chart.addLineSeries().appendSamples({ x: [0, 1], y: [0, 1] });
  chart.renderNow();
  const blitsBefore = shared.getStats().blits;

  io.instances[0]!.trigger(chart.root!, false);
  chart.renderNow();
  assert.equal(shared.getStats().blits, blitsBefore + 1);

  const blob = chart.captureFrame();
  assert.equal(blob instanceof Blob, true);
  assert.equal(shared.getStats().blits, blitsBefore + 2);

  chart.dispose();
  shared.dispose();
});

test("cullOffscreen: false does not construct an IntersectionObserver", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const io = installFakeIntersectionObserver(t);
  const sharedFake = createFakeWebGLCanvas();
  const shared = new SharedWebGLContext({
    canvas: sharedFake.canvas,
    cullOffscreen: false,
  });

  const chart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: shared });
  assert.equal(io.instances.length, 0);

  chart.dispose();
  shared.dispose();
});

test("missing global IntersectionObserver works without error as if culling is disabled", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const prev = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
  Reflect.deleteProperty(globalThis, "IntersectionObserver");
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, "IntersectionObserver", prev);
  });

  const sharedFake = createFakeWebGLCanvas();
  const shared = new SharedWebGLContext({ canvas: sharedFake.canvas });
  const chart = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: shared });
  chart.renderNow();
  assert.equal(shared.getStats().offscreenCharts, 0);
  chart.invalidate();
  assert.equal(dom.frames.size, 1);

  chart.dispose();
  shared.dispose();
});

test("offscreenCharts stats and observer unobserve/disconnect lifecycle are cleaned up properly", (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const io = installFakeIntersectionObserver(t);
  const sharedFake = createFakeWebGLCanvas();
  const shared = new SharedWebGLContext({ canvas: sharedFake.canvas });

  const chartA = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: shared });
  const chartB = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: shared });
  assert.equal(io.instances.length, 1);
  const observer = io.instances[0]!;
  assert.deepEqual(observer.observed, [chartA.root, chartB.root]);

  observer.trigger(chartA.root!, false);
  observer.trigger(chartB.root!, false);
  assert.equal(shared.getStats().offscreenCharts, 2);

  observer.trigger(chartB.root!, true);
  assert.equal(shared.getStats().offscreenCharts, 1);

  chartA.dispose();
  assert.equal(shared.getStats().offscreenCharts, 0);
  assert.deepEqual(observer.unobserved, [chartA.root]);

  chartB.dispose();
  shared.dispose();
  assert.equal(observer.disconnected, true);
});
