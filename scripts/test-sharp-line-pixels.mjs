import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { ensureTestServer } from './visible-browser.mjs';
import { dashDistances } from '../src/stroke-geometry.ts';

const port = Number(process.env.CRYCHART_PORT ?? 4182);
const baseURL = `http://127.0.0.1:${port}`;
const screenshotDir = process.env.CRYCHART_SHARP_LINE_SCREENSHOTS ?? '';
const executablePath =
  process.env.CRYCHART_CHROME ??
  [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find(existsSync);

const service = await ensureTestServer(port);
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist'],
  });
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') pageErrors.push(msg.text()); });

  await page.goto(`${baseURL}/tests/browser.html`);

  // 1. Realistic 6400-line FFT Spectrum on logarithmic X-axis with DC = 0 Hz
  const fftResult = await page.evaluate(async () => {
    const lib = await import('/dist/crychart.js');
    const container = document.getElementById('chart');
    container.innerHTML = '';
    container.style.width = '540px';
    container.style.height = '260px';
    const ctx = lib.cryChart();
    const chart = ctx.ChartXY({
      container,
      defaultAxisX: { type: 'logarithmic' },
    });
    chart.setAutoCursorMode(0);
    chart.setTitle('FFT Spectrum (6400 lines, DC=0Hz, log X)');
    const series = chart.addLineSeries().setStrokeStyle(
      new lib.SolidLine({
        thickness: 1,
        fillStyle: new lib.SolidFill({ color: lib.ColorRGBA(30, 27, 110, 255) }),
      }),
    );
    const n = 6401;
    const df = 10000 / 6400;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    // Synthesize sharp Triangular-window sidelobes around 1 kHz (alternating -70..-100 dB peaks & -150 dB nulls)
    for (let i = 0; i < n; i++) {
      const f = i * df;
      xs[i] = f;
      const dist = Math.abs(f - 1000);
      if (dist < 2.0) {
        ys[i] = -20 - dist * 12;
      } else if (i % 2 === 0) {
        ys[i] = Math.max(-110, -45 - 24 * Math.log10(dist / 3));
      } else {
        ys[i] = -152 + 4 * Math.sin(i * 0.37);
      }
    }
    series.addArraysXY(xs, ys);
    chart.getDefaultAxisY().setInterval({ start: -158.892, end: -20.001 });

    const measureZoom = (startHz, endHz) => {
      chart.getDefaultAxisX().setInterval({ start: startHz, end: endHz });
      chart.renderNow();
      const gl = chart.renderer.gl;
      if (!gl) throw new Error('WebGL2 context required');
      const r = chart.plot;
      const packet = series.drawPacket('line');
      const coverageStats = chart.renderer.lineStrip?.getCoverageStats?.() ?? null;
      const w = chart.canvas.width, h = chart.canvas.height;
      const pixels = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      const alphaAt = (px, pyTop) => {
        const ix = Math.round(px), iy = h - 1 - Math.round(pyTop);
        if (ix < 0 || ix >= w || iy < 0 || iy >= h) return 0;
        return pixels[(iy * w + ix) * 4 + 3];
      };
      // Pick one isolated steep rising lobe around 980 Hz (bin ~627 -> 628)
      const i0 = Math.round(980 / df) | 1; // odd -> valley (-152 dB)
      const i1 = i0 + 1;                   // even -> peak (~-65 dB)
      const logStart = Math.log10(startHz), logEnd = Math.log10(endHz);
      const xToPx = f => r.left + ((Math.log10(f) - logStart) / (logEnd - logStart)) * r.width;
      const yToTop = v => r.top + (( -20.001 - v) / (-20.001 - (-158.892))) * r.height;
      const x0 = xToPx(xs[i0]), y0 = yToTop(ys[i0]);
      const x1 = xToPx(xs[i1]), y1 = yToTop(ys[i1]);
      // Sample every vertical pixel along the segment interior and verify at least one pixel within x +- 1 has alpha > 0
      const yMin = Math.ceil(Math.min(y0, y1)) + 2;
      const yMax = Math.floor(Math.max(y0, y1)) - 2;
      let totalRows = 0, coveredRows = 0;
      for (let py = yMin; py <= yMax; py++) {
        totalRows++;
        const frac = (py - y0) / (y1 - y0);
        const expectedX = x0 + frac * (x1 - x0);
        const maxAlpha = Math.max(
          alphaAt(expectedX - 1, py),
          alphaAt(expectedX, py),
          alphaAt(expectedX + 1, py),
        );
        if (maxAlpha > 0) coveredRows++;
      }
      return {
        strictlyMonotonicX: packet.strictlyMonotonicX,
        maskPasses: coverageStats?.maskPasses ?? 0,
        compositePasses: coverageStats?.compositePasses ?? 0,
        dxPx: Math.abs(x1 - x0),
        dyPx: Math.abs(y1 - y0),
        totalRows,
        coveredRows,
      };
    };

    const zoomedOut = measureZoom(907.634, 1090);
    window.__fftChart = chart;
    window.__fftCtx = ctx;
    const zoomedIn = measureZoom(957.14, 1028);
    // Leave zoomedOut rendered for optional screenshot
    chart.getDefaultAxisX().setInterval({ start: 907.634, end: 1090 });
    chart.renderNow();
    return { zoomedOut, zoomedIn };
  });

  if (screenshotDir) {
    mkdirSync(screenshotDir, { recursive: true });
    await page.locator('#chart').screenshot({ path: join(screenshotDir, 'fft-zoomed-out.png') });
    await page.evaluate(() => {
      window.__fftChart.getDefaultAxisX().setInterval({ start: 957.14, end: 1028 });
      window.__fftChart.renderNow();
    });
    await page.locator('#chart').screenshot({ path: join(screenshotDir, 'fft-zoomed-in.png') });
  }
  await page.evaluate(() => { window.__fftCtx?.dispose(); });

  assert.equal(fftResult.zoomedOut.strictlyMonotonicX, false);
  assert.ok(fftResult.zoomedOut.maskPasses > 0 && fftResult.zoomedOut.compositePasses > 0, 'Log-axis DC=0 FFT must route through LineCoverageRenderer');
  assert.ok(fftResult.zoomedOut.totalRows >= 40);
  assert.equal(fftResult.zoomedOut.coveredRows, fftResult.zoomedOut.totalRows, `Zoomed-out sharp FFT lobe had gaps: ${fftResult.zoomedOut.coveredRows}/${fftResult.zoomedOut.totalRows}`);
  assert.equal(fftResult.zoomedIn.coveredRows, fftResult.zoomedIn.totalRows, `Zoomed-in sharp FFT lobe had gaps: ${fftResult.zoomedIn.coveredRows}/${fftResult.zoomedIn.totalRows}`);

  // 2..7: Low-level WebGL2 pixel tests via DataRenderer directly (Coverage + General shader + Mixed switching)
  const expectedDashOn = (() => {
    // 2 segments forming an acute 2.86-deg sharp peak: (100, 20) -> (105, 220) -> (110, 20) on 400x260 plot
    const pos = new Float32Array([100, 20, 105, 220, 110, 20]);
    const period = 20; // [12, 8]
    const dist = dashDistances(pos, 1, 1, period);
    return { phase0Start: dist[0], phase0End: dist[1], phase1Start: dist[2], phase1End: dist[3], period };
  })();

  const lowLevel = await page.evaluate(async ({ expectedDashOn }) => {
    const lib = await import('/dist/crychart.js');
    // Construct a ChartXY to access its real DataRenderer class cleanly
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:0;top:0;width:400px;height:260px;';
    document.body.appendChild(host);
    const ctx = lib.cryChart();
    const chart = ctx.ChartXY({ container: host });
    const DataRenderer = chart.renderer.constructor;
    ctx.dispose();
    host.remove();

    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 260;
    const renderer = new DataRenderer(canvas, { renderer: 'webgl2' });
    const gl = renderer.gl;
    if (!gl) throw new Error('WebGL2 unavailable');
    const rect = { left: 0, top: 0, width: 400, height: 260 };

    const readPixels = () => {
      const buf = new Uint8Array(400 * 260 * 4);
      gl.readPixels(0, 0, 400, 260, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      return buf;
    };
    // Note: plot origin is bottom-left (0, 0) in GL coords; data y in [0, 260] maps linearly to gl_FragCoord.y
    const alphaAtGL = (buf, gx, gy) => {
      const ix = Math.round(gx), iy = Math.round(gy);
      if (ix < 0 || ix >= 400 || iy < 0 || iy >= 260) return 0;
      return buf[(iy * 400 + ix) * 4 + 3];
    };
    const nonZeroCount = buf => {
      let n = 0;
      for (let i = 3; i < buf.length; i += 4) if (buf[i] > 0) n++;
      return n;
    };
    const makePacket = (id, positions, overrides = {}) => ({
      id,
      revision: 1,
      positions: new Float32Array(positions),
      count: positions.length / 2,
      dimensions: 2,
      mode: 'line',
      color: [1, 0.2, 0.1, 1],
      thickness: 2,
      pointSize: 0,
      origin: { x: 0, y: 0, z: 0 },
      domain: { x: { start: 0, end: 400 }, y: { start: 0, end: 260 } },
      monotonicX: false,
      strictlyMonotonicX: false,
      ...overrides,
    });

    // A. Degenerate zero-length duplicate points (Coverage path & General LUT path)
    const dupPos = [50, 50, 50, 50, NaN, NaN, 150, 150, 150, 150];
    renderer.render([makePacket(1, dupPos)], rect, 1);
    const dupCoveragePixels = nonZeroCount(readPixels());

    const dupColors = new Float32Array(dupPos.length * 2).fill(1);
    renderer.render([makePacket(2, dupPos, { colors: dupColors })], rect, 1);
    const dupGeneralPixels = nonZeroCount(readPixels());

    // B. Vertical segment (same X, distinct Y) + NaN gap on Coverage path
    renderer.render([makePacket(3, [80, 30, 80, 110, 80, NaN, 80, 150, 80, 220], { thickness: 2 })], rect, 1);
    let buf = readPixels();
    let vertCovered = 0, vertTotal = 0;
    for (let y = 35; y <= 105; y++) { vertTotal++; if (alphaAtGL(buf, 80, y) > 200) vertCovered++; }
    const gapAlpha = alphaAtGL(buf, 80, 130);

    // C. Exact 180-degree foldback on General LUT path (opaque + translucent, must NOT collapse via miterDot=1 bug)
    const foldPos = [60, 130, 240, 130, 60, 130];
    const foldColors = new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]);
    renderer.render([makePacket(4, foldPos, { colors: foldColors, thickness: 2 })], rect, 1);
    buf = readPixels();
    let foldCovered = 0, foldTotal = 0;
    for (let x = 62; x <= 238; x++) { foldTotal++; if (alphaAtGL(buf, x, 130) > 200) foldCovered++; }
    const foldApexAlpha = alphaAtGL(buf, 240, 130);

    const foldTransColors = new Float32Array([1, 0, 0, 0.5, 0, 1, 0, 0.5, 0, 0, 1, 0.5]);
    renderer.render([makePacket(41, foldPos, { colors: foldTransColors, thickness: 4 })], rect, 1);
    buf = readPixels();
    const foldTransMidAlpha = alphaAtGL(buf, 150, 130);
    const foldTransApexAlpha = alphaAtGL(buf, 240, 130);

    // D. Dashed sharp-peak line (General shader) validated against dashDistances
    const dashPos = [100, 20, 105, 220, 110, 20];
    renderer.render([makePacket(5, dashPos, { thickness: 2, dashPattern: [12, 8] })], rect, 1);
    buf = readPixels();
    const segLen = Math.hypot(5, 200);
    let onChecks = 0, onHit = 0, offChecks = 0, offZero = 0;
    for (let d = 3; d < segLen - 3; d += 2) {
      const phase = (expectedDashOn.phase0Start + d) % expectedDashOn.period;
      const frac = d / segLen;
      const gx = 100 + 5 * frac, gy = 20 + 200 * frac;
      // Avoid 1.5px transition boundary around dash edges (0, 12, 20)
      // Also require >= 3.5px separation from the descending right lobe (110 - 5*frac) when checking gap zeros
      const rightLobeX = 110 - 5 * frac;
      if (phase > 2 && phase < 10) {
        onChecks++;
        const m = Math.max(alphaAtGL(buf, gx - 1, gy), alphaAtGL(buf, gx, gy), alphaAtGL(buf, gx + 1, gy));
        if (m > 0) onHit++;
      } else if (phase > 14 && phase < 18 && Math.abs(rightLobeX - gx) > 3.5) {
        offChecks++;
        if (alphaAtGL(buf, gx, gy) === 0) offZero++;
      }
    }

    // E. Dense translucent LUT smooth & horizontal lines at 0.25, 0.5, 1, 4 px spacing (General shader)
    const denseSpacingAlphas = {};
    for (const step of [0.25, 0.5, 1, 4]) {
      const pts = [];
      const cols = [];
      for (let x = 40; x <= 240; x += step) {
        pts.push(x, 130);
        cols.push(0.2, 0.6, 1.0, 0.5);
      }
      renderer.render([makePacket(10 + step * 100, pts, { colors: new Float32Array(cols), thickness: 4 })], rect, 1);
      buf = readPixels();
      const samples = [];
      for (let x = 60; x <= 220; x += 4) samples.push(alphaAtGL(buf, x, 130));
      denseSpacingAlphas[String(step)] = {
        min: Math.min(...samples),
        max: Math.max(...samples),
      };
    }

    // E2. Smooth gently curved translucent LUT line at 0.25, 0.5, 1, 4 px spacing
    const curveSpacingAlphas = {};
    for (const step of [0.25, 0.5, 1, 4]) {
      const curvePts = [], curveCols = [];
      for (let x = 40; x <= 320; x += step) {
        const y = 130 + 30 * Math.sin((x - 40) * 0.015);
        curvePts.push(x, y);
        curveCols.push(0.2, 0.8, 0.3, 0.5);
      }
      renderer.render([makePacket(200 + step * 100, curvePts, { colors: new Float32Array(curveCols), thickness: 4 })], rect, 1);
      buf = readPixels();
      const samples = [];
      for (let x = 80; x <= 280; x += 8) {
        const y = 130 + 30 * Math.sin((x - 40) * 0.015);
        samples.push(alphaAtGL(buf, x, y));
      }
      curveSpacingAlphas[String(step)] = {
        min: Math.min(...samples),
        max: Math.max(...samples),
      };
    }

    // F. Critical tangent-shift threshold:
    // F1. S-bend control (opposite 90-deg turns -> nextShift == prevShift, |diff| == 0 -> always miter, single-blended ~128)
    const sBendControl = {};
    for (const segLen of [8, 6, 4]) {
      const pts = [80, 80, 140, 80, 140, 80 + segLen, 200, 80 + segLen];
      const cols = new Float32Array(pts.length * 2);
      for (let i = 0; i < pts.length / 2; i++) { cols[i * 4] = 1; cols[i * 4 + 1] = 0.4; cols[i * 4 + 2] = 0.2; cols[i * 4 + 3] = 0.5; }
      renderer.render([makePacket(300 + segLen, pts, { colors: cols, thickness: 4 })], rect, 1);
      buf = readPixels();
      sBendControl[String(segLen)] = {
        midAlpha: alphaAtGL(buf, 140, 80 + segLen / 2),
        leftRunAlpha: alphaAtGL(buf, 110, 80),
        rightRunAlpha: alphaAtGL(buf, 170, 80 + segLen),
      };
    }

    // F2. U-bend (two same-direction 90-deg turns -> prevShift = +3px, nextShift = -3px -> |diff| = 6px for thickness=4, radius=3px):
    // Probe pixel (139, 79) sits at (139.5, 79.5), inside segment 1's miter (x+y=219 < 220) and 0.71px from corner (140, 80):
    // - segLen=8 (> 6): middle bar uses miter (strictly on x+y>=220), so (139, 79) is single-blended (~128)
    // - segLen=6 (== 6): boundary case stays continuous across the bar
    // - segLen=5.9 & 4 (< 6): self-intersection guard fires -> middle bar falls back to capsule extending below y=80,
    //   overlapping (139, 79) to ~191 while keeping the short vertical bar 100% continuous
    const uBendCritical = {};
    for (const segLen of [8, 6, 5.9, 4]) {
      const pts = [80, 80, 140, 80, 140, 80 + segLen, 80, 80 + segLen];
      const cols = new Float32Array(pts.length * 2);
      for (let i = 0; i < pts.length / 2; i++) { cols[i * 4] = 1; cols[i * 4 + 1] = 0.4; cols[i * 4 + 2] = 0.2; cols[i * 4 + 3] = 0.5; }
      renderer.render([makePacket(350 + Math.round(segLen * 10), pts, { colors: cols, thickness: 4 })], rect, 1);
      buf = readPixels();
      let barCovered = 0, barTotal = 0;
      for (let y = 80; y <= Math.floor(80 + segLen); y++) { barTotal++; if (alphaAtGL(buf, 140, y) >= 122) barCovered++; }
      uBendCritical[String(segLen)] = {
        barCovered,
        barTotal,
        midAlpha: alphaAtGL(buf, 140, 80 + segLen / 2),
        cornerProbeAlpha: alphaAtGL(buf, 139, 79),
        bottomRunAlpha: alphaAtGL(buf, 110, 80),
        topRunAlpha: alphaAtGL(buf, 110, 80 + segLen),
      };
    }

    // F3. Near-90-degree angle threshold switch (turn 88 deg -> miter vs turn 92 deg -> acute capsule)
    // Probe (179, 119) at (179.5, 119.5): inside segment 1 and within 0.71px of corner (180, 120)
    const near90Results = {};
    for (const turnDeg of [88, 92]) {
      const rad = (turnDeg * Math.PI) / 180;
      const p0 = [80, 120], p1 = [180, 120];
      const p2 = [180 + Math.cos(rad) * 100, 120 + Math.sin(rad) * 100];
      const cols = new Float32Array([0.2, 0.5, 1, 0.5, 0.2, 0.5, 1, 0.5, 0.2, 0.5, 1, 0.5]);
      renderer.render([makePacket(380 + turnDeg, [...p0, ...p1, ...p2], { colors: cols, thickness: 4 })], rect, 1);
      buf = readPixels();
      near90Results[String(turnDeg)] = {
        beforeCornerAlpha: alphaAtGL(buf, 160, 120),
        cornerAlpha: alphaAtGL(buf, 180, 120),
        cornerProbeAlpha: alphaAtGL(buf, 179, 119),
        afterCornerAlpha: alphaAtGL(buf, 180 + Math.cos(rad) * 20, 120 + Math.sin(rad) * 20),
      };
    }

    // Isolated two-segment acute translucent LUT peak (alpha = 0.5)
    const acutePts = [100, 40, 104, 220, 108, 40];
    const acuteCols = new Float32Array([1, 0, 0, 0.5, 0, 0, 1, 0.5, 1, 0, 0, 0.5]);
    renderer.render([makePacket(400, acutePts, { colors: acuteCols, thickness: 4 })], rect, 1);
    buf = readPixels();
    let acuteCovered = 0, acuteTotal = 0;
    for (let y = 50; y <= 210; y += 2) {
      acuteTotal++;
      const frac = (y - 40) / 180;
      const gx = 100 + 4 * frac;
      if (Math.max(alphaAtGL(buf, gx - 1, y), alphaAtGL(buf, gx, y), alphaAtGL(buf, gx + 1, y)) > 0) acuteCovered++;
    }
    const acuteApexAlpha = alphaAtGL(buf, 104, 219);

    // G. Translucent single-color sharp peak & self-intersecting trajectory (routes through LineCoverageRenderer -> exact single-pass 0.5 alpha!)
    const trajPts = [100, 40, 104, 220, 108, 40, 80, 130, 130, 130];
    renderer.render([makePacket(500, trajPts, { color: [0.1, 0.3, 0.9, 0.5], thickness: 4 })], rect, 1);
    buf = readPixels();
    const trajCoverageStats = renderer.lineStrip?.getCoverageStats?.() ?? null;
    const trajApexAlpha = alphaAtGL(buf, 104, 219);
    const trajCrossAlpha = alphaAtGL(buf, 102, 130); // intersection of rising lobe & horizontal crossing

    // H. Same-frame mixed pipeline switching: Coverage -> General LUT -> Coverage
    const pCov1 = makePacket(601, [-Infinity, 50, 20, 60, 120, 60], { color: [1, 0, 0, 1], thickness: 4 });
    const pGen = makePacket(602, [140, 130, 260, 130], {
      colors: new Float32Array([0, 1, 0, 1, 0, 1, 0, 1]),
      thickness: 4,
    });
    const pCov2 = makePacket(603, [380, 200, 280, 200, 350, 220], { color: [0, 0, 1, 1], thickness: 4 });
    renderer.render([pCov1, pGen, pCov2], rect, 1);
    buf = readPixels();
    const mixedSwitch = {
      cov1: [...buf.subarray((60 * 400 + 70) * 4, (60 * 400 + 70) * 4 + 4)],
      gen: [...buf.subarray((130 * 400 + 200) * 4, (130 * 400 + 200) * 4 + 4)],
      cov2: [...buf.subarray((200 * 400 + 330) * 4, (200 * 400 + 330) * 4 + 4)],
    };

    renderer.dispose();
    return {
      dupCoveragePixels,
      dupGeneralPixels,
      vertCovered,
      vertTotal,
      gapAlpha,
      foldCovered,
      foldTotal,
      foldApexAlpha,
      foldTransMidAlpha,
      foldTransApexAlpha,
      onChecks,
      onHit,
      offChecks,
      offZero,
      denseSpacingAlphas,
      curveSpacingAlphas,
      sBendControl,
      uBendCritical,
      near90Results,
      acuteCovered,
      acuteTotal,
      acuteApexAlpha,
      trajCoveragePasses: trajCoverageStats?.compositePasses ?? 0,
      trajApexAlpha,
      trajCrossAlpha,
      mixedSwitch,
    };
  }, { expectedDashOn });

  assert.equal(pageErrors.length, 0, `Browser errors: ${pageErrors.join('; ')}`);

  // Assert A: zero-length duplicates draw zero pixels in both pipelines
  assert.equal(lowLevel.dupCoveragePixels, 0, 'Coverage path must not emit stray dots for zero-length segments');
  assert.equal(lowLevel.dupGeneralPixels, 0, 'General path must not emit stray dots for zero-length segments');

  // Assert B: vertical segment continuous, NaN gap empty
  assert.equal(lowLevel.vertCovered, lowLevel.vertTotal, 'Vertical segment must remain fully rendered');
  assert.equal(lowLevel.gapAlpha, 0, 'NaN gap must stay empty');

  // Assert C: exact 180-degree foldback on general path (opaque & translucent) renders continuously
  assert.equal(lowLevel.foldCovered, lowLevel.foldTotal, '180-degree foldback must render continuously');
  assert.ok(lowLevel.foldApexAlpha > 200, '180-degree foldback apex must be covered');
  assert.ok(lowLevel.foldTransMidAlpha >= 186 && lowLevel.foldTransMidAlpha <= 198, `Translucent 180-deg foldback overlap alpha expected ~191: ${lowLevel.foldTransMidAlpha}`);
  assert.ok(lowLevel.foldTransApexAlpha >= 186 && lowLevel.foldTransApexAlpha <= 198, `Translucent 180-deg foldback apex alpha expected ~191: ${lowLevel.foldTransApexAlpha}`);

  // Assert D: dashed sharp peak honors dashDistances on/off intervals
  assert.ok(lowLevel.onChecks >= 20 && lowLevel.offChecks >= 10);
  assert.equal(lowLevel.onHit, lowLevel.onChecks, `Dashed sharp peak missed on-dash segments: ${lowLevel.onHit}/${lowLevel.onChecks}`);
  assert.equal(lowLevel.offZero, lowLevel.offChecks, `Dashed sharp peak bled into off-dash gaps: ${lowLevel.offZero}/${lowLevel.offChecks}`);

  // Assert E: dense translucent LUT lines (0.25..4 px) keep single-blended ~0.5 alpha (no jump to 0.9375)
  for (const [step, stats] of Object.entries(lowLevel.denseSpacingAlphas)) {
    assert.ok(stats.min >= 124 && stats.max <= 132, `Horizontal translucent LUT spacing=${step} over-blended: ${JSON.stringify(stats)}`);
  }
  for (const [step, stats] of Object.entries(lowLevel.curveSpacingAlphas)) {
    assert.ok(stats.min >= 122 && stats.max <= 136, `Smooth curved translucent LUT spacing=${step} over-blended: ${JSON.stringify(stats)}`);
  }

  // Assert F1: S-bend control keeps miter (single-blended ~128 across 4/6/8px)
  for (const [len, r] of Object.entries(lowLevel.sBendControl)) {
    assert.ok(r.midAlpha >= 124 && r.midAlpha <= 132, `S-bend control segLen=${len} unexpected alpha: ${JSON.stringify(r)}`);
    assert.ok(r.leftRunAlpha >= 124 && r.leftRunAlpha <= 132, `S-bend control segLen=${len} left run mismatch: ${r.leftRunAlpha}`);
    assert.ok(r.rightRunAlpha >= 124 && r.rightRunAlpha <= 132, `S-bend control segLen=${len} right run mismatch: ${r.rightRunAlpha}`);
  }
  // Assert F2: U-bend critical guard: segLen=8 stays miter (~128 at probe (139,79)), segLen=6 stays continuous at exact threshold,
  // and segLen=5.9 & 4 trigger capsule fallback (bar 100% continuous + probe overlap ~191 proves guard branch fired)
  assert.equal(lowLevel.uBendCritical['8'].barCovered, lowLevel.uBendCritical['8'].barTotal);
  assert.ok(lowLevel.uBendCritical['8'].cornerProbeAlpha >= 124 && lowLevel.uBendCritical['8'].cornerProbeAlpha <= 132, `U-bend segLen=8 should remain miter (~128): ${JSON.stringify(lowLevel.uBendCritical['8'])}`);
  assert.equal(lowLevel.uBendCritical['6'].barCovered, lowLevel.uBendCritical['6'].barTotal);
  for (const len of ['5.9', '4']) {
    const r = lowLevel.uBendCritical[len];
    assert.equal(r.barCovered, r.barTotal, `U-bend segLen=${len} short bar must stay continuous: ${JSON.stringify(r)}`);
    assert.ok(r.cornerProbeAlpha >= 184 && r.cornerProbeAlpha <= 198, `U-bend segLen=${len} must trigger capsule fallback at corner probe (~191 vs miter ~128): ${JSON.stringify(r)}`);
    assert.ok(r.bottomRunAlpha >= 124 && r.bottomRunAlpha <= 132 && r.topRunAlpha >= 124 && r.topRunAlpha <= 132);
  }
  // Assert F3: Near-90-deg angle switch (88 deg turn -> miter ~128 at probe; 92 deg turn -> acute capsule ~191 at probe, both continuous)
  assert.ok(lowLevel.near90Results['88'].cornerAlpha >= 124 && lowLevel.near90Results['88'].cornerProbeAlpha >= 124 && lowLevel.near90Results['88'].cornerProbeAlpha <= 132, `88-deg turn must stay single-blended miter: ${JSON.stringify(lowLevel.near90Results['88'])}`);
  assert.ok(lowLevel.near90Results['92'].cornerAlpha >= 124 && lowLevel.near90Results['92'].cornerProbeAlpha >= 184 && lowLevel.near90Results['92'].cornerProbeAlpha <= 198, `92-deg turn must enter capsule fallback without gap: ${JSON.stringify(lowLevel.near90Results['92'])}`);
  for (const deg of ['88', '92']) {
    assert.ok(lowLevel.near90Results[deg].beforeCornerAlpha >= 124 && lowLevel.near90Results[deg].beforeCornerAlpha <= 132);
    assert.ok(lowLevel.near90Results[deg].afterCornerAlpha >= 124 && lowLevel.near90Results[deg].afterCornerAlpha <= 132);
  }
  assert.equal(lowLevel.acuteCovered, lowLevel.acuteTotal, `Acute LUT peak had gaps: ${lowLevel.acuteCovered}/${lowLevel.acuteTotal}`);
  assert.ok(lowLevel.acuteApexAlpha >= 122 && lowLevel.acuteApexAlpha <= 198, `Isolated 2-segment acute LUT peak apex alpha out of [0.5, 0.75]: ${lowLevel.acuteApexAlpha}`);

  // Assert G: single-color translucent sharp peak & self-intersecting trajectory keep exact single-pass 0.5 alpha via LineCoverageRenderer
  assert.ok(lowLevel.trajCoveragePasses > 0, 'Non-monotonic solid line must use LineCoverageRenderer');
  assert.ok(lowLevel.trajApexAlpha >= 124 && lowLevel.trajApexAlpha <= 132, `Single-color translucent sharp apex over-darkened: ${lowLevel.trajApexAlpha}`);
  assert.ok(lowLevel.trajCrossAlpha >= 124 && lowLevel.trajCrossAlpha <= 132, `Single-color translucent self-intersection over-darkened: ${lowLevel.trajCrossAlpha}`);

  // Assert H: same-frame mixed pipeline switching preserves all 3 strokes accurately
  assert.ok(lowLevel.mixedSwitch.cov1[0] > 200 && lowLevel.mixedSwitch.cov1[3] > 200, `Mixed switch cov1 failed: ${lowLevel.mixedSwitch.cov1}`);
  assert.ok(lowLevel.mixedSwitch.gen[1] > 200 && lowLevel.mixedSwitch.gen[3] > 200, `Mixed switch gen failed: ${lowLevel.mixedSwitch.gen}`);
  assert.ok(lowLevel.mixedSwitch.cov2[2] > 200 && lowLevel.mixedSwitch.cov2[3] > 200, `Mixed switch cov2 failed: ${lowLevel.mixedSwitch.cov2}`);

  console.log(JSON.stringify({ status: 'passed', fftResult, lowLevel }, null, 2));
} finally {
  await browser?.close();
  await service.close();
}
