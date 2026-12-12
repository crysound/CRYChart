import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoCursorModes, ChartXY, SharedWebGLContext } from '../src/index.js';
import {
  createFakeWebGLCanvas,
  sharedChartDocument,
} from './helpers/fake-shared-webgl.js';

function createMockDOM() {
  const listeners = new Map<string, Array<{ fn: EventListener; options: any }>>();
  let rafCalls = 0;

  function makeCanvas(): any {
    const canvasListeners = new Map<string, Array<{ fn: EventListener; options: any }>>();
    const el: any = {
      tagName: 'CANVAS',
      style: {},
      width: 400,
      height: 300,
      clientWidth: 400,
      clientHeight: 300,
      __listeners: canvasListeners,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 }),
      getContext: (kind: string) =>
        kind === '2d'
          ? {
              save() {},
              restore() {},
              setTransform() {},
              clearRect() {},
              fillRect() {},
              beginPath() {},
              closePath() {},
              rect() {},
              clip() {},
              moveTo() {},
              lineTo() {},
              arc() {},
              stroke() {},
              fill() {},
              strokeRect() {},
              translate() {},
              rotate() {},
              fillText() {},
              measureText: () => ({ width: 20 }),
              setLineDash() {},
              drawImage() {},
              canvas: el,
            }
          : null,
      addEventListener(type: string, fn: EventListener, options?: any) {
        const list = canvasListeners.get(type) ?? [];
        list.push({ fn, options });
        canvasListeners.set(type, list);
      },
      removeEventListener(type: string, fn: EventListener) {
        const list = canvasListeners.get(type);
        if (!list) return;
        const idx = list.findIndex((entry) => entry.fn === fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch(type: string, event: any) {
        let immediateStopped = false;
        if (event && typeof event === 'object' && !event.stopImmediatePropagation) {
          event.stopImmediatePropagation = () => {
            immediateStopped = true;
          };
        }
        for (const entry of [...(canvasListeners.get(type) ?? [])]) {
          if (immediateStopped) break;
          entry.fn(event);
        }
      },
      remove() {},
    };
    return el;
  }

  function makeElement(tag: string): any {
    const elChildren: any[] = [];
    return {
      tagName: tag.toUpperCase(),
      style: {},
      clientWidth: 400,
      clientHeight: 300,
      children: elChildren,
      setAttribute() {},
      getAttribute: () => null,
      removeAttribute() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 }),
      appendChild(child: any) {
        elChildren.push(child);
        return child;
      },
      append(...nodes: any[]) {
        for (const n of nodes) elChildren.push(n);
      },
      addEventListener() {},
      removeEventListener() {},
      remove() {},
    };
  }

  const children: any[] = [];
  const createdCanvases: any[] = [];
  const container: any = {
    tagName: 'DIV',
    style: {},
    clientWidth: 400,
    clientHeight: 300,
    children,
    setAttribute() {},
    getAttribute: () => null,
    removeAttribute() {},
    appendChild(child: any) {
      children.push(child);
      return child;
    },
    append(...nodes: any[]) {
      for (const n of nodes) children.push(n);
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 }),
    addEventListener(type: string, fn: EventListener, options?: any) {
      const list = listeners.get(type) ?? [];
      list.push({ fn, options });
      listeners.set(type, list);
    },
    removeEventListener() {},
  };

  const prevDoc = (globalThis as any).document;
  const prevWin = (globalThis as any).window;
  const prevRaf = (globalThis as any).requestAnimationFrame;
  const prevCancelRaf = (globalThis as any).cancelAnimationFrame;

  (globalThis as any).document = {
    createElement(tag: string) {
      if (tag === 'canvas') {
        const c = makeCanvas();
        createdCanvases.push(c);
        return c;
      }
      return makeElement(tag);
    },
  };
  (globalThis as any).window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
  (globalThis as any).requestAnimationFrame = () => {
    rafCalls++;
    return rafCalls;
  };
  (globalThis as any).cancelAnimationFrame = () => {};

  return {
    container,
    getRafCalls: () => rafCalls,
    resetRafCalls: () => {
      rafCalls = 0;
    },
    getOverlay: () => createdCanvases[createdCanvases.length - 1],
    restore() {
      (globalThis as any).document = prevDoc;
      (globalThis as any).window = prevWin;
      (globalThis as any).requestAnimationFrame = prevRaf;
      (globalThis as any).cancelAnimationFrame = prevCancelRaf;
    },
  };
}

test('ChartXY switches wheel listeners between passive and non-passive based on wheel zoom policy', async () => {
  const dom = createMockDOM();
  const assertAllWheelPassive = (overlay: any, expectedPassive: boolean) => {
    const entries = overlay.__listeners.get('wheel') ?? [];
    assert.equal(entries.length, 3);
    for (const entry of entries) {
      assert.equal(entry.options?.passive, expectedPassive);
    }
  };
  try {
    const chart = new ChartXY({ container: dom.container });
    const overlay = dom.getOverlay();

    // Default XY chart allows wheel zoom -> all 3 wheel listeners are non-passive.
    assertAllWheelPassive(overlay, false);

    // Disabling chart-area wheel zoom alone keeps passive: false while axis-lane wheel zoom remains enabled.
    chart.setUserInteractions({ zoom: { wheel: false } });
    assertAllWheelPassive(overlay, false);

    // Disabling wheel zoom on both chart area and axes (matching OpenTest default) switches all 3 to passive: true.
    chart.setUserInteractions({
      zoom: { wheel: false },
      xAxis: { zoom: { wheel: false } },
      yAxis: { zoom: { wheel: false } },
    });
    assertAllWheelPassive(overlay, true);

    // Re-enabling wheel zoom on an axis switches back to passive: false.
    chart.getDefaultAxisX().setUserInteractions({ zoom: { wheel: {} } });
    assertAllWheelPassive(overlay, false);

    // Disabling axis override returns to passive: true.
    chart.getDefaultAxisX().setUserInteractions(undefined);
    assertAllWheelPassive(overlay, true);

    // Axis-level public wheel listener switches to passive: false even when interactions are disabled.
    chart.setUserInteractions(false);
    const axisWheel = (e: Event) => { e.preventDefault(); };
    chart.getDefaultAxisX().addEventListener('wheel', axisWheel);
    assertAllWheelPassive(overlay, false);

    // Removing the axis-level listener returns to passive: true.
    chart.getDefaultAxisX().removeEventListener('wheel', axisWheel);
    assertAllWheelPassive(overlay, true);

    // A once axis wheel listener switches back to passive: true after the dispatch microtask completes.
    chart.renderNow();
    chart.getDefaultAxisX().addEventListener('wheel', () => {}, { once: true });
    assertAllWheelPassive(overlay, false);
    overlay.dispatch('wheel', { clientX: 200, clientY: 290, deltaY: -100, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
    await Promise.resolve();
    assertAllWheelPassive(overlay, true);

    // Disposing the last axis with wheel zoom enabled restores passive: true.
    chart.setUserInteractions({
      zoom: { wheel: false },
      xAxis: { zoom: { wheel: false } },
      yAxis: { zoom: { wheel: false } },
    });
    const extraAxis = chart.addAxisY();
    extraAxis.setUserInteractions({ zoom: { wheel: {} } });
    assertAllWheelPassive(overlay, false);
    extraAxis.dispose();
    assertAllWheelPassive(overlay, true);

    chart.dispose();
  } finally {
    dom.restore();
  }
});

test('ChartXY preserves separate DOM wheel listeners so stopImmediatePropagation halts built-in wheel zoom', () => {
  const dom = createMockDOM();
  try {
    const chart = new ChartXY({ container: dom.container });
    chart.getDefaultAxisX().setInterval({ start: 0, end: 100 });
    chart.renderNow();
    const overlay = dom.getOverlay();
    const before = chart.getDefaultAxisX().getInterval();

    chart.addEventListener('wheel', (event: Event) => {
      event.stopImmediatePropagation();
    });

    overlay.dispatch('wheel', {
      clientX: 200,
      clientY: 150,
      deltaY: -120,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    });

    const after = chart.getDefaultAxisX().getInterval();
    assert.deepEqual(after, before);
    chart.dispose();
  } finally {
    dom.restore();
  }
});

test('ChartXY skips redundant redraws on pointermove when cursor is disabled and hover is unchanged', () => {
  const dom = createMockDOM();
  try {
    const chart = new ChartXY({ container: dom.container });
    chart.setAutoCursorMode(AutoCursorModes.disabled);
    chart.renderNow();
    const overlay = dom.getOverlay();
    let mouseMoveEvents = 0;
    chart.on('mousemove', () => {
      mouseMoveEvents++;
    });

    dom.resetRafCalls();
    overlay.dispatch('pointermove', { clientX: 200, clientY: 150, buttons: 0, pointerId: 1 });
    overlay.dispatch('pointermove', { clientX: 210, clientY: 155, buttons: 0, pointerId: 1 });
    assert.equal(mouseMoveEvents, 2);
    assert.equal(dom.getRafCalls(), 0);

    // Leaving the plot with no active hover or cursor also avoids scheduling a redraw.
    overlay.dispatch('pointerleave', { clientX: 0, clientY: 0, buttons: 0, pointerId: 1 });
    assert.equal(dom.getRafCalls(), 0);

    // Re-enabling auto-cursor schedules redraws on pointermove as expected.
    chart.setAutoCursorMode(AutoCursorModes.snapToClosest);
    chart.renderNow();
    dom.resetRafCalls();
    overlay.dispatch('pointermove', { clientX: 205, clientY: 150, buttons: 0, pointerId: 1 });
    assert.equal(dom.getRafCalls(), 1);

    chart.dispose();
  } finally {
    dom.restore();
  }
});

test('SharedWebGLContext configures IntersectionObserver with default and custom rootMargin', (t) => {
  const dom = sharedChartDocument(t, { dpr: 1 });
  const prevIO = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');
  const seenOptions: Array<IntersectionObserverInit | undefined> = [];
  class FakeIntersectionObserver {
    constructor(_cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      seenOptions.push(options);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    value: FakeIntersectionObserver,
    writable: true,
    configurable: true,
  });
  t.after(() => {
    if (prevIO) Object.defineProperty(globalThis, 'IntersectionObserver', prevIO);
    else Reflect.deleteProperty(globalThis, 'IntersectionObserver');
  });

  const fake1 = createFakeWebGLCanvas();
  const ctx1 = new SharedWebGLContext({ canvas: fake1.canvas, cullOffscreen: true });
  const chart1 = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: ctx1 });

  const fake2 = createFakeWebGLCanvas();
  const ctx2 = new SharedWebGLContext({ canvas: fake2.canvas, cullOffscreen: true, rootMargin: '200px 0px' });
  const chart2 = new ChartXY({ container: dom.makeContainer(400, 300), sharedContext: ctx2 });

  assert.equal(seenOptions.length, 2);
  assert.deepEqual(seenOptions[0], { threshold: 0, rootMargin: '120px 0px' });
  assert.deepEqual(seenOptions[1], { threshold: 0, rootMargin: '200px 0px' });

  chart1.dispose();
  chart2.dispose();
  ctx1.dispose();
  ctx2.dispose();
});
