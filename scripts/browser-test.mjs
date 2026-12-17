import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  connectVisibleChrome,
  showStep,
  ensureTestServer,
  flushCoverage,
} from "./visible-browser.mjs";
const port = Number(process.env.CRYCHART_PORT ?? 4178);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'CRYCHART_PORT must be a valid TCP port');
const baseURL = `http://127.0.0.1:${port}`;
const service = await ensureTestServer(port);
const directory = process.env.CRYCHART_BROWSER_EVIDENCE ?? "codex_artifact/browser";
mkdirSync(directory, { recursive: true });
const executablePath =
  process.env.CRYCHART_CHROME ??
  [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  ].find(existsSync);
let browser;
const failures = [];
const evidence = {
  checks: [],
  errors: [],
  environment: { node: process.version },
  createdAt: new Date().toISOString(),
};
try {
  const connection = await connectVisibleChrome();
  browser = connection.browser;
  const page = connection.page;
  evidence.environment.visible = true;
  evidence.environment.browser = connection.metadata.Browser;
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  const expectedBundle = sha256(readFileSync('dist/crychart.js'));
  const response = await page.request.get(`${baseURL}/dist/crychart.js`);
  assert.ok(response.ok(), 'The selected server must serve the local CRYChart build');
  assert.equal(sha256(await response.body()), expectedBundle, 'Another workspace/build is using the requested test port');
  evidence.environment.bundleSHA256 = expectedBundle;
  evidence.environment.workspace = process.cwd();
  evidence.environment.baseURL = baseURL;
  await page.setViewportSize({ width: 1100, height: 760 });
  page.on("pageerror", (e) => evidence.errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") evidence.errors.push(m.text());
  });
  await page.goto(`${baseURL}/tests/browser.html`);
  await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    window.lib = lib;
    window.context = lib.cryChart();
    window.chart = window.context.ChartXY({
      container: document.getElementById("chart"),
    });
    window.chart.setTitle("Real browser · WebGL rendering and interaction");
    const c = window.chart;
    c.getDefaultAxisX().setInterval({ start: 0, end: 10 });
    c.getDefaultAxisY().setInterval({ start: 0, end: 10 });
    const s = c
      .addLineSeries()
      .setStrokeStyle(
        new lib.SolidLine({
          fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(255, 70, 50) }),
          thickness: 4,
        }),
      );
    s.add([
      { x: 1, y: 5 },
      { x: 4, y: 5 },
      { x: 5, y: NaN },
      { x: 6, y: 5 },
      { x: 9, y: 5 },
    ]);
    window.series = s;
    c.renderNow();
  });
  const rendered = await page.evaluate(() => {
    const c = window.chart;
    // Read the default framebuffer in the task that renders it, before a
    // browser compositor frame can intervene on the CI graphics backend.
    c.renderNow();
    const gl = c.renderer.gl,
      r = c.plot;
    if (!gl) return { backend: c.renderer.backend };
    const pixel = (x, y) => {
      const p = new Uint8Array(4);
      gl.readPixels(
        Math.round(r.left + (x / 10) * r.width),
        Math.round(c.canvas.height - (r.top + r.height - (y / 10) * r.height)),
        1,
        1,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        p,
      );
      return [...p];
    };
    const extension = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      ...c.getRenderStats(),
      linePixel: pixel(2, 5),
      gapPixel: pixel(5, 5),
      glError: gl.getError(),
      gpu: extension
        ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL)
        : gl.getParameter(gl.RENDERER),
      contextLost: gl.isContextLost(),
      contextAttributes: gl.getContextAttributes(),
      canvasSize: [c.canvas.width,c.canvas.height],
      drawingBufferSize: [gl.drawingBufferWidth,gl.drawingBufferHeight],
      viewport: [...gl.getParameter(gl.VIEWPORT)],
      plot: {...r},
    };
  });
  evidence.environment.render = rendered;
  assert.equal(rendered.backend, "webgl2");
  assert.equal(rendered.glError, 0);
  assert.ok(
    rendered.linePixel[0] > 180 && rendered.linePixel[3] > 200,
    "GPU must render actual red signal pixels",
  );
  assert.equal(rendered.gapPixel[3], 0, "NaN must create a visible gap");
  evidence.checks.push("real WebGL2 pixels and NaN gap");
  const resizedPixels = await page.evaluate(async () => {
    const chart = window.chart, host = document.getElementById("chart");
    const initialHeight = host.clientHeight, pixels = [];
    const gl = chart.canvas.getContext("webgl2");
    // Sample after the chart observes each resize, before the browser paints.
    const observer = new ResizeObserver(() => {
      if (host.clientHeight === initialHeight) return;
      const plot = chart.plot, pixel = new Uint8Array(4);
      gl.readPixels(
        Math.round((plot.left + plot.width * 0.2) * chart.dpr),
        Math.round(chart.canvas.height - (plot.top + plot.height * 0.5) * chart.dpr),
        1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel,
      );
      pixels.push(pixel[0]);
    });
    observer.observe(host);
    try {
      for (let step = 1; step <= 20; step++) {
        await new Promise(requestAnimationFrame);
        window.series.add({ x: 9 + step / 20, y: 5 });
        host.style.height = `${initialHeight - 3 * step}px`;
      }
      await new Promise(requestAnimationFrame);
      return pixels;
    } finally {
      observer.disconnect();
      host.style.removeProperty("height");
    }
  });
  assert.equal(resizedPixels.length, 20);
  assert.ok(resizedPixels.every(red => red > 180), `Signal pixels during resize: ${resizedPixels}`);
  evidence.checks.push("live signal stays visible throughout a continuous resize");
  const denseCanvasStats = await page.evaluate(() => {
    const { ChartXY, SolidLine, SolidFill, ColorRGBA } = window.lib;
    const container = document.createElement("div");
    container.id = "dense-canvas-line";
    container.style.cssText = "position:fixed;top:10px;left:10px;width:330px;height:160px;z-index:100";
    document.body.append(container);
    const chart = new ChartXY({ container, renderer: "canvas2d", legend: { visible: false } });
    window.denseCanvasChart = chart;
    chart.getDefaultAxisX().setInterval({ start: 0, end: 10_000, stopAxisAfter: true });
    chart.getDefaultAxisY().setInterval({ start: -0.16, end: 0.16, stopAxisAfter: true });
    const series = chart.addLineSeries().setStrokeStyle(new SolidLine({
      thickness: 1,
      fillStyle: new SolidFill({ color: ColorRGBA(255, 0, 220) }),
    }));
    const count = 1_920_000;
    series.appendSamples({
      x: Float64Array.from({ length: count }, (_, index) => index / 192),
      y: Float32Array.from({ length: count }, (_, index) => 0.13 * Math.sin(index * Math.PI / 96)),
    });
    chart.renderNow();
    return chart.getRenderStats();
  });
  try {
    const screenshot = await page.locator("#dense-canvas-line").screenshot();
    const bands = await page.evaluate(async (base64) => {
      const blob = await (await fetch("data:image/png;base64," + base64)).blob();
      const bitmap = await createImageBitmap(blob);
      const { width, height } = bitmap;
      const ctx = new OffscreenCanvas(width, height).getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const { data } = ctx.getImageData(0, 0, width, height);
      return [0, 0, 0].map((_, band) => {
        const left = Math.round(width * (0.28 + band * 0.2));
        const right = Math.round(width * (0.38 + band * 0.2));
        let ink = 0;
        for (let y = 0; y < height; y++) for (let x = left; x < right; x++) {
          const i = (y * width + x) * 4;
          if (data[i] > 180 && data[i + 1] < 80 && data[i + 2] > 140) ink++;
        }
        return ink;
      });
    }, screenshot.toString("base64"));
    assert.equal(denseCanvasStats.samples, 1_920_000);
    assert.equal(denseCanvasStats.vertices, 1_920_000);
    assert.ok(bands.every(ink => ink > 50), `Dense Canvas2D signal pixels: ${bands}`);
    assert.ok(denseCanvasStats.drawCalls > 1, "Dense Canvas2D lines must bound native path sizes");
    evidence.checks.push("a 1.92-million-sample Canvas2D waveform paints across its viewport");
  } finally {
    await page.evaluate(() => {
      window.denseCanvasChart.dispose();
      delete window.denseCanvasChart;
      document.getElementById("dense-canvas-line").remove();
    });
  }
  const axisSpacingParity = await page.evaluate(() => {
    const { ChartXY, FontSettings, htmlTextRenderer } = window.lib;
    const mount = (id, textRenderer) => {
      const container = document.createElement("div");
      container.id = id;
      container.style.cssText = "position:fixed;top:10px;left:10px;width:480px;height:280px;z-index:100;font-family:sans-serif;font-size:12px";
      document.body.append(container);
      const chart = new ChartXY({ container, renderer: "canvas2d", legend: { visible: false }, textRenderer })
        .setTitle("")
        .setPadding({ left: 0, right: 4, top: 4, bottom: 0 });
      chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true }).setTitle("Time(s)").setTitleFont(new FontSettings({ size: 14 })).setMarginAfterTicks(7);
      chart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true }).setTitle("Acquired Background Waveform(FS)").setTitleFont(new FontSettings({ size: 14 })).setMarginAfterTicks(7);
      chart.renderNow();
      const plot = { ...chart.plot };
      chart.dispose();
      container.remove();
      return plot;
    };
    return {
      plain: mount("axis-spacing-plain", null),
      html: mount("axis-spacing-html", htmlTextRenderer),
    };
  });
  assert.ok(axisSpacingParity.plain.left < 68, `Non-HTML Canvas2D left margin should stay compact (< 68px vs legacy 81px), got ${axisSpacingParity.plain.left}`);
  assert.ok(Math.abs(axisSpacingParity.plain.left - axisSpacingParity.html.left) <= 2, `Non-HTML and HTML left margins diverged: ${JSON.stringify(axisSpacingParity)}`);
  assert.ok(Math.abs(axisSpacingParity.plain.height - axisSpacingParity.html.height) <= 2, `Non-HTML and HTML plot heights diverged: ${JSON.stringify(axisSpacingParity)}`);
  evidence.checks.push("non-HTML and HTML Canvas2D XY charts share compact axis margins");
  const cache = await page.evaluate(() => {
    const c = window.chart,
      before = c.getRenderStats().uploads;
    c.renderNow();
    c.getDefaultAxisX().setInterval({ start: 0, end: 11 });
    c.renderNow();
    return { before, after: c.getRenderStats().uploads };
  });
  assert.equal(cache.after, cache.before);
  evidence.checks.push("unchanged GPU buffers reused during axis changes");
  const before = await page.evaluate(() =>
    window.chart.getDefaultAxisX().getInterval(),
  );
  await page.mouse.move(460, 300);
  await page.mouse.wheel(0, -200);
  await page.waitForTimeout(120);
  const after = await page.evaluate(() =>
    window.chart.getDefaultAxisX().getInterval(),
  );
  assert.ok(after.end - after.start < before.end - before.start);
  evidence.checks.push("wheel zoom updates actual chart domain");
  await page.mouse.move(460, 300);
  await page.mouse.down({button:"right"});
  await page.mouse.move(520, 330, { steps: 5 });
  await page.mouse.up({button:"right"});
  const panned = await page.evaluate(() =>
    window.chart.getDefaultAxisX().getInterval(),
  );
  assert.notEqual(panned.start, after.start);
  assert.ok(Math.abs((panned.end-panned.start)-(after.end-after.start))<1e-8);
  evidence.checks.push("right-button drag pans without changing scale");
  await page.mouse.move(250,190);await page.mouse.down();await page.mouse.move(600,400,{steps:5});await page.mouse.up();
  const zoomed=await page.evaluate(()=>window.chart.getDefaultAxisX().getInterval());
  assert.ok(zoomed.end-zoomed.start<(panned.end-panned.start)*.75);
  evidence.checks.push("left-button rectangle selection zooms the chosen domain");
  const exported = await page.evaluate(async () => {
    const c = window.chart,
      visible = c.getCursor().getVisible(),
      blob = await c.exportToImage();
    const synchronous=c.engine.captureFrame('image/jpeg');
    return {
      type: blob.type,
      size: blob.size,
      cursorVisible: c.getCursor().getVisible(),
      before: visible,
      synchronousBlob:synchronous instanceof Blob,
      synchronousType:synchronous.type,
    };
  });
  assert.equal(exported.type, "image/png");
  assert.ok(exported.size > 1000);
  assert.equal(exported.cursorVisible, exported.before);
  assert.equal(exported.synchronousBlob,true);assert.equal(exported.synchronousType,'image/jpeg');
  evidence.checks.push("PNG export creates image and preserves cursor state");
  await page.screenshot({ path: `${directory}/chart.png` });
  const epoch = await page.evaluate(() => {
    const c = window.chart,
      s = window.series;
    c.getDefaultAxisX().setInterval({
      start: 1700000000000,
      end: 1700000000001,
    });
    c.getDefaultAxisY().setInterval({ start: 0, end: 10 });
    s.clear().add([
      { x: 1700000000000, y: 1 },
      { x: 1700000000000.5, y: 9 },
      { x: 1700000000001, y: 1 },
    ]);
    c.renderNow();
    const p = s.drawPacket();
    return {
      origin: p.origin.x,
      local: [...p.positions],
      error: c.renderer.gl.getError(),
    };
  });
  assert.equal(epoch.origin, 1700000000000);
  assert.equal(epoch.local[2], 0.5);
  assert.equal(epoch.error, 0);
  evidence.checks.push(
    "epoch coordinates preserve fractional precision in relative GPU coordinates",
  );
  const lifecycle = await page.evaluate(() => {
    const lib = window.lib,
      c = window.chart,
      data = new lib.DataSetXY({ schema: { x: {}, y: {} } });
    data.appendSamples({ x: [0, 1], y: [1, 2] });
    const a = c.addLineSeries({ dataSet: data }),
      b = c.addLineSeries({ dataSet: data });
    a.dispose();
    data.appendSamples({ x: [2], y: [3] });
    const count = b.getSampleCount();
    c.dispose();
    c.dispose();
    return {
      count,
      remaining: document.querySelectorAll(".crychart").length,
      disposed: c.isDisposed(),
    };
  });
  assert.equal(lifecycle.count, 3);
  assert.equal(lifecycle.remaining, 0);
  assert.equal(lifecycle.disposed, true);
  evidence.checks.push("shared dataset ownership and idempotent disposal");
  const geometry = await page.evaluate(() => {
    const lib = window.lib,
      c = lib
        .cryChart()
        .ChartXY({ container: document.getElementById("chart") });
    c.setTitle("Original geometry ? rectangle, range, OHLC");
    c.getDefaultAxisX().setInterval({ start: 0, end: 10 });
    c.getDefaultAxisY().setInterval({ start: 0, end: 10 });
    c.addRectangleSeries().add([
      { x: 1, y: 1, width: 2, height: 3 },
      { x: 4, y: 2, width: 2, height: 5 },
    ]);
    c.addAreaRangeSeries().add([
      { position: 1, low: 6, high: 7 },
      { position: 5, low: 7, high: 9 },
      { position: 9, low: 6, high: 8 },
    ]);
    c.renderNow();
    const ctx = c.underlay.getContext("2d"),
      r = c.plot,
      data = ctx.getImageData(r.left, r.top, r.width, r.height).data;
    let chromatic = 0;
    for (let i = 0; i < data.length; i += 4)
      if (
        data[i + 3] > 80 &&
        Math.max(data[i], data[i + 1], data[i + 2]) -
          Math.min(data[i], data[i + 1], data[i + 2]) >
          40
      )
        chromatic++;
    const result = { chromatic, series: c.getSeries().length };
    c.dispose();
    return result;
  });
  assert.ok(geometry.chromatic > 10000);
  assert.equal(geometry.series, 2);
  evidence.checks.push(
    "visible rectangle and range geometry produce actual colored pixels",
  );
  const layered=await page.evaluate(async()=>{
    const lib=window.lib,c=lib.cryChart().ChartXY({container:document.getElementById('chart')});c.getDefaultAxisX().setInterval({start:0,end:10});c.getDefaultAxisY().setInterval({start:0,end:10});
    c.addRectangleSeries().setFillStyle(new lib.SolidFill({color:lib.ColorRGBA(0,30,240)})).add({x:0,y:0,width:10,height:10});
    const a=new lib.DataSetXY(),b=new lib.DataSetXY();a.appendSamples({x:[1,9],y:[5,5]});b.appendSamples({x:[1,9],y:[8,8]});const s=c.addLineSeries({dataSet:a}).setStrokeStyle(new lib.SolidLine({thickness:5,fillStyle:new lib.SolidFill({color:lib.ColorRGBA(255,0,0)})}));c.renderNow();const before=c.getRenderStats().uploads;s.setDataSet(b);c.renderNow();const after=c.getRenderStats().uploads;
    const bitmap=await createImageBitmap(await c.exportToImage()),canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0);bitmap.close();const r=c.plot,pixel=[...ctx.getImageData(Math.round((r.left+r.width*.22)*c.dpr),Math.round((r.top+r.height*.2)*c.dpr)+1,1,1).data];c.dispose();return{pixel,before,after};
  });assert.ok(layered.after>layered.before);assert.ok(layered.pixel[0]>200&&layered.pixel[2]<80,JSON.stringify(layered));evidence.checks.push('equal-revision data replacement uploads fresh pixels and opaque rectangles stay behind curves');
  // This spatial pixel oracle describes rows; the public default is columns.
  const heatmap=await page.evaluate(()=>{
    const lib=window.lib,c=lib.cryChart().ChartXY({container:document.getElementById('chart')});c.getDefaultAxisX().setInterval({start:0,end:2});c.getDefaultAxisY().setInterval({start:0,end:2});
    const h=c.addHeatmapGridSeries({columns:2,rows:2,dataOrder:'rows'}).setFillStyle(new lib.PalettedFill({lut:new lib.LUT({steps:[{value:0,color:lib.ColorRGBA(255,0,0)},{value:1,color:lib.ColorRGBA(0,0,255)}]})}));h.invalidateIntensityValues([[0,1],[NaN,.5]]);c.addLineSeries().add([{x:0,y:.8},{x:2,y:.8}]);c.renderNow();const gl=c.renderer.gl,r=c.plot;
    const pixel=(x,y)=>{const p=new Uint8Array(4);gl.readPixels(Math.round((r.left+r.width*x)*c.dpr),Math.round(c.canvas.height-(r.top+r.height*(1-y))*c.dpr),1,1,gl.RGBA,gl.UNSIGNED_BYTE,p);return [...p]};
    const colors={red:pixel(.25,.25),blue:pixel(.75,.25),missing:pixel(.25,.75),mixed:pixel(.75,.75)},before=c.getRenderStats().heatmapStats;c.getDefaultAxisX().setInterval({start:0,end:4});c.renderNow();const afterPan=c.getRenderStats().heatmapStats;h.setFillStyle(new lib.PalettedFill({lut:new lib.LUT({steps:[{value:0,color:lib.ColorRGBA(0,0,0)},{value:1,color:lib.ColorRGBA(255,255,255)}]})}));c.renderNow();const afterPalette=c.getRenderStats().heatmapStats,result={colors,before,afterPan,afterPalette,glError:gl.getError(),backend:c.getRenderStats().heatmapBackend};c.dispose();return result;
  });assert.equal(heatmap.backend,'webgl2');assert.equal(heatmap.glError,0);assert.ok(heatmap.colors.red[0]>250&&heatmap.colors.blue[2]>250);assert.equal(heatmap.colors.missing[3],0,JSON.stringify(heatmap));assert.ok(Math.abs(heatmap.colors.mixed[0]-128)<3&&Math.abs(heatmap.colors.mixed[2]-128)<3);assert.equal(heatmap.afterPan.uploads,heatmap.before.uploads);assert.equal(heatmap.afterPalette.uploads,heatmap.before.uploads);assert.ok(heatmap.afterPalette.paletteUploads>heatmap.before.paletteUploads);evidence.checks.push('bit-preserving GPU heatmap colors, transparent gaps, curve composition and independent texture caches');evidence.environment.heatmap=heatmap;
  const alpha=await page.evaluate(()=>{const lib=window.lib,c=lib.cryChart().ChartXY({container:document.getElementById('chart')});c.getDefaultAxisX().setInterval({start:0,end:10});c.getDefaultAxisY().setInterval({start:0,end:10});c.addPointSeries().setPointSize(20).setPointFillStyle(new lib.SolidFill({color:lib.ColorRGBA(255,0,0,128)})).add({x:5,y:5});c.renderNow();const gl=c.renderer.gl,r=c.plot,p=new Uint8Array(4);gl.readPixels(Math.round((r.left+r.width/2)*c.dpr),Math.round(c.canvas.height-(r.top+r.height/2)*c.dpr),1,1,gl.RGBA,gl.UNSIGNED_BYTE,p);const result={pixel:[...p],premultiplied:gl.getContextAttributes().premultipliedAlpha};c.dispose();return result});assert.equal(alpha.premultiplied,true);assert.ok(Math.abs(alpha.pixel[0]-128)<=1&&Math.abs(alpha.pixel[3]-128)<=1,JSON.stringify(alpha));evidence.checks.push('transparent GPU colors retain correct premultiplied RGB and alpha');
  // Probe fill silhouettes in CSS pixels, away from an equilateral triangle's
  // centroid-based boundary. Theme outlines have a separate stroke contract.
  const shapes=await page.evaluate(()=>{
    const lib=window.lib,c=lib.cryChart().ChartXY({container:document.getElementById('chart')});c.getDefaultAxisX().setInterval({start:0,end:10});c.getDefaultAxisY().setInterval({start:0,end:10});
    [[2,lib.PointShape.Square,0,24],[4,lib.PointShape.Circle,0,24],[6,lib.PointShape.Triangle,180,32],[8,lib.PointShape.Triangle,0,32],[5,lib.PointShape.Star,0,32]].forEach(([x,shape,angle,size])=>c.addPointSeries().setPointShape(shape).setPointRotation(angle).setPointSize(size).setPointStrokeStyle(lib.emptyLine).add({x,y:x===5?8:5}));c.renderNow();const gl=c.renderer.gl,r=c.plot;
    const alpha=(x,dx,dy)=>{const p=new Uint8Array(4);gl.readPixels(Math.round((r.left+x/10*r.width)*c.dpr)+Math.round(dx*c.dpr),Math.round(c.canvas.height-(r.top+r.height*.5)*c.dpr)-Math.round(dy*c.dpr),1,1,gl.RGBA,gl.UNSIGNED_BYTE,p);return p[3]};
    const result={squareCorner:alpha(2,9,9),circleCorner:alpha(4,9,9),upTop:alpha(6,9,-9),upBottom:alpha(6,9,9),downTop:alpha(8,9,-9),downBottom:alpha(8,9,9),glError:gl.getError()};c.dispose();return result;
  });assert.ok(shapes.squareCorner>100);assert.equal(shapes.circleCorner,0);assert.equal(shapes.upTop,0,JSON.stringify(shapes));assert.ok(shapes.upBottom>100,JSON.stringify(shapes));assert.ok(shapes.downTop>100);assert.equal(shapes.downBottom,0);assert.equal(shapes.glError,0);evidence.checks.push('distinct GPU point shapes and rotated triangles match actual pixel silhouettes');evidence.environment.pointShapes=shapes;
  const legacyResize = await page.evaluate(() => {
    const engine=window.lib.cryChart(),chart=engine.Chart3D({container:document.getElementById('chart'),experimental3DCameraModel:'legacy',legend:{visible:false}});
    try{
      chart.setCameraLocation({azimuth:.6,elevation:.4,zoom:1});
      const size=chart.getSizePixels(),point={x:.2,y:.3,z:.4};
      const before=chart.translateCoordinate(point,chart.coordsAxis,chart.coordsPixel);
      chart.resize(size.x,size.y);
      const after=chart.translateCoordinate(point,chart.coordsAxis,chart.coordsPixel);
      return{before,after,delta:Math.hypot(before.x-after.x,before.y-after.y)};
    }finally{chart.dispose();engine.dispose();}
  });
  evidence.environment.legacyResize=legacyResize;
  assert.ok(legacyResize.delta<1e-9,JSON.stringify(legacyResize));
  evidence.checks.push('Same-size resize preserves the initial legacy 3D projection');
  const threeD = await page.evaluate(() => {
    const lib = window.lib,
      c = lib
        .cryChart()
        .Chart3D({ container: document.getElementById("chart") });
    c.setTitle("WebGL2 3D ? real surface and point cloud");
    c.getDefaultAxisX().setInterval({ start: 0, end: 20 });
    c.getDefaultAxisY().setInterval({ start: -1, end: 1 });
    c.getDefaultAxisZ().setInterval({ start: 0, end: 20 });
    c.addSurfaceGridSeries({ columns: 20, rows: 20 }).invalidateHeightMap(
      Array.from({ length: 20 }, (_, r) =>
        Array.from(
          { length: 20 },
          (_, x) => Math.sin(x * 0.3) * Math.cos(r * 0.3),
        ),
      ),
    );
    c.addPointSeries()
      .setPointSize(6)
      .add(
        Array.from({ length: 100 }, (_, i) => ({
          x: i / 5,
          y: Math.sin(i / 9),
          z: i / 5,
        })),
      );
    c.renderNow();
    const gl = c.renderer.gl;
    gl.finish();
    const before = c.getRenderStats(),
      pixels = new Uint8Array(c.canvas.width * c.canvas.height * 4);
    gl.readPixels(
      0,
      0,
      c.canvas.width,
      c.canvas.height,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixels,
    );
    let colored = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 100) colored++;
    c.setCameraLocation({ azimuth: 0.5, elevation: 0.3 });
    c.renderNow();
    gl.finish();
    const after = c.getRenderStats(),
      pixels2 = new Uint8Array(pixels.length);
    gl.readPixels(
      0,
      0,
      c.canvas.width,
      c.canvas.height,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixels2,
    );
    let changed = 0;
    for (let i = 0; i < pixels.length; i += 4)
      if (pixels[i] !== pixels2[i]) changed++;
    window.chart3D = c;
    return { before, after, colored, changed, glError: gl.getError() };
  });
  assert.equal(threeD.after.backend, "webgl2-3d");
  assert.equal(threeD.glError, 0);
  assert.ok(threeD.colored > 10000);
  assert.ok(threeD.changed > 5000);
  assert.equal(threeD.after.uploads, threeD.before.uploads);
  evidence.checks.push(
    "WebGL2 surface and points render with depth and rotate without uploading data",
  );
  evidence.environment.threeD = threeD;
  await page.screenshot({ path: `${directory}/chart3d-visible.png` });

  // Independent WP6 verification block: Shared WebGL2 context (50 charts + restore + offscreen culling).
  const sharedWarnings = [];
  const onSharedConsole = (msg) => {
    if (msg.type() === "warning" || msg.type() === "error") {
      sharedWarnings.push(msg.text());
    }
  };
  page.on("console", onSharedConsole);
  await flushCoverage(page, "browser-phase1");
  await page.goto(`${baseURL}/tests/browser.html`);
  await page.setViewportSize({ width: 1280, height: 800 });

  const sharedResult = await page.evaluate(async () => {
    const lib = await import("/dist/crychart.js");
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    let webgl2CreationCalls = 0;
    let trackingCalls = true;
    HTMLCanvasElement.prototype.getContext = function (kind, attrs) {
      if (trackingCalls && kind === "webgl2") webgl2CreationCalls++;
      return origGetContext.call(this, kind, attrs);
    };

    try {
      const root = document.getElementById("chart");
      root.replaceChildren();
      root.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;width:1240px;padding:8px;";

      const sharedCanvas = document.createElement("canvas");
      const lc = lib.cryChart({
        sharedContextOptions: { canvas: sharedCanvas, cullOffscreen: false },
      });
      const shared = lc.getSharedContext();

      const RED = lib.ColorRGBA(240, 40, 40, 255);
      const GREEN = lib.ColorRGBA(40, 235, 80, 255);
      const entries = [];

      // Interleave 50 charts across types and two sizes (400x250 and 600x300):
      // 20 plain ChartXY, 20 coverage ChartXY, 6 Polar, 4 Heatmap ChartXY.
      const plan = [];
      let plainLeft = 20;
      let covLeft = 20;
      let polarLeft = 6;
      let heatLeft = 4;
      while (plan.length < 50) {
        if (heatLeft > 0) { plan.push("heatmap"); heatLeft--; }
        if (covLeft > 0) { plan.push("coverage"); covLeft--; }
        if (plainLeft > 0) { plan.push("plain"); plainLeft--; }
        if (polarLeft > 0) { plan.push("polar"); polarLeft--; }
      }

      for (let i = 0; i < plan.length; i++) {
        const kind = plan[i];
        const host = document.createElement("div");
        const isLarge = i % 2 === 1;
        host.style.cssText = `width:${isLarge ? 600 : 400}px;height:${isLarge ? 300 : 250}px;position:relative;`;
        root.append(host);

        if (kind === "plain" || kind === "coverage") {
          const chart = lc.ChartXY({
            container: host,
            experimentalLineCoverage: kind === "coverage",
          });
          chart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
          chart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
          const series = chart.addLineSeries();
          series.setStrokeStyle(
            new lib.SolidLine({ fillStyle: new lib.SolidFill({ color: RED }), thickness: 6 }),
          );
          const xs = [];
          const ys = [];
          for (let k = 0; k <= 20; k++) {
            xs.push(k * 0.5);
            ys.push(5);
          }
          series.appendSamples({ x: xs, y: ys });
          chart.renderNow();
          entries.push({
            kind,
            chart,
            switchToGreen: () => {
              series.setStrokeStyle(
                new lib.SolidLine({ fillStyle: new lib.SolidFill({ color: GREEN }), thickness: 6 }),
              );
            },
          });
        } else if (kind === "polar") {
          const chart = lc.Polar({ container: host });
          chart.getAmplitudeAxis().setInterval({ start: 0, end: 10, stopAxisAfter: true });
          const phm = chart.addHeatmapSeries({
            sectors: 8,
            annuli: 4,
            amplitudeStart: 0,
            amplitudeEnd: 10,
          });
          phm.setFillStyle(
            new lib.PalettedFill({
              lut: new lib.LUT({
                steps: [
                  { value: 0, color: RED },
                  { value: 1, color: GREEN },
                ],
                interpolate: false,
              }),
            }),
          );
          phm.invalidateIntensityValues(
            Array.from({ length: 4 }, () => new Array(8).fill(0)),
          );
          const series = chart.addPointLineSeries();
          series.setStrokeStyle(
            new lib.SolidLine({ fillStyle: new lib.SolidFill({ color: RED }), thickness: 4 }),
          );
          series.setData([
            { angle: 0, amplitude: 5 },
            { angle: 120, amplitude: 5 },
            { angle: 240, amplitude: 5 },
          ]);
          chart.renderNow();
          entries.push({
            kind,
            chart,
            switchToGreen: () => {
              phm.invalidateIntensityValues(
                Array.from({ length: 4 }, () => new Array(8).fill(1)),
              );
              series.setStrokeStyle(
                new lib.SolidLine({ fillStyle: new lib.SolidFill({ color: GREEN }), thickness: 4 }),
              );
            },
          });
        } else {
          const chart = lc.ChartXY({ container: host });
          chart.getDefaultAxisX().setInterval({ start: 0, end: 4, stopAxisAfter: true });
          chart.getDefaultAxisY().setInterval({ start: 0, end: 4, stopAxisAfter: true });
          const hm = chart.addHeatmapGridSeries({ columns: 4, rows: 4 });
          hm.setFillStyle(
            new lib.PalettedFill({
              lut: new lib.LUT({
                steps: [
                  { value: 0, color: RED },
                  { value: 1, color: GREEN },
                ],
                interpolate: false,
              }),
            }),
          );
          hm.invalidateIntensityValues([
            [0, 0, 0, 0],
            [0, 0, 0, 0],
            [0, 0, 0, 0],
            [0, 0, 0, 0],
          ]);
          chart.renderNow();
          entries.push({
            kind,
            chart,
            switchToGreen: () => {
              hm.invalidateIntensityValues([
                [1, 1, 1, 1],
                [1, 1, 1, 1],
                [1, 1, 1, 1],
                [1, 1, 1, 1],
              ]);
            },
          });
        }
      }

      const webgl2CallsAfterCreate = webgl2CreationCalls;
      const sampleMatches = (chart, predicate) => {
        const c = chart.canvas;
        const ctx = c.getContext("2d");
        const r = chart.plot;
        const dpr = chart.dpr || 1;
        const sx = Math.max(0, Math.floor((r.left + r.width * 0.25) * dpr));
        const sy = Math.max(0, Math.floor((r.top + r.height * 0.25) * dpr));
        const sw = Math.max(1, Math.min(c.width - sx, Math.ceil(r.width * 0.5 * dpr)));
        const sh = Math.max(1, Math.min(c.height - sy, Math.ceil(r.height * 0.5 * dpr)));
        const data = ctx.getImageData(sx, sy, sw, sh).data;
        let matches = 0;
        for (let p = 0; p < data.length; p += 4) {
          if (predicate(data[p], data[p + 1], data[p + 2], data[p + 3])) matches++;
        }
        return matches;
      };
      const isRed = (r, g, b, a) => r > 170 && g < 110 && b < 110 && a > 200;
      const isGreen = (r, g, b, a) => g > 170 && r < 110 && b < 130 && a > 200;

      const initialRedMatches = entries.map((e) => ({
        kind: e.kind,
        matches: sampleMatches(e.chart, isRed),
      }));

      // Verify exportToImage() produces non-blank images on 5 sampled charts across all 4 types.
      const sampleIndices = [0, 1, 2, 3, 25];
      const exportResults = [];
      for (const idx of sampleIndices) {
        const blob = await entries[idx].chart.exportToImage();
        const bmp = await createImageBitmap(blob);
        const tmp = document.createElement("canvas");
        tmp.width = bmp.width;
        tmp.height = bmp.height;
        const tctx = tmp.getContext("2d");
        tctx.drawImage(bmp, 0, 0);
        const px = tctx.getImageData(0, 0, tmp.width, tmp.height).data;
        let redCount = 0;
        for (let p = 0; p < px.length; p += 4) {
          if (isRed(px[p], px[p + 1], px[p + 2], px[p + 3])) redCount++;
        }
        bmp.close();
        exportResults.push({ idx, kind: entries[idx].kind, size: blob.size, redCount });
      }

      // Context loss -> mutate ALL 50 charts to GREEN -> restore -> wait until ALL 50 show GREEN pixels.
      trackingCalls = false;
      const gl = origGetContext.call(sharedCanvas, "webgl2");
      const loseExt = gl.getExtension("WEBGL_lose_context");
      loseExt.loseContext();
      const waitUntil = async (fn, timeoutMs = 5000) => {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
          if (fn()) return true;
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        return fn();
      };
      const lostObserved = await waitUntil(() => shared.getStats().contextLosses === 1);
      for (const entry of entries) entry.switchToGreen();
      loseExt.restoreContext();

      const restoredAllGreen = await waitUntil(() => {
        if (shared.getStats().contextRestores !== 1) return false;
        for (const entry of entries) {
          if (sampleMatches(entry.chart, isGreen) === 0) return false;
        }
        return true;
      }, 6000);

      const postRestoreGreenMatches = entries.map((e) => ({
        kind: e.kind,
        matches: sampleMatches(e.chart, isGreen),
      }));
      const statsAfterRestore = shared.getStats();

      lc.dispose();
      const chartCountAfterDispose = shared.getChartCount();

      // Scrollable offscreen culling + offscreen context-loss/restore test (50 charts, cullOffscreen: true).
      root.replaceChildren();
      const scroller = document.createElement("div");
      scroller.style.cssText = "width:500px;height:400px;overflow-y:auto;border:1px solid #333;";
      root.append(scroller);
      const scrollSharedCanvas = document.createElement("canvas");
      const scrollLc = lib.cryChart({
        sharedContextOptions: { canvas: scrollSharedCanvas, cullOffscreen: true },
      });
      const scrollShared = scrollLc.getSharedContext();
      const scrollCharts = [];
      const renderCounts = new Array(50).fill(0);
      for (let i = 0; i < 50; i++) {
        const box = document.createElement("div");
        box.style.cssText = "width:460px;height:200px;margin-bottom:8px;";
        scroller.append(box);
        const c = scrollLc.ChartXY({ container: box });
        c.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
        c.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
        const s = c.addLineSeries();
        s.setStrokeStyle(
          new lib.SolidLine({ fillStyle: new lib.SolidFill({ color: RED }), thickness: 6 }),
        );
        s.appendSamples({ x: [0, 5, 10], y: [5, 5, 5] });
        c.renderNow();
        c.on("render", () => { renderCounts[i]++; });
        scrollCharts.push({ chart: c, series: s });
      }
      scroller.scrollTop = scroller.scrollHeight;
      await new Promise((r) => setTimeout(r, 350));
      const offscreenCountAtBottom = scrollShared.getStats().offscreenCharts;
      renderCounts.fill(0);

      // Stream data for 2 seconds while scrolled to bottom.
      const streamStart = performance.now();
      let stepX = 11;
      while (performance.now() - streamStart < 2000) {
        for (let i = 0; i < scrollCharts.length; i++) {
          scrollCharts[i].series.appendSamples({ x: [stepX], y: [5] });
        }
        stepX += 1;
        await new Promise((r) => setTimeout(r, 50));
      }
      const topOffscreenRendersDuringStream = renderCounts.slice(0, 10).reduce((a, b) => a + b, 0);
      const bottomVisibleRendersDuringStream = renderCounts.slice(45).reduce((a, b) => a + b, 0);

      // Trigger context loss & restore while top charts remain offscreen; mutate top charts to GREEN.
      const scrollGl = origGetContext.call(scrollSharedCanvas, "webgl2");
      const scrollLoseExt = scrollGl.getExtension("WEBGL_lose_context");
      scrollLoseExt.loseContext();
      const scrollLostObserved = await waitUntil(() => scrollShared.getStats().contextLosses === 1);
      for (let i = 0; i < 2; i++) {
        scrollCharts[i].series.setStrokeStyle(
          new lib.SolidLine({ fillStyle: new lib.SolidFill({ color: GREEN }), thickness: 6 }),
        );
      }
      scrollLoseExt.restoreContext();
      const scrollRestoredObserved = await waitUntil(
        () => scrollShared.getStats().contextRestores === 1,
      );
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const topOffscreenRendersAfterRestore = renderCounts[0] + renderCounts[1];

      // Observe re-entry via IntersectionObserver, scroll back to top, and verify top charts
      // render GREEN pixels on the very next animation frame after becoming intersecting.
      const topResumedInOneFrame = await new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            probe.disconnect();
            resolve({ resumed: false, framesAfterVisible: -1, green0: 0, green1: 0 });
          }
        }, 2000);
        const probe = new IntersectionObserver((ioEntries) => {
          if (settled || !ioEntries.some((e) => e.isIntersecting)) return;
          probe.disconnect();
          // After IntersectionObserver marks chart visible -> invalidate() schedules 1 rAF;
          // check immediately on the next rAF after that callback runs.
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              const green0 = sampleMatches(scrollCharts[0].chart, isGreen);
              const green1 = sampleMatches(scrollCharts[1].chart, isGreen);
              resolve({
                resumed: renderCounts[0] > 0 && renderCounts[1] > 0 && green0 > 0 && green1 > 0,
                framesAfterVisible: 1,
                green0,
                green1,
              });
            });
          });
        }, { threshold: 0 });
        probe.observe(scrollCharts[0].chart.root);
        scroller.scrollTop = 0;
      });
      scrollLc.dispose();

      // Lost-context Canvas2D fallback regression in real browser:
      // 1) Shared context lost -> new ChartXY degrades cleanly to canvas2d with real non-transparent pixels (no Shader compilation failed).
      root.replaceChildren();
      const lostSharedCanvas = document.createElement("canvas");
      const lostSharedCtx = new lib.SharedWebGLContext({ canvas: lostSharedCanvas });
      const lostSharedGl = origGetContext.call(lostSharedCanvas, "webgl2");
      const lostSharedExt = lostSharedGl.getExtension("WEBGL_lose_context");
      lostSharedCtx.isAvailable();
      lostSharedExt.loseContext();
      await waitUntil(() => !lostSharedCtx.isAvailable());
      const sharedFallbackBox = document.createElement("div");
      sharedFallbackBox.style.cssText = "width:320px;height:180px;";
      root.append(sharedFallbackBox);
      const sharedFallbackChart = new lib.ChartXY({ container: sharedFallbackBox, sharedContext: lostSharedCtx });
      sharedFallbackChart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      sharedFallbackChart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      const sharedFallbackSeries = sharedFallbackChart.addLineSeries();
      sharedFallbackSeries.setStrokeStyle(
        new lib.SolidLine({ fillStyle: new lib.SolidFill({ color: RED }), thickness: 6 }),
      );
      sharedFallbackSeries.appendSamples({ x: [0, 5, 10], y: [5, 5, 5] });
      sharedFallbackChart.renderNow();
      const sharedFallbackResult = {
        backend: sharedFallbackChart.getRenderStats().backend,
        registeredCharts: lostSharedCtx.getChartCount(),
        redPixels: sampleMatches(sharedFallbackChart, isRed),
      };
      sharedFallbackChart.dispose();
      lostSharedCtx.dispose();

      // 2) Standalone locked lost-WebGL2 canvas -> ChartXY swaps in a mounted fresh canvas and paints non-transparent Canvas2D pixels.
      const standaloneBox = document.createElement("div");
      standaloneBox.style.cssText = "width:320px;height:180px;";
      root.append(standaloneBox);
      let firstLockedCanvas = null;
      HTMLCanvasElement.prototype.getContext = function (type, attrs) {
        if (type === "webgl2" && !firstLockedCanvas) {
          firstLockedCanvas = this;
          const glCtx = origGetContext.call(this, type, attrs);
          if (glCtx) {
            const origLost = glCtx.isContextLost.bind(glCtx);
            glCtx.isContextLost = () => true;
            void origLost;
          }
          return glCtx;
        }
        return origGetContext.call(this, type, attrs);
      };
      let standaloneFallbackChart;
      try {
        standaloneFallbackChart = new lib.ChartXY({ container: standaloneBox });
      } finally {
        HTMLCanvasElement.prototype.getContext = origGetContext;
      }
      standaloneFallbackChart.getDefaultAxisX().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      standaloneFallbackChart.getDefaultAxisY().setInterval({ start: 0, end: 10, stopAxisAfter: true });
      const standaloneFallbackSeries = standaloneFallbackChart.addLineSeries();
      standaloneFallbackSeries.setStrokeStyle(
        new lib.SolidLine({ fillStyle: new lib.SolidFill({ color: RED }), thickness: 6 }),
      );
      standaloneFallbackSeries.appendSamples({ x: [0, 5, 10], y: [5, 5, 5] });
      standaloneFallbackChart.renderNow();
      const standaloneFallbackResult = {
        backend: standaloneFallbackChart.getRenderStats().backend,
        canvasReplaced: Boolean(firstLockedCanvas && standaloneFallbackChart.canvas !== firstLockedCanvas),
        newCanvasMounted: Boolean(standaloneFallbackChart.canvas && standaloneBox.contains(standaloneFallbackChart.canvas)),
        oldCanvasDetached: Boolean(firstLockedCanvas && !standaloneBox.contains(firstLockedCanvas)),
        redPixels: sampleMatches(standaloneFallbackChart, isRed),
      };
      standaloneFallbackChart.dispose();

      return {
        webgl2CallsAfterCreate,
        initialRedMin: Math.min(...initialRedMatches.map((x) => x.matches)),
        initialRedCount: initialRedMatches.filter((x) => x.matches > 0).length,
        exportResults,
        lostObserved,
        restoredAllGreen,
        postRestoreGreenCount: postRestoreGreenMatches.filter((x) => x.matches > 0).length,
        statsAfterRestore,
        chartCountAfterDispose,
        offscreenCountAtBottom,
        topOffscreenRendersDuringStream,
        bottomVisibleRendersDuringStream,
        scrollLostObserved,
        scrollRestoredObserved,
        topOffscreenRendersAfterRestore,
        topResumedInOneFrame,
        sharedFallbackResult,
        standaloneFallbackResult,
      };
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });
  page.off("console", onSharedConsole);

  assert.equal(sharedResult.webgl2CallsAfterCreate, 1);
  assert.equal(
    sharedWarnings.some((w) => /Too many active WebGL contexts/i.test(w)),
    false,
    `Unexpected WebGL context limit warning: ${sharedWarnings.join("; ")}`,
  );
  assert.equal(sharedResult.initialRedCount, 50);
  assert.ok(sharedResult.initialRedMin > 0);
  assert.equal(sharedResult.exportResults.length, 5);
  for (const exp of sharedResult.exportResults) {
    assert.ok(exp.size > 0 && exp.redCount > 0, `exportToImage blank for chart ${exp.idx} (${exp.kind})`);
  }
  assert.equal(sharedResult.lostObserved, true);
  assert.equal(sharedResult.restoredAllGreen, true);
  assert.equal(sharedResult.postRestoreGreenCount, 50);
  assert.equal(sharedResult.statsAfterRestore.contextRestores, 1);
  assert.equal(sharedResult.chartCountAfterDispose, 0);
  assert.ok(sharedResult.offscreenCountAtBottom >= 30);
  assert.equal(sharedResult.topOffscreenRendersDuringStream, 0);
  assert.ok(sharedResult.bottomVisibleRendersDuringStream > 0);
  assert.equal(sharedResult.scrollLostObserved, true);
  assert.equal(sharedResult.scrollRestoredObserved, true);
  assert.equal(sharedResult.topOffscreenRendersAfterRestore, 0);
  assert.equal(sharedResult.topResumedInOneFrame.resumed, true);
  assert.ok(sharedResult.topResumedInOneFrame.green0 > 0);
  assert.ok(sharedResult.topResumedInOneFrame.green1 > 0);
  assert.equal(sharedResult.sharedFallbackResult.backend, "canvas2d");
  assert.equal(sharedResult.sharedFallbackResult.registeredCharts, 0);
  assert.ok(sharedResult.sharedFallbackResult.redPixels > 0, "lost sharedContext fallback chart must paint visible Canvas2D pixels");
  assert.equal(sharedResult.standaloneFallbackResult.backend, "canvas2d");
  assert.equal(sharedResult.standaloneFallbackResult.canvasReplaced, true);
  assert.equal(sharedResult.standaloneFallbackResult.newCanvasMounted, true);
  assert.equal(sharedResult.standaloneFallbackResult.oldCanvasDetached, true);
  assert.ok(sharedResult.standaloneFallbackResult.redPixels > 0, "standalone locked lost-WebGL2 fallback chart must paint visible Canvas2D pixels");
  evidence.checks.push(
    "SharedWebGLContext renders 50 mixed charts with 1 WebGL2 context, restores all 50 with fresh pixels, culls offscreen charts, and degrades cleanly to visible Canvas2D pixels on lost shared or standalone WebGL2 contexts",
  );
  evidence.environment.sharedWebGL = sharedResult;
  await showStep(
    page,
    "CRYChart??? Chrome ??????",
    evidence.checks.join(" ? "),
    0,
  );
  await flushCoverage(page, "browser-phase2");
  evidence.status = evidence.errors.length ? "failed" : "passed";
  if (evidence.errors.length) failures.push(...evidence.errors);
} catch (error) {
  evidence.status = "failed";
  failures.push(error.stack ?? String(error));
} finally {
  await browser?.close();
  await service.close();
  evidence.failures = failures;
  writeFileSync(`${directory}/results.json`, JSON.stringify(evidence, null, 2));
  console.log(
    JSON.stringify(
      {
        status: evidence.status,
        checks: evidence.checks,
        failures,
        path: `${directory}/results.json`,
      },
      null,
      2,
    ),
  );
  if (failures.length) process.exitCode = 1;
}
