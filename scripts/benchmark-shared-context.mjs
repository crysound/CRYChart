import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { connectVisibleChrome, ensureTestServer } from "./visible-browser.mjs";

const port = Number(process.env.CRYCHART_PORT ?? 4178);
const baseURL = `http://127.0.0.1:${port}`;
const durationMs = Number(process.env.CRYCHART_BENCH_MS ?? 30000);
const outArgIndex = process.argv.indexOf("--output");
const outputPath =
  outArgIndex >= 0 && process.argv[outArgIndex + 1]
    ? process.argv[outArgIndex + 1]
    : undefined;

function sampleWindowsGpuProcessMB() {
  if (process.platform !== "win32") return null;
  try {
    // Isolate strictly to the dedicated port-9223 test Chrome instance's GPU child process
    // (ParentProcessId matching the --remote-debugging-port=9223 browser process); never
    // fall back to summing unrelated Chrome instances.
    const script =
      "$browser = Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -like '*--remote-debugging-port=9223*' -and $_.CommandLine -notlike '*--type=*' } | Select-Object -First 1; " +
      "if (-not $browser) { '' ; exit 0 }; " +
      "$procs = @(Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.ParentProcessId -eq $browser.ProcessId -and $_.CommandLine -like '*--type=gpu-process*' }); " +
      "if ($procs.Count -eq 0) { '' ; exit 0 }; " +
      "$ws = ($procs | Measure-Object -Property WorkingSetSize -Sum).Sum; " +
      "$pm = ($procs | Measure-Object -Property PrivatePageCount -Sum).Sum; " +
      "@{ browserPid = $browser.ProcessId; gpuPid = $procs[0].ProcessId; workingSetMB = [math]::Round($ws / 1MB, 2); privateMB = [math]::Round($pm / 1MB, 2); count = $procs.Count } | ConvertTo-Json -Compress";
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    return out ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

async function runScenario(page, spec) {
  await page.goto(`${baseURL}/tests/browser.html`);
  await page.setViewportSize({ width: 1280, height: 860 });

  const gpuSamples = [];
  const gpuTimer = setInterval(() => {
    const sample = sampleWindowsGpuProcessMB();
    if (sample) gpuSamples.push(sample);
  }, 2000);

  let result;
  try {
    result = await page.evaluate(async (cfg) => {
      const lib = await import("/dist/crychart.js");
      const root = document.getElementById("chart");
      root.replaceChildren();
      root.style.cssText =
        "display:flex;flex-wrap:wrap;gap:4px;width:1260px;padding:4px;align-content:flex-start;";

      const lc = cfg.shared
        ? lib.cryChart({
            sharedContextOptions: { cullOffscreen: cfg.cullOffscreen },
          })
        : lib.cryChart();
      const shared = lc.getSharedContext();

      const charts = [];
      const seriesList = [];
      const pointsPerBatchPerLine = 50; // 4 lines * 50 pts * 50 Hz = 10,000 pts/sec/chart
      const batchIntervalMs = 20;
      let renderEvents = 0;
      let currentFrameRenderMs = 0;
      const frameRenderSums = [];
      const rafIntervals = [];
      let longTasks = 0;
      let contextWarnings = 0;

      const origWarn = console.warn;
      console.warn = (...args) => {
        if (args.some((a) => /Too many active WebGL contexts/i.test(String(a)))) {
          contextWarnings++;
        }
        return origWarn.apply(console, args);
      };

      let po;
      try {
        po = new PerformanceObserver((list) => {
          longTasks += list.getEntries().length;
        });
        po.observe({ type: "longtask", buffered: false });
      } catch {}

      for (let i = 0; i < cfg.chartCount; i++) {
        const [w, h] = cfg.sizes[i % cfg.sizes.length];
        const host = document.createElement("div");
        host.style.cssText = `width:${w}px;height:${h}px;position:relative;`;
        root.append(host);
        const chart = lc.ChartXY({ container: host });
        chart.getDefaultAxisX().setScrollStrategy(lib.AxisScrollStrategies.progressive);
        chart.getDefaultAxisY().setInterval({ start: -2, end: 2, stopAxisAfter: true });
        chart.on("render", ({ stats }) => {
          renderEvents++;
          currentFrameRenderMs += stats?.renderTimeMs ?? 0;
        });
        const lines = [];
        for (let l = 0; l < 4; l++) {
          const s = chart.addLineSeries({
            schema: { x: { auto: true }, y: {} },
          });
          s.setMaxSampleCount(20000);
          lines.push(s);
        }
        charts.push(chart);
        seriesList.push(lines);
      }

      // Warmup 1s before recording metrics.
      const yScratch = new Float32Array(pointsPerBatchPerLine);
      let cursor = 0;
      const pushBatch = () => {
        for (let k = 0; k < pointsPerBatchPerLine; k++) {
          yScratch[k] = Math.sin((cursor + k) * 0.05);
        }
        for (let i = 0; i < seriesList.length; i++) {
          const lines = seriesList[i];
          for (let l = 0; l < lines.length; l++) {
            lines[l].appendSamples(
              { y: yScratch },
              { start: cursor * 0.001, step: 0.001 },
            );
          }
        }
        cursor += pointsPerBatchPerLine;
      };

      const startTime = performance.now();
      const warmupEnd = startTime + 1500;
      const benchEnd = warmupEnd + cfg.durationMs;
      let recording = false;
      let lastRaf = 0;

      await new Promise((resolve) => {
        const interval = setInterval(() => {
          pushBatch();
          if (performance.now() >= benchEnd) {
            clearInterval(interval);
          }
        }, batchIntervalMs);

        const tick = (now) => {
          if (!recording && now >= warmupEnd) {
            recording = true;
            lastRaf = now;
            renderEvents = 0;
            currentFrameRenderMs = 0;
            longTasks = 0;
          } else if (recording) {
            rafIntervals.push(now - lastRaf);
            lastRaf = now;
            frameRenderSums.push(currentFrameRenderMs);
            currentFrameRenderMs = 0;
          }
          if (now >= benchEnd) {
            clearInterval(interval);
            resolve();
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });

      po?.disconnect();
      console.warn = origWarn;

      const percentile = (arr, p) => {
        if (!arr.length) return 0;
        const sorted = [...arr].sort((a, b) => a - b);
        const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
        return Number(sorted[idx].toFixed(2));
      };

      const sharedStats = shared ? shared.getStats() : null;
      lc.dispose();

      return {
        name: cfg.name,
        shared: cfg.shared,
        cullOffscreen: cfg.cullOffscreen,
        chartCount: cfg.chartCount,
        rafFrames: rafIntervals.length,
        rafMedianMs: percentile(rafIntervals, 0.5),
        rafP95Ms: percentile(rafIntervals, 0.95),
        frameRenderSumMedianMs: percentile(frameRenderSums, 0.5),
        frameRenderSumP95Ms: percentile(frameRenderSums, 0.95),
        renderEvents,
        longTasks,
        contextWarnings,
        sharedStats,
      };
    }, { ...spec, durationMs });
  } finally {
    clearInterval(gpuTimer);
  }

  const maxWorkingSetMB = gpuSamples.length
    ? Math.max(...gpuSamples.map((s) => s.workingSetMB))
    : null;
  const maxPrivateMB = gpuSamples.length
    ? Math.max(...gpuSamples.map((s) => s.privateMB))
    : null;
  return {
    ...result,
    gpuMemory: gpuSamples.length
      ? { maxWorkingSetMB, maxPrivateMB, samples: gpuSamples.length }
      : null,
  };
}

const service = await ensureTestServer(port);
let browser;
try {
  const conn = await connectVisibleChrome();
  browser = conn.browser;
  const page = conn.page;

  const scenarios = [
    {
      name: "S1_default",
      shared: false,
      cullOffscreen: false,
      chartCount: 12,
      sizes: [[300, 240]],
    },
    {
      name: "S1_shared",
      shared: true,
      cullOffscreen: false,
      chartCount: 12,
      sizes: [[300, 240]],
    },
    {
      name: "S2_default",
      shared: false,
      cullOffscreen: false,
      chartCount: 12,
      sizes: [
        [280, 220],
        [320, 250],
      ],
    },
    {
      name: "S2_shared",
      shared: true,
      cullOffscreen: false,
      chartCount: 12,
      sizes: [
        [280, 220],
        [320, 250],
      ],
    },
    {
      name: "S3_shared_50_no_cull",
      shared: true,
      cullOffscreen: false,
      chartCount: 50,
      sizes: [[240, 150]],
    },
    {
      name: "S3_shared_50_cull_on",
      shared: true,
      cullOffscreen: true,
      chartCount: 50,
      sizes: [[240, 150]],
    },
  ];

  const results = {};
  for (const spec of scenarios) {
    console.error(`Running ${spec.name} (${durationMs}ms)...`);
    results[spec.name] = await runScenario(page, spec);
  }

  const s1Ratio = Number(
    (results.S1_shared.rafP95Ms / Math.max(0.01, results.S1_default.rafP95Ms)).toFixed(3),
  );
  const s2Ratio = Number(
    (results.S2_shared.rafP95Ms / Math.max(0.01, results.S2_default.rafP95Ms)).toFixed(3),
  );
  const summary = {
    createdAt: new Date().toISOString(),
    browser: conn.metadata.Browser,
    durationMs,
    results,
    gates: {
      s1P95Ratio: s1Ratio,
      s1Pass: s1Ratio <= 1.2,
      s2P95Ratio: s2Ratio,
      s2Pass: s2Ratio <= 1.5,
      s3P95Ms: results.S3_shared_50_no_cull.rafP95Ms,
      s3ContextLosses: results.S3_shared_50_no_cull.sharedStats?.contextLosses ?? -1,
      s3Pass:
        results.S3_shared_50_no_cull.rafP95Ms <= 33 &&
        (results.S3_shared_50_no_cull.sharedStats?.contextLosses ?? 1) === 0 &&
        results.S3_shared_50_no_cull.contextWarnings === 0,
      s1GpuDefaultMB: results.S1_default.gpuMemory?.maxWorkingSetMB ?? null,
      s1GpuSharedMB: results.S1_shared.gpuMemory?.maxWorkingSetMB ?? null,
      s1GpuPass:
        results.S1_default.gpuMemory && results.S1_shared.gpuMemory
          ? results.S1_shared.gpuMemory.maxWorkingSetMB <=
            results.S1_default.gpuMemory.maxWorkingSetMB
          : null,
    },
  };

  if (outputPath) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, JSON.stringify(summary, null, 2));
  }
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await browser?.close();
  await service.close();
}
