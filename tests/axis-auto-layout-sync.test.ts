import test from "node:test";
import assert from "node:assert/strict";
import { Axis, type AxisHost } from "../src/axis.js";
import {
  mergeConservativeAxisCanvasLayout,
  type AxisCanvasLayout,
  type AxisCanvasMetrics,
} from "../src/axis-canvas.js";
import { ChartXY, type ChartXYLayoutChangedEvent } from "../src/chart.js";
import {
  AxisScrollStrategies,
  AxisTickStrategies,
  FontSettings,
} from "../src/core/styles.js";
import { chartDocument } from "./helpers/chart-document.js";

function formatMicro(value: number): string {
  if (Math.abs(value) < 1e-12) return "0";
  const scaled = Math.round(value * 1e6);
  return `${scaled}µ`;
}

function lastFrameTextLayout(underlay: any) {
  const calls: Array<{ name: string; args: any[] }> = underlay.drawing.calls;
  let startIndex = 0;
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i]!.name === "clearRect") {
      startIndex = i;
      break;
    }
  }
  const labels = new Map<string, { x: number; y: number }>();
  const titles = new Map<string, { x: number; y: number }>();
  let tx = 0;
  let ty = 0;
  let rotated = false;
  for (let i = startIndex; i < calls.length; i++) {
    const call = calls[i]!;
    if (call.name === "translate") {
      tx = Number(call.args[0]);
      ty = Number(call.args[1]);
      rotated = false;
    } else if (call.name === "rotate") {
      rotated = Math.abs(Number(call.args[0])) > 1e-6;
    } else if (call.name === "fillText") {
      const text = String(call.args[0]);
      if (rotated) {
        titles.set(text, { x: tx, y: ty });
        rotated = false;
      } else {
        labels.set(text, { x: Number(call.args[1]), y: Number(call.args[2]) });
      }
    }
  }
  return { labels, titles };
}

test("Scope auto-fit transition from single '0' tick to '-500µ/0/500µ' and back stays overlap-free in one frame", (t) => {
  const { host, frames } = chartDocument(t);
  const chart = new ChartXY({
    container: host,
    renderer: "canvas2d",
    legend: { visible: false },
  })
    .setTitle("")
    .resize(720, 220);
  const layoutEvents: ChartXYLayoutChangedEvent[] = [];
  try {
    chart.addEventListener("layoutchange", (e) => layoutEvents.push(e));
    const axisX = chart
      .getDefaultAxisX()
      .setInterval({ start: 0, end: 0.2, stopAxisAfter: true });
    const axisY = chart
      .getDefaultAxisY()
      .setTitle("Scope(V peak)")
      .setTitleFont(new FontSettings({ size: 14 }))
      .setMarginAfterTicks(7)
      .setScrollMargins(0)
      .setScrollStrategy(AxisScrollStrategies.fitting)
      .setTickStrategy(AxisTickStrategies.Numeric, (s) =>
        s.setFormattingFunction((v: number) => formatMicro(v)),
      );
    axisX.setTitle("Time(s)");
    const line = chart.addLineSeries();

    // Frame 1: spike pushes fitted span > 1414.2u -> niceNumericStep jumps to 1m -> only tick is '0'.
    line.add([
      { x: 0, y: -8.0e-4 },
      { x: 0.2, y: 7.5e-4 },
    ]);
    chart.renderNow();
    frames.clear();
    layoutEvents.length = 0;

    const underlay = chart.underlay as any;
    const frame1 = lastFrameTextLayout(underlay);
    assert.deepEqual([...frame1.labels.keys()].filter((k) => k === "0" || k.includes("µ")), ["0"]);
    const narrowPlotLeft = chart.plot.left;

    // Frame 2: spike subsides -> span drops to ~1100u -> ticks become '-500µ', '0', '500µ'.
    line.clear().add([
      { x: 0, y: -5.5e-4 },
      { x: 0.2, y: 5.5e-4 },
    ]);
    // Clear the rAF scheduled by line.clear()/add() so we test what renderNow() itself queues.
    frames.clear();
    layoutEvents.length = 0;

    chart.renderNow();

    const frame2 = lastFrameTextLayout(underlay);
    assert.ok(frame2.labels.has("-500µ"), "expected -500µ tick label");
    assert.ok(frame2.labels.has("500µ"), "expected 500µ tick label");
    const titlePos = frame2.titles.get("Scope(V peak)");
    assert.ok(titlePos, "expected Y-axis title");
    const widestTick = frame2.labels.get("-500µ")!;
    // recordingChartContext measures each char as 6px; tick labels are right-aligned at widestTick.x.
    const widestTickLeftEdge = widestTick.x - "-500µ".length * 6;
    const titleRightEdge = titlePos.x + (14 * 0.8) / 2;
    assert.ok(
      titleRightEdge <= widestTickLeftEdge - 7 + 1e-6,
      `title right edge (${titleRightEdge}) must clear widest tick left edge (${widestTickLeftEdge}) by marginAfterTicks=7`,
    );
    assert.ok(
      chart.plot.left > narrowPlotLeft,
      `plot.left (${chart.plot.left}) should expand in the same frame from ${narrowPlotLeft}`,
    );
    assert.equal(layoutEvents.length, 1, "renderNow() should publish final layoutchange once");
    assert.equal(layoutEvents[0]!.margins.left, chart.plot.left);
    assert.equal(
      frames.size,
      0,
      "normal auto-fit consumed in renderNow() must not schedule a redundant rAF",
    );

    // Frame 3 (symmetric reverse): return to spike -> single tick '0' tightens plot.left in the same frame.
    line.clear().add([
      { x: 0, y: -8.0e-4 },
      { x: 0.2, y: 7.5e-4 },
    ]);
    frames.clear();
    layoutEvents.length = 0;

    chart.renderNow();
    assert.equal(
      chart.plot.left,
      narrowPlotLeft,
      "plot.left should tighten back in the same frame when returning to single '0' tick",
    );
    assert.equal(layoutEvents.length, 1);
    assert.equal(layoutEvents[0]!.margins.left, narrowPlotLeft);
    assert.equal(frames.size, 0);
  } finally {
    chart.dispose();
  }
});

test("cross-axis pixel scroll margins recalibrate when Y-axis auto-fit narrows plot.width", (t) => {
  const scenarios: Array<{
    name: string;
    setupX: (axisX: Axis) => void;
    expectedStopped: boolean;
  }> = [
    {
      name: "active fitting",
      setupX: (axisX) => {
        axisX
          .setScrollMargins(20)
          .setScrollStrategy(AxisScrollStrategies.fitting);
      },
      expectedStopped: false,
    },
    {
      name: "empty fit(false, true)",
      setupX: (axisX) => {
        axisX.setScrollMargins(20).fit(false, true);
      },
      expectedStopped: true,
    },
    {
      name: "empty fit(false, false) with disabled scrollStrategy",
      setupX: (axisX) => {
        axisX
          .setScrollMargins(20)
          .setScrollStrategy(undefined)
          .fit(false, false);
      },
      expectedStopped: false,
    },
    {
      name: "empty fit() with default stop policy",
      setupX: (axisX) => {
        axisX.setScrollMargins(20).fit();
      },
      expectedStopped: false,
    },
  ];

  for (const scenario of scenarios) {
    const { host, frames } = chartDocument(t);
    const chart = new ChartXY({
      container: host,
      renderer: "canvas2d",
      legend: { visible: false },
    })
      .setTitle("")
      .resize(480, 260);
    try {
      const axisX = chart.getDefaultAxisX();
      const axisY = chart
        .getDefaultAxisY()
        .setTitle("Y")
        .setScrollMargins(0)
        .setScrollStrategy(AxisScrollStrategies.fitting)
        .setTickStrategy(AxisTickStrategies.Numeric, (s) =>
          s.setFormattingFunction((v: number) =>
            Math.abs(v) > 10 ? `LONG_LABEL_${Math.round(v)}` : "0",
          ),
        );
      const line = chart.addLineSeries();
      scenario.setupX(axisX);
      // Render once while empty so initial layout reflects narrow Y labels ("0").
      chart.renderNow();
      const widthBefore = chart.plot.width;

      // Now add data whose Y ticks become very wide, shrinking plot.width significantly.
      line.add([
        { x: 0, y: 100 },
        { x: 100, y: 1000 },
      ]);
      frames.clear();
      chart.renderNow();

      assert.ok(
        chart.plot.width < widthBefore - 30,
        `${scenario.name}: expected plot.width (${chart.plot.width}) to shrink substantially from ${widthBefore}`,
      );
      assert.equal(axisX.getStopped(), scenario.expectedStopped, `${scenario.name}: stopped state`);
      // Verify actual pixel margin on X against final plot.width.
      const iv = axisX.getInterval();
      const span = iv.end - iv.start;
      const startMarginPx = ((0 - iv.start) / span) * chart.plot.width;
      const endMarginPx = ((iv.end - 100) / span) * chart.plot.width;
      assert.ok(
        Math.abs(startMarginPx - 20) < 0.05 && Math.abs(endMarginPx - 20) < 0.05,
        `${scenario.name}: expected ~20px margins, got start=${startMarginPx.toFixed(3)}, end=${endMarginPx.toFixed(3)}`,
      );
      assert.equal(frames.size, 0, `${scenario.name}: no redundant rAF`);
    } finally {
      chart.dispose();
    }
  }
});

test("listener invalidations during intervalchange, layoutchange, and render are preserved and error-safe", (t) => {
  // 1) Y intervalchange appends out-of-range X data -> follow-up rAF scheduled and X fits on next frame.
  {
    const { host, frames } = chartDocument(t);
    const chart = new ChartXY({
      container: host,
      renderer: "canvas2d",
      legend: { visible: false },
    }).setTitle("");
    try {
      const axisX = chart.getDefaultAxisX().setScrollStrategy(AxisScrollStrategies.fitting);
      const axisY = chart.getDefaultAxisY().setScrollStrategy(AxisScrollStrategies.fitting);
      const line = chart.addLineSeries();
      line.add([
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ]);
      chart.renderNow();

      let appended = false;
      axisY.onIntervalChange(() => {
        if (!appended) {
          appended = true;
          line.add({ x: 100, y: 20 });
        }
      });

      line.add({ x: 10, y: 20 });
      frames.clear();
      chart.renderNow();
      assert.equal(appended, true);
      assert.equal(frames.size, 1, "data append inside intervalchange must schedule a follow-up rAF");
      const [cb] = [...frames.values()];
      frames.clear();
      cb!(16);
      assert.ok(axisX.getInterval().end >= 100, "follow-up frame must fit X to data appended in intervalchange");
    } finally {
      chart.dispose();
    }
  }

  // 2) Same-axis intervalchange nested setInterval() wins and schedules follow-up render.
  {
    const { host, frames } = chartDocument(t);
    const chart = new ChartXY({
      container: host,
      renderer: "canvas2d",
      legend: { visible: false },
    }).setTitle("");
    try {
      const axisY = chart.getDefaultAxisY().setScrollStrategy(AxisScrollStrategies.fitting);
      const line = chart.addLineSeries();
      line.add([
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ]);
      chart.renderNow();

      let overridden = false;
      axisY.onIntervalChange(() => {
        if (!overridden) {
          overridden = true;
          axisY.setInterval({ start: -50, end: 50, stopAxisAfter: true });
        }
      });

      line.add({ x: 11, y: 20 });
      frames.clear();
      chart.renderNow();
      assert.deepEqual(axisY.getInterval(), { start: -50, end: 50 });
      assert.equal(axisY.getStopped(), true);
      assert.equal(frames.size, 1, "nested setInterval inside intervalchange must not be suppressed");
    } finally {
      chart.dispose();
    }
  }

  // 3) One-shot render listener calling axis.fit(false, true) schedules follow-up rAF.
  {
    const { host, frames } = chartDocument(t);
    const chart = new ChartXY({
      container: host,
      renderer: "canvas2d",
      legend: { visible: false },
    }).setTitle("");
    try {
      const axisY = chart.getDefaultAxisY().setInterval({ start: 0, end: 1, stopAxisAfter: true });
      chart.addLineSeries().add([
        { x: 0, y: 0 },
        { x: 10, y: 500 },
      ]);
      let ran = false;
      chart.on("render", () => {
        if (!ran) {
          ran = true;
          axisY.fit(false, true);
        }
      });
      frames.clear();
      chart.renderNow();
      assert.equal(ran, true);
      assert.ok(axisY.getInterval().end >= 500);
      assert.equal(frames.size, 1, "axis.fit() inside render listener must schedule a follow-up rAF");
    } finally {
      chart.dispose();
    }
  }

  // 4) layoutchange listener calling setPadding() schedules follow-up rAF.
  {
    const { host, frames } = chartDocument(t);
    const chart = new ChartXY({
      container: host,
      renderer: "canvas2d",
      legend: { visible: false },
    }).setTitle("");
    try {
      chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      chart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      let updated = false;
      chart.addEventListener("layoutchange", () => {
        if (!updated) {
          updated = true;
          chart.setPadding({ left: 25 });
        }
      });
      frames.clear();
      chart.renderNow();
      assert.equal(updated, true);
      assert.equal(frames.size, 1, "setPadding() inside layoutchange must schedule a follow-up rAF");
    } finally {
      chart.dispose();
    }
  }

  // 5) intervalchange listener disposing chart exits cleanly without throwing or scheduling rAF.
  {
    const { host, frames } = chartDocument(t);
    const chart = new ChartXY({
      container: host,
      renderer: "canvas2d",
      legend: { visible: false },
    }).setTitle("");
    const axisY = chart.getDefaultAxisY().setScrollStrategy(AxisScrollStrategies.fitting);
    chart.addLineSeries().add([
      { x: 0, y: 0 },
      { x: 10, y: 25 },
    ]);
    axisY.onIntervalChange(() => chart.dispose());
    frames.clear();
    assert.doesNotThrow(() => chart.renderNow());
    assert.equal(chart.disposed, true);
    assert.equal(frames.size, 0);
  }

  // 6) Listener throwing after invalidation does not leave an infinite rAF loop.
  {
    const { host, frames } = chartDocument(t);
    const chart = new ChartXY({
      container: host,
      renderer: "canvas2d",
      legend: { visible: false },
    }).setTitle("");
    try {
      chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      chart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      chart.on("render", () => {
        chart.invalidate();
        throw new Error("boom");
      });
      frames.clear();
      assert.throws(() => chart.renderNow(), /boom/);
      assert.equal(frames.size, 0, "throwing render must clear pending follow-up render");
    } finally {
      chart.dispose();
    }
  }
});

test("first-frame/resize height change stabilizes layout and mergeConservativeAxisCanvasLayout preserves multi-parallel invariants", (t) => {
  // End-to-end height stabilization from default plot.height=392 to short height=190.
  {
    const { host } = chartDocument(t);
    const chart = new ChartXY({
      container: host,
      renderer: "canvas2d",
      legend: { visible: false },
    }).setTitle("");
    // Simulate container resize before first render (default plot.height=392 -> 190).
    chart.resize(640, 190);
    try {
      chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      chart
        .getDefaultAxisY()
        .setTitle("Amp")
        .setMarginAfterTicks(6)
        .setInterval({ start: -6e-4, end: 6e-4, stopAxisAfter: true })
        .setTickStrategy(AxisTickStrategies.Numeric, (s) =>
          s.setFormattingFunction((v: number) => formatMicro(v)),
        );
      chart.renderNow();
      const { labels, titles } = lastFrameTextLayout(chart.underlay);
      const titlePos = titles.get("Amp")!;
      assert.ok(titlePos, "expected Y-axis title");
      const widestLabel = [...labels.entries()]
        .filter(([text]) => text.includes("µ") || text === "0")
        .sort((a, b) => b[0].length - a[0].length)[0];
      assert.ok(widestLabel, "expected Y-axis tick labels");
      const labelLeftEdge = widestLabel[1].x - widestLabel[0].length * 6;
      const titleRightEdge = titlePos.x + (12 * 0.8) / 2;
      assert.ok(
        titleRightEdge <= labelLeftEdge - 6 + 1e-6,
        `converged layout title right (${titleRightEdge}) must clear label left (${labelLeftEdge})`,
      );
    } finally {
      chart.dispose();
    }
  }

  // Group-consistent conservative merge across two same-side iParallel axes swapping widths (80,40) <-> (40,80).
  {
    const hostStub: AxisHost = {
      plot: { width: 400, height: 300 },
      invalidate() {},
      boundsFor() {
        return { start: 0, end: 10 };
      },
    };
    const inner = new Axis(hostStub, "y", { iParallel: 0 });
    const outer = new Axis(hostStub, "y", { iParallel: 1 });
    const font = new FontSettings({ size: 12 });
    const makeMetrics = (laneSize: number, laneOffset: number, lane: number): AxisCanvasMetrics => ({
      measured: true,
      labelFont: font,
      titleFont: font,
      lane,
      laneOffset,
      laneSize,
      labelOffset: 10,
      titleOffset: laneSize - 12,
      tickLength: 4,
      labelWidth: laneSize - 30,
      labelAscent: 9,
      labelDescent: 3,
      titleWidth: 40,
      titleAscent: 9,
      titleDescent: 3,
      rotation: -Math.PI / 2,
    });
    const layoutA: AxisCanvasLayout = {
      contentMargins: { left: 120, right: 0, top: 0, bottom: 0 },
      extraMargins: { left: 12, right: 0, top: 0, bottom: 0 },
      axes: new Map([
        [inner, makeMetrics(80, 0, 0)],
        [outer, makeMetrics(40, 80, 1)],
      ]),
    };
    const layoutB: AxisCanvasLayout = {
      contentMargins: { left: 120, right: 0, top: 0, bottom: 0 },
      extraMargins: { left: 12, right: 0, top: 0, bottom: 0 },
      axes: new Map([
        [inner, makeMetrics(40, 0, 0)],
        [outer, makeMetrics(80, 40, 1)],
      ]),
    };
    const merged = mergeConservativeAxisCanvasLayout(layoutA, layoutB, [], [inner, outer]);
    assert.equal(merged.axes.get(inner)!.laneSize, 80);
    assert.equal(merged.axes.get(inner)!.laneOffset, 0);
    assert.equal(merged.axes.get(outer)!.laneSize, 80);
    assert.equal(merged.axes.get(outer)!.laneOffset, 80);
    assert.equal(merged.contentMargins!.left, 160);
    assert.equal(merged.extraMargins.left, 160 - 2 * 54);
  }
});

test("steady-state stacked axes stay single-pass with underlay cache hits and zero redundant rAF", (t) => {
  const { host, frames } = chartDocument(t);
  const chart = new ChartXY({
    container: host,
    renderer: "canvas2d",
    legend: { visible: false },
  }).setTitle("");
  try {
    const axisX = chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    const topY = chart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
    const bottomY = chart
      .addAxisY({ iStack: -1 })
      .setInterval({ start: -10, end: 10, stopAxisAfter: true });
    const s1 = chart.addLineSeries({ axisX, axisY: topY });
    const s2 = chart.addLineSeries({ axisX, axisY: bottomY });
    s1.add([
      { x: 0, y: 1 },
      { x: 5, y: 5 },
    ]);
    s2.add([
      { x: 0, y: -2 },
      { x: 5, y: 2 },
    ]);

    // Warm initial layout.
    chart.renderNow();

    let topTickCalls = 0;
    let bottomTickCalls = 0;
    const origTop = topY.tickLayout.bind(topY);
    const origBottom = bottomY.tickLayout.bind(bottomY);
    topY.tickLayout = (...args: Parameters<Axis["tickLayout"]>) => {
      topTickCalls++;
      return origTop(...args);
    };
    bottomY.tickLayout = (...args: Parameters<Axis["tickLayout"]>) => {
      bottomTickCalls++;
      return origBottom(...args);
    };

    const underlay = chart.underlay as any;
    const clearsBefore = underlay.drawing.of("clearRect").length;
    frames.clear();

    // Pure data updates on steady stacked axes: each renderNow() must run exactly 1 layout pass
    // (1 tickLayout per axis for measurement; 0 drawAxisCanvas redraws due to underlay cache hit).
    s1.add({ x: 6, y: 4 });
    frames.clear();
    chart.renderNow();
    assert.equal(topTickCalls, 1, "steady stacked topY must not trigger a second layout pass");
    assert.equal(bottomTickCalls, 1, "steady stacked bottomY must not trigger a second layout pass");
    assert.equal(
      underlay.drawing.of("clearRect").length,
      clearsBefore,
      "steady frame must hit underlay cache",
    );
    assert.equal(frames.size, 0, "steady frame must not schedule a follow-up rAF");

    s2.add({ x: 7, y: 3 });
    frames.clear();
    chart.renderNow();
    assert.equal(topTickCalls, 2);
    assert.equal(bottomTickCalls, 2);
    assert.equal(underlay.drawing.of("clearRect").length, clearsBefore);
    assert.equal(frames.size, 0);
  } finally {
    chart.dispose();
  }
});
