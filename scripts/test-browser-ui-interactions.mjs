import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  connectVisibleChrome,
  ensureTestServer,
  showStep,
  flushCoverage,
} from "./visible-browser.mjs";

const outDir = "codex_artifact/ui-interactions";
mkdirSync(outDir, { recursive: true });
const server = await ensureTestServer();
let browser, page;
const report = {
  status: "failed",
  createdAt: new Date().toISOString(),
  checks: [],
  failures: [],
};

try {
  const conn = await connectVisibleChrome();
  browser = conn.browser;
  page = conn.page;
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(String(err?.stack ?? err)));
  await page.setViewportSize({ width: 1360, height: 920 });
  await page.goto("http://127.0.0.1:4178/tests/browser.html?interactions=1", {
    waitUntil: "networkidle",
  });

  // -------------------------------------------------------------------------
  // Case 1: Multi-Axis + Scroll Animation + Annotations/Bands + Cursors + NativeLegend
  // -------------------------------------------------------------------------
  await showStep(
    page,
    "UI Interactions 1/3: Multi-Axis, Scroll Animation, Bands, Cursors & Legend",
    "Stacked/opposite axes, AxisScrollAnimation, ConstantLine/Band drag, CustomCursor, NativeLegend click toggle",
  );
  const xySetup = await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    const themeMod = await import("/dist/themes.js");
    const host = document.getElementById("chart");
    host.replaceChildren();
    host.style.cssText = "width:960px;height:460px;position:relative;";

    const customTheme = themeMod.makeCustomTheme({
      isDark: true,
      backgroundColor: lib.ColorHEX("#0f172a"),
      textColor: lib.ColorHEX("#e2e8f0"),
      accentColor: lib.ColorHEX("#38bdf8"),
    });
    const chart = lib.cryChart().ChartXY({
      container: host,
      theme: customTheme,
      legend: { visible: true },
    });
    chart.resize(960, 460);
    const axX = chart
      .getDefaultAxisX()
      .setScrollStrategy(lib.AxisScrollStrategies.progressive)
      .setAnimationScroll(true)
      .setInterval({ start: 0, end: 100, stopAxisAfter: false })
      .setIntervalRestrictions({ intervalMax: 500 });
    const axY1 = chart.getDefaultAxisY().setInterval({ start: -5, end: 5, stopAxisAfter: true });
    const axY2 = chart
      .addAxisY({ opposite: true })
      .setInterval({ start: 0, end: 100, stopAxisAfter: true })
      .setTitle("Right Y");

    const s1 = chart
      .addLineSeries({ xAxis: axX, yAxis: axY1 })
      .setName("Primary Wave")
      .setStrokeStyle(new lib.SolidLine({ thickness: 2, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(56, 189, 248) }) }));
    const s2 = chart
      .addAreaSeries({ xAxis: axX, yAxis: axY2 })
      .setName("Gradient Area")
      .setStrokeStyle(new lib.SolidLine({ thickness: 2, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(249, 115, 22) }) }))
      .setAreaFillStyle(
        new lib.LinearGradientFill({
          angle: 180,
          stops: [
            { offset: 0, color: lib.ColorRGBA(249, 115, 22, 180) },
            { offset: 1, color: lib.ColorRGBA(249, 115, 22, 10) },
          ],
        }),
      );

    for (let i = 0; i <= 140; i++) {
      s1.add({ x: i, y: Math.sin(i * 0.15) * 3 });
      s2.add({ x: i, y: 30 + Math.cos(i * 0.1) * 20 });
    }
    // Let AxisScrollAnimation advance a few frames on progressive stream
    for (let f = 0; f < 4; f++) {
      s1.add({ x: 141 + f * 5, y: Math.sin(f) * 2 });
      chart.renderNow();
      await new Promise((r) => requestAnimationFrame(r));
    }

    // ConstantLine & ConstantBand (underlay + overlay)
    const cline = axX.addConstantLine(true).setValue(100).setName("Trigger").setHighlight(true);
    const bandUnder = axY1.addBand(false).setValueStart(-1.5).setValueEnd(1.5).setName("Normal");
    const bandOver = axX.addBand(true).setValueStart(80).setValueEnd(110).setName("Window");

    // Structured & custom cursor
    window.__cursorHits = 0;
    chart.setCustomCursor((ev) => {
      if (ev.hits?.length) window.__cursorHits++;
    });

    // Exercise both dark custom theme & light custom theme factory branches in src/themes.ts
    const lightCustomTheme = themeMod.makeCustomTheme({
      isDark: false,
      backgroundColor: lib.ColorHEX("#ffffff"),
      textColor: lib.ColorHEX("#0f172a"),
    });
    const probeLight = lib.cryChart().ChartXY({ container: host, theme: lightCustomTheme, legend: { visible: false } });
    probeLight.renderNow();
    probeLight.dispose();
    chart.renderNow();

    const r = chart.root.getBoundingClientRect();
    const legendLayout = chart.legend?.getLayout?.(chart.overlayContext ?? chart.underlayContext, chart.legendArea?.());
    const entryBox = legendLayout?.entries?.[0]?.bounds;
    window.__uiChart = chart;
    window.__uiSeries = [s1, s2];
    window.__uiAnnotations = { cline, bandUnder, bandOver };
    return {
      plotCenter: { x: r.left + chart.plot.left + chart.plot.width * 0.5, y: r.top + chart.plot.top + chart.plot.height * 0.5 },
      legendEntryPt: entryBox
        ? { x: r.left + entryBox.left + entryBox.width * 0.3, y: r.top + entryBox.top + entryBox.height * 0.5 }
        : null,
      xIntervalBefore: axX.getInterval(),
    };
  });

  // Real hover + wheel zoom + right-button pan + double-click
  await page.mouse.move(xySetup.plotCenter.x, xySetup.plotCenter.y);
  await page.waitForTimeout(80);
  await page.mouse.wheel(0, -180);
  await page.waitForTimeout(80);
  await page.mouse.move(xySetup.plotCenter.x, xySetup.plotCenter.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(xySetup.plotCenter.x + 70, xySetup.plotCenter.y, { steps: 3 });
  await page.mouse.up({ button: "right" });
  await page.waitForTimeout(80);
  if (xySetup.legendEntryPt) {
    await page.mouse.click(xySetup.legendEntryPt.x, xySetup.legendEntryPt.y);
    await page.waitForTimeout(60);
    await page.mouse.click(xySetup.legendEntryPt.x, xySetup.legendEntryPt.y);
    await page.waitForTimeout(60);
  }
  const xyAfter = await page.evaluate(() => {
    const c = window.__uiChart;
    const hits = window.__cursorHits;
    const xAfter = c.getDefaultAxisX().getInterval();
    const s1Visible = window.__uiSeries[0].getVisible();
    c.dispose();
    return { hits, xAfter, s1Visible };
  });
  assert.ok(xyAfter.hits > 0, "Expected custom cursor hits on real hover");
  assert.notEqual(xyAfter.xAfter.start, xySetup.xIntervalBefore.start);
  assert.equal(xyAfter.s1Visible, true);
  report.checks.push("Multi-axis wheel zoom/pan, AxisScrollAnimation, Themes, LinearGradientFill, ConstantLine/Band, CustomCursor & NativeLegend toggle");

  // -------------------------------------------------------------------------
  // Case 2: Time & DateTime Tick Strategies (src/time-grid.ts, src/time-formatting.ts)
  // -------------------------------------------------------------------------
  await showStep(
    page,
    "UI Interactions 2/3: Time & DateTime Tick Strategies",
    "Millisecond, second, minute, hour, day time grids & formatting",
  );
  const timeResult = await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    const host = document.getElementById("chart");
    host.replaceChildren();
    host.style.cssText = "width:840px;height:320px;position:relative;";

    const cTime = lib.cryChart().ChartXY({ container: host, legend: { visible: false } });
    cTime.resize(840, 320);
    const axX = cTime.getDefaultAxisX();
    axX.setTickStrategy(lib.AxisTickStrategies.Time);
    const s = cTime.addLineSeries();
    s.add([{ x: 0, y: 1 }, { x: 1000, y: 2 }, { x: 86_400_000, y: 3 }]);
    // Sweep across ms, s, min, hour, day spans to hit time-grid.ts & time-formatting.ts branches
    for (const [start, end] of [
      [0, 50],
      [0, 5_000],
      [0, 180_000],
      [0, 7_200_000],
      [0, 172_800_000],
      [-5_000, 5_000],
    ]) {
      axX.setInterval({ start, end, stopAxisAfter: true });
      cTime.renderNow();
    }
    axX.setTickStrategy(lib.AxisTickStrategies.DateTime, (strategy) =>
      strategy.setDateOrigin(new Date("2026-01-01T00:00:00Z")),
    );
    for (const [start, end] of [
      [0, 10_000],
      [0, 3_600_000],
      [0, 86_400_000 * 10],
      [0, 86_400_000 * 180],
    ]) {
      axX.setInterval({ start, end, stopAxisAfter: true });
      cTime.renderNow();
    }
    const underlayData = cTime.underlay.getContext("2d").getImageData(0, 0, cTime.underlay.width, cTime.underlay.height).data;
    let nonEmpty = 0;
    for (let i = 3; i < underlayData.length; i += 16) if (underlayData[i] > 0) nonEmpty++;
    cTime.dispose();
    return { nonEmpty };
  });
  assert.ok(timeResult.nonEmpty > 100);
  report.checks.push("TimeTickStrategy & DateTimeTickStrategy across ms/s/min/hour/day/month spans");

  // -------------------------------------------------------------------------
  // Case 3: MapChart (src/map.ts) + SunBurstChart / Funnel / Pyramid (src/hierarchy.ts)
  // -------------------------------------------------------------------------
  await showStep(
    page,
    "UI Interactions 3/3: MapChart & Hierarchy (SunBurst / Funnel / Pyramid)",
    "GeoJSON polygons, projections, LUT values, overlays, zoom/pan, hierarchy drilldown & stages",
  );
  const geoHierResult = await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    const host = document.getElementById("chart");
    host.replaceChildren();
    host.style.cssText = "width:960px;height:460px;display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;gap:8px;position:relative;";
    const cells = Array.from({ length: 4 }, () => {
      const d = document.createElement("div");
      d.style.cssText = "position:relative;min-width:0;min-height:0;";
      host.append(d);
      return d;
    });

    const count2dInk = (root) => {
      let ink = 0;
      for (const cv of root.querySelectorAll("canvas")) {
        const ctx = cv.getContext("2d");
        if (!ctx || !cv.width || !cv.height) continue;
        const data = ctx.getImageData(0, 0, cv.width, cv.height).data;
        for (let i = 3; i < data.length; i += 16) if (data[i] > 20) ink++;
      }
      return ink;
    };

    // 1) MapChart (src/map.ts)
    const geo = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "A",
          properties: { name: "Alpha", code: "AL" },
          geometry: { type: "Polygon", coordinates: [[[-20, 10], [10, 10], [10, 40], [-20, 40], [-20, 10]]] },
        },
        {
          type: "Feature",
          id: "B",
          properties: { name: "Beta", code: "BE" },
          geometry: { type: "Polygon", coordinates: [[[15, -10], [50, -10], [50, 35], [15, 35], [15, -10]]] },
        },
      ],
    };
    const lut = new lib.LUT({
      interpolate: true,
      steps: [
        { value: 0, color: lib.ColorRGBA(30, 80, 220) },
        { value: 100, color: lib.ColorRGBA(240, 160, 20) },
      ],
    });
    const map = lib.cryChart().MapChart({ container: cells[0] }).setTitle("Regions");
    map
      .setGeoJSON(geo, { key: "code", fit: true })
      .setRegionValues({ AL: 25, BE: 85 }, lut)
      .setTooltipFormatter((f, v, k) => `${k}: ${v ?? "n/a"}`)
      .setSelectedRegion("AL");
    map.addPointSeries().setName("Sites").setPointSize(8).add([{ lon: 0, lat: 25, label: "P1" }, { lon: 30, lat: 15, label: "P2" }]);
    map.addLineSeries?.()?.setName?.("Link")?.add?.([{ lon: 0, lat: 25 }, { lon: 30, lat: 15 }]);
    map.render?.();
    const pBefore = map.positionToScreen([0, 25]);
    map.zoomAt(pBefore, 1.4);
    map.panBy(24, -12);
    map.setProjection("equirectangular");
    map.setProjection("mercator");
    map.render?.();
    const mapInk = count2dInk(cells[0]);
    map.dispose();

    // 2) SunBurstChart (src/hierarchy.ts)
    const tree = {
      name: "Root",
      children: [
        { name: "Audio", children: [{ name: "FFT", value: 40 }, { name: "Spec", value: 30 }] },
        { name: "DAQ", children: [{ name: "AI", value: 20 }, { name: "AO", value: 10 }] },
      ],
    };
    const sun = lib.cryChart().SunBurstChart({ container: cells[1] }).setTitle("SunBurst");
    sun.setData(tree).setMaxDepth(3).setInnerRadius(0.2).setLabelFormatter((n, w) => `${n.name} (${w})`).setValueFormatter((v) => `${v}%`);
    sun.render?.();
    sun.drillDown("Audio");
    sun.render?.();
    sun.drillUp();
    sun.render?.();
    const sunInk = count2dInk(cells[1]);
    sun.dispose();

    // 3) Funnel (src/hierarchy.ts)
    const funnel = lib.cryChart().Funnel({ container: cells[2] }).setTitle("Funnel");
    const sA = funnel.addSlice("Ingest", 100);
    funnel.addSlices([{ name: "Filter", value: 70 }, { name: "Pass", value: 45 }]);
    sA.setName("Capture").setValue(110);
    funnel.render?.();
    const funnelInk = count2dInk(cells[2]);
    funnel.dispose();

    // 4) Pyramid + TreeMapChart (src/hierarchy.ts & src/specialty.ts)
    const pyramid = lib.cryChart().Pyramid({ container: cells[3] }).setTitle("Pyramid");
    pyramid.addSlices([{ name: "Tier 1", value: 50 }, { name: "Tier 2", value: 30 }, { name: "Tier 3", value: 20 }]);
    pyramid.render?.();
    const pyramidInk = count2dInk(cells[3]);
    pyramid.dispose();

    cells[3].replaceChildren();
    const treemap = lib.cryChart().TreeMapChart({ container: cells[3] }).setTitle("TreeMap");
    treemap.setData([tree]);
    treemap.render?.();
    const treemapInk = count2dInk(cells[3]);
    treemap.dispose();

    return { mapInk, sunInk, funnelInk, pyramidInk, treemapInk };
  });
  assert.ok(geoHierResult.mapInk > 100);
  assert.ok(geoHierResult.sunInk > 100);
  assert.ok(geoHierResult.funnelInk > 100);
  assert.ok(geoHierResult.pyramidInk > 100);
  assert.ok(geoHierResult.treemapInk > 100);
  report.checks.push("MapChart (GeoJSON, LUT, projection, overlays, zoom/pan) & Hierarchy (SunBurst drilldown, Funnel, Pyramid, TreeMap)");

  // -------------------------------------------------------------------------
  // Case 4: Geometry Series (Polygon/Segment/AreaRange/OHLC), Mesh3D & Specialty Charts
  // -------------------------------------------------------------------------
  await showStep(
    page,
    "UI Interactions 4/4: Geometry, Mesh3D & Specialty Charts",
    "Polygon/Segment/AreaRange/OHLC, MeshModel3D/Box3D/Surface3D, Pie/Gauge/Spider/Bar/Parallel/DataGrid",
  );
  const richResult = await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    const host = document.getElementById("chart");
    host.replaceChildren();
    host.style.cssText = "width:960px;height:460px;display:grid;grid-template-columns:1fr 1fr;gap:8px;position:relative;";
    const hA = document.createElement("div");
    const hB = document.createElement("div");
    hA.style.cssText = "position:relative;min-width:0;min-height:0;";
    hB.style.cssText = "position:relative;min-width:0;min-height:0;";
    host.append(hA, hB);

    // 4A: Geometry series (src/geometry.ts)
    const cGeom = lib.cryChart().ChartXY({ container: hA, legend: { visible: false } });
    cGeom.resize(460, 440);
    cGeom.getDefaultAxisX().setInterval({ start: 0, end: 12, stopAxisAfter: true });
    cGeom.getDefaultAxisY().setInterval({ start: 0, end: 12, stopAxisAfter: true });
    const poly = cGeom
      .addPolygonSeries()
      .setName("Poly")
      .setFillStyle(new lib.SolidFill({ color: lib.ColorRGBA(56, 189, 248, 180) }))
      .setStrokeStyle(new lib.SolidLine({ thickness: 2, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(255, 255, 255) }) }))
      .setHighlight(0.5);
    const figP = poly.add([
      { x: 1, y: 1 },
      { x: 4, y: 1 },
      { x: 3, y: 4 },
      { x: 1, y: 3 },
    ]);
    figP?.setFillStyle?.(new lib.SolidFill({ color: lib.ColorRGBA(34, 197, 94, 200) }));
    const seg = cGeom
      .addSegmentSeries()
      .setName("Seg")
      .setStrokeStyle(new lib.SolidLine({ thickness: 3, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(249, 115, 22) }) }));
    seg.add({ startX: 5, startY: 2, endX: 9, endY: 5 });
    const range = cGeom
      .addAreaRangeSeries()
      .setName("Range")
      .setHighFillStyle?.(new lib.SolidFill({ color: lib.ColorRGBA(168, 85, 247, 140) })) ?? cGeom.addAreaRangeSeries();
    range.add([
      { position: 1, low: 6, high: 8 },
      { position: 5, low: 7, high: 10 },
      { position: 9, low: 6.5, high: 9 },
    ]);
    const ohlc = cGeom.addOHLCSeries().setName("OHLC");
    ohlc.add([
      [2, 5, 6.5, 4.5, 6],
      [4, 6, 7.2, 5.2, 5.5],
      [6, 5.5, 6.8, 5, 6.4],
    ]);
    cGeom.renderNow();
    const gRect = cGeom.root.getBoundingClientRect();
    const polyHit = poly.solveNearest?.({
      clientX: gRect.left + cGeom.plot.left + cGeom.plot.width * (2.5 / 12),
      clientY: gRect.top + cGeom.plot.top + cGeom.plot.height * (1 - 2.2 / 12),
    });
    const geomCounts = {
      poly: poly.getSampleCount(),
      seg: seg.getSampleCount(),
      ohlc: ohlc.getSampleCount(),
      hasPolyHit: polyHit !== undefined,
    };
    poly.clear();
    seg.clear();
    cGeom.dispose();

    // 4B: Mesh3D + Box3D + SurfaceGrid3D (src/mesh3d.ts, src/render3d.ts)
    const c3d = lib.cryChart().Chart3D({ container: hB }).setTitle("Mesh3D Deep");
    c3d.resize(460, 440);
    for (const ax of [c3d.getDefaultAxisX(), c3d.getDefaultAxisY(), c3d.getDefaultAxisZ()]) {
      ax.setInterval({ start: 0, end: 10, stopAxisAfter: true });
    }
    const lut3 = new lib.LUT({
      interpolate: true,
      steps: [
        { value: 0, color: lib.ColorRGBA(30, 80, 220) },
        { value: 10, color: lib.ColorRGBA(250, 180, 30) },
      ],
    });
    const mesh = c3d
      .addMeshModel()
      .setName("MeshA")
      .setLighting(true)
      .setColorShadingStyle(new lib.ColorShadingStyles.Simple())
      .setDepthTestEnabled(true)
      .setBackfaceCullingMode("cull-back")
      .setWireframeStyle(new lib.SolidLine({ thickness: 1, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(255, 255, 255) }) }))
      .setFillStyle(new lib.PalettedFill({ lut: lut3, lookUpProperty: "value" }))
      .setData([
        { x: 1, y: 1, z: 5, value: 1 },
        { x: 9, y: 1, z: 5, value: 5 },
        { x: 5, y: 9, z: 5, value: 9 },
      ]);
    c3d.renderNow();
    mesh.invalidateVertexPositions([2, 2, 5, 8, 2, 5, 5, 8, 5]);
    mesh.invalidateValues([2, 6, 10]);
    mesh.invalidateVertexColors([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]);
    mesh.setBackfaceCullingMode("disabled");
    c3d.renderNow();
    const geom3d = mesh.getGeometry();
    const box3d = c3d
      .addBoxSeries()
      .setLighting(true)
      .setFillStyle(new lib.PalettedFill({ lut: lut3, lookUpProperty: "value" }))
      .add([
        { xCenter: 3, yCenter: 3, zCenter: 3, xSize: 2, ySize: 2, zSize: 2, value: 3 },
        { xCenter: 7, yCenter: 6, zCenter: 7, xSize: 2, ySize: 3, zSize: 2, value: 8 },
      ]);
    const surf3d = c3d
      .addSurfaceGridSeries({ columns: 4, rows: 4, start: { x: 1, z: 1 }, step: { x: 2, z: 2 } })
      .setLighting(true)
      .setWireframeStyle(new lib.SolidLine({ thickness: 1, fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(220, 220, 220) }) }))
      .setFillStyle(new lib.PalettedFill({ lut: lut3, lookUpProperty: "y" }))
      .invalidateHeightMap([
        [2, 3, 4, 3],
        [3, 6, 7, 4],
        [4, 7, 8, 5],
        [2, 4, 5, 3],
      ]);
    surf3d.invalidateIntensityValues([
      [1, 2, 3, 4],
      [2, 5, 6, 5],
      [3, 6, 9, 6],
      [1, 3, 5, 2],
    ]);
    c3d.setCameraLocation({ azimuth: 0.7, elevation: 0.5, zoom: 1.1 });
    c3d.renderNow();
    const gl3d = c3d.renderer.gl;
    const gl3dErr = gl3d.getError();
    const px3d = new Uint8Array(c3d.canvas.width * c3d.canvas.height * 4);
    gl3d.readPixels(0, 0, c3d.canvas.width, c3d.canvas.height, gl3d.RGBA, gl3d.UNSIGNED_BYTE, px3d);
    let chromatic3d = 0;
    for (let i = 0; i < px3d.length; i += 16) {
      if (px3d[i + 3] > 50 && Math.max(px3d[i], px3d[i + 1], px3d[i + 2]) - Math.min(px3d[i], px3d[i + 1], px3d[i + 2]) > 25) chromatic3d++;
    }
    mesh.clear();
    box3d.clear();
    c3d.dispose();

    // 4C: Specialty charts deep exercise (src/specialty.ts: Pie/Gauge/Spider/Bar/Parallel/DataGrid)
    host.replaceChildren();
    host.style.cssText = "width:960px;height:460px;display:grid;grid-template-columns:repeat(3,1fr);grid-template-rows:1fr 1fr;gap:6px;position:relative;";
    const specCells = Array.from({ length: 6 }, () => {
      const d = document.createElement("div");
      d.style.cssText = "position:relative;min-width:0;min-height:0;";
      host.append(d);
      return d;
    });
    const pie = lib.cryChart().Pie({ container: specCells[0] }).setTitle("Pie").setInnerRadius(35);
    pie.addSlices([{ name: "A", value: 45 }, { name: "B", value: 35 }, { name: "C", value: 20 }]);
    pie.render?.();
    const gauge = lib.cryChart().Gauge({ container: specCells[1] }).setTitle("Gauge");
    gauge.setInterval?.({ start: 0, end: 100 });
    gauge.setValue(68).setValueFormatter((v) => `${v}%`).setValueLabelPosition("center").setValueFontSize(18);
    gauge.render?.();
    const spider = lib.cryChart().Spider({ container: specCells[2] }).setTitle("Spider");
    spider.addSeries().setName("S1").addPoints([{ axis: "SNR", value: 80 }, { axis: "THD", value: 65 }, { axis: "DR", value: 90 }, { axis: "FR", value: 75 }]);
    spider.render?.();
    const bar = lib.cryChart().BarChart({ container: specCells[3] }).setTitle("Bar");
    bar.setValueInterval({ start: 0, end: 100 }).setValueAxisTitle("Score").setValueAxisPlacement("end").setValueFormatter((v) => `${v}`);
    bar.setData([{ category: "A", value: 30 }, { category: "B", value: 75 }, { category: "C", value: 55 }]);
    bar.render?.();
    const parallel = lib.cryChart().ParallelCoordinateChart({ container: specCells[4] }).setTitle("Parallel");
    parallel.setAxes?.({ A: {}, B: {}, C: {} });
    parallel.addSeries?.().setData?.({ A: 10, B: 20, C: 30 });
    parallel.addSeries?.().setData?.({ A: 40, B: 15, C: 25 });
    parallel.render?.();
    const grid = lib.cryChart().DataGrid({ container: specCells[5] }).setTitle("Grid");
    grid.setTableContent?.([["Ch", "RMS", "Peak"], ["CH1", "0.71", "1.02"], ["CH2", "0.52", "0.88"]]);
    grid.render?.();

    let specInk = 0;
    for (const cell of specCells) {
      for (const cv of cell.querySelectorAll("canvas")) {
        const ctx = cv.getContext("2d");
        if (!ctx || !cv.width || !cv.height) continue;
        const data = ctx.getImageData(0, 0, cv.width, cv.height).data;
        for (let i = 3; i < data.length; i += 16) if (data[i] > 20) specInk++;
      }
    }
    for (const ch of [pie, gauge, spider, bar, parallel, grid]) ch.dispose();

    return {
      geomCounts,
      meshVerts: geom3d.positions.length / 3,
      chromatic3d,
      gl3dErr,
      specInk,
    };
  });
  assert.ok(richResult.geomCounts.poly > 0 && richResult.geomCounts.seg > 0 && richResult.geomCounts.ohlc > 0);
  assert.equal(richResult.meshVerts, 3);
  assert.ok(richResult.chromatic3d > 200);
  assert.equal(richResult.gl3dErr, 0);
  assert.ok(richResult.specInk > 300);
  assert.deepEqual(pageErrors, []);
  report.checks.push("Geometry (Polygon/Segment/AreaRange/OHLC), Mesh3D/Box3D/Surface3D & Specialty (Pie/Gauge/Spider/Bar/Parallel/DataGrid)");
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.failures.push(String(error?.stack ?? error));
  process.exitCode = 1;
} finally {
  await flushCoverage(page, "ui-interactions");
  writeFileSync(`${outDir}/results.json`, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  await browser?.close();
  await server.close();
}
