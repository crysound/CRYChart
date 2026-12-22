# Changelog

All notable changes to `@crysound/crychart` are documented in this file.

## [1.0.16] - 2026-12-22

### Fixes
- **Single-row polar amplitude tick labels (`polar-layout`)**: Keeps all polar amplitude axis tick labels aligned on a single line along the radial axis instead of staggering colliding labels into multiple rows. Prioritizes the inner and outer amplitude endpoints and hides any intermediate tick label that overlaps previously placed labels (`reason: 'overlap'`), while preserving all concentric grid circles and keeping `amplitudeTitle` cleanly offset below the tick row.

## [1.0.15] - 2026-12-21

### Fixes
- **Axis layout synchronization after auto-fit interval updates (`ChartXY`, `Axis`, `axis-canvas`, `data-invalidation`)**: Re-runs `Chart.layout()` after `Axis.updateAuto()` mutates axis intervals in `Chart.renderNow()` (with bounded cross-axis pixel-scroll-margin recalibration and single post-auto `layoutchange` publication), adds bounded two-pass XY layout stabilization with group-consistent multi-parallel conservative fallback (`mergeConservativeAxisCanvasLayout`), and preserves `intervalchange` / `layoutchange` / `render` listener invalidations triggered during rendering without scheduling redundant rAF frames for absorbed auto-fit updates. Eliminates Y-axis tick label and axis title overlap during real-time streaming auto-fit transitions.

## [1.0.14] - 2026-12-19

### Fixes
- **Logarithmic axis positive-bound auto-fit (`ChartXY`, `Axis`, `data-bounds`, `data-runs`)**: Excludes non-positive (`<= 0`, e.g. DC `0 Hz`) samples when computing `PointLineAreaSeries` bounds for logarithmic axes across full fitting, visible-range fitting, automatic pending/rolling updates, and X-axis viewport culling without mutating raw dataset values or altering linear `getColumnBoundsStats`.
- **Precision & dynamic range on logarithmic fit**: Removes the artificial `b.end * 1e-6` clamp when `b.start > 0`, and preserves exact zero-margin endpoints in `Axis.fittedBounds` without `10 ** Math.log10(x)` floating-point round-trip drift.

## [1.0.13] - 2026-12-17

### Fixes & WebGL2 Resource Lifecycle
- **Explicit standalone WebGL2 release (`DataRenderer`, `Chart3D`)**: Calls `WEBGL_lose_context.loseContext()` on owned (non-shared) WebGL2 contexts during `DataRenderer.dispose()` after sub-renderers dispose, and rolls back `Chart3D` constructor failures so standalone contexts do not accumulate and evict `SharedWebGLContext`.
- **Synchronous canvas backing release (`ChartXY`, `Polar`, `SharedWebGLContext`)**: Resets `underlay`, `canvas`, `overlay`, and cached offscreen canvases (`heatCache`, `spectrogramCache`, `polarHeatCache`) to `0x0` on disposal/series removal, reuses `polarHeatCache` canvases across redraws, and shrinks owned `SharedWebGLContext` backing canvases to `1x1` when `getChartCount()` reaches `0`.
- **Lost-context resilience without `"Shader compilation failed"` crashes (`SharedWebGLContext`, `DataRenderer`, `DataRendererHeatmap`, `DataRendererSpectrogram`, `DataRenderer3D`)**: Unifies lost-context checks across initial and cached `acquire()`, re-reads capabilities on `webglcontextrestored`, swaps locked lost-WebGL2 standalone canvases for a fresh Canvas2D canvas on `'auto'` mode, dispatches `crychartcontextlost` symmetrically with `crychartcontextrestored`, and guards sub-renderer construction/restore/3D lazy initialization against lost contexts.
- **Line rendering fidelity**: Includes sharp-peak line collapse prevention and log-axis solid line coverage admission.

## [1.0.12] - 2026-12-12

### Fixes & Interaction
- **Dynamic `{ passive }` wheel listeners (`ChartXY`, `Axis`)**: Keeps overlay and axis `wheel` listeners `{ passive: true }` by default when wheel zoom is inactive and no public `wheel` listeners are registered, switching dynamically to `{ passive: false }` only while chart/axis wheel zoom or custom wheel handlers are active so page scrolling over multi-chart grids stays compositor-driven without scroll jitter.
- **Idle `pointermove` fast-skip (`ChartXY`)**: Skips redundant hover cursor geometry work and repaints when idle pointer movement targets a chart without active interactive hover work.
- **Offscreen pre-warming (`SharedWebGLContext`)**: Uses `rootMargin: "120px 0px"` on the shared-context `IntersectionObserver` to pre-warm chart cards approaching the viewport during rapid scrolling.

### Performance
- **192k streaming LongTask elimination**: Added dense display hysteresis, compact 8-byte VBOs, lazy overlay 2D context allocation, and a linear projection fast path.

### Testing & Tooling
- **High-load & UI interaction browser suites (`test:browser:highload`, `test:browser:interactions`)**: Added real-browser high-load edge cases, UI interaction verification, and CI AST coverage gate enforcement (`test:browser:coverage:ci`).

## [1.0.11] - 2026-12-07

### Performance
- **Zero-touch idle `overlay` and fail-safe `underlay` 2D layer caching (`ChartXY`)**: Eliminated redundant per-frame Canvas 2D `clearRect` and axis/grid redraws on pure data frames when axes are fixed and no overlay elements (cursor, legend, on-top annotations, `SegmentSeries`, zoom drag, UI widgets) are active. Uses a default-invalidate revision counter (`underlayRevision++` ahead of frame/offscreen short-circuits) with a narrow `WeakMap`-backed data-only channel (`src/core/data-invalidation.ts`) for `PointLineAreaSeries`, `HeatmapSeries`, and `SpectrogramSeries` data appends, preserving 2D `contextrestored` recovery, resize invalidation, cursor state resets, and structured custom-cursor dispatch.
- **Deduplicated `root.style.background` writes**: Avoids redundant DOM style mutations when chart background CSS has not changed.

### Testing & Tooling
- **OpenTest multi-chart parallel browser suite (`npm run test:browser:opentest`)**: Added real-Chrome verification covering 20-channel 3-chart Monitor streaming (with `SharedWebGLContext`, paged 660k wrap-around `LineDisplayCache`/`LineBlockCache`, and P0 fixed-axis layer-cache assertions), 6-chart mixed XY + tiled `SpectrogramSeries` (uniform and explicit log Y axes, `float32`/`uint16-normalized`/`float16`, overview/detail LOD, retention pruning, WebGL context restore, Canvas2D fallback), and `createCRYChartAdapter`, wired into the CI `browser` job.
- **Browser AST coverage runner (`npm run test:browser:coverage`)**: Added `istanbul-lib-instrument` / `istanbul-lib-coverage` UI branch coverage collection across browser suites with `try/finally` clean `dist/` restoration and dirty-bundle protection.
- **Opt-in headless Chrome mode (`CRYCHART_HEADLESS=1`)**: Added `--headless=new` support in `scripts/visible-browser.mjs` for non-disruptive local browser test runs while preserving visible-window default behavior.

## [1.0.10] - 2026-12-03

### Added
- **Tiled WebGL2 `SpectrogramSeries` (`ChartXY.addSpectrogramSeries`)**: Added tiled time-frequency spectrogram engine supporting uniform (`step`) and arbitrary monotonic (`values`) Y axes, linear and logarithmic Y-axis projection with zero/negative-frequency clipping, dual-layer coarse overview + high-resolution detail windows (`setOverview` / `setDetailWindow` / `clearDetailWindow` / `onDetailNeeded`), unit-gated `float32` / `float16` storage, hard CPU/GPU memory budgets with rolling retention eviction, and exact `sampleAtWorld` / `solveNearest` queries.
- **Unified series ID allocation (`series-id.ts`)**: Shared monotonic series IDs across `PointLineAreaSeries`, `HeatmapSeries`, and `SpectrogramSeries` to prevent GPU palette cache collisions.

### Performance
- **Multi-tier `LineDisplayCache` up to `262144`-sample pages**: Added Tier 2/3 page sizes (`262144/1024`, `262144/4096`) using `Uint32Array` extremum indices when `pageSize > 65536`, 50% downgrade hysteresis, `maxPages = 512` promotion cap on Tier 0/1, memoized fallback keys, and per-page `useLocalOrigins` Float32 precision recovery for long high-sample-rate recordings (e.g. >131s @ 192 kHz).
- **High-water-mark `SharedWebGLContext` backing canvas**: Kept the shared WebGL2 drawing buffer monotonically non-shrinking (clamped to `min(MAX_RENDERBUFFER_SIZE, MAX_VIEWPORT_DIMS)`) with top-left sub-rect `present()` blitting and unified `gl.drawingBufferHeight` Y-origin across XY, heatmap, and spectrogram renderers.

## [1.0.9] - 2026-12-01

### Performance
- **Paged-column fast paths in `LineDisplayCache`**: Enabled single-page `PagedColumns` to delegate directly to `buildDensePage` (with evicted prefix clipping via `subarray(off)`) and added leaf-level `scanDenseLeaf` fast scanning for multi-page `PagedColumns` without per-sample virtual `get()` dispatch.
- **Zero-closure paged/affine `original-v4` chunk extraction**: Replaced per-sample `reader()` closures in `extractLineChunk()` with direct per-page typed-array reads for `y` and single-run `affine x` reads across `[neighborFirst, neighborNext)`, with `try/finally`-guarded reusable scratch buffers that preserve boundary-chunk topology semantics.
- **Ledger scale reuse and in-place page capacity growth**: Added `normSpan` and `maxSelectedScale` aggregate fields to `LineSelectionLedger` to allow mathematically conservative scale reuse across minor auto-range jitter while preserving exact pixel-threshold validity, and replaced full-ledger rebuilds on `page-capacity-growth` with post-miss in-place `growCapacity()`.

## [1.0.8] - 2026-12-01

### Performance
- **Zero-readback shared WebGL2 coverage frames**: Added `beginKnownCapturedFrame` and per-frame clean-baseline tracking in `SharedWebGLContext`, `Renderer`, `LineStripRenderer`, and `LineCoverageRenderer`, eliminating per-frame `gl.getParameter()` / `gl.isEnabled()` pipeline stalls in shared WebGL2 mode while preserving strict context-loss and non-coverage safety restoration.
- **Axis text-width measurement cache**: Added a bounded `WeakMap` per-context `measureText()` cache in `axis-canvas.ts` (cleared automatically on `document.fonts` `loadingdone` when available), drastically reducing redundant Canvas 2D text layout calls across multi-chart dashboards.
- **O(log N) monotonic range lookup**: Upgraded `DataSetXY.findRange()` to use binary search for strictly monotonic (`asc` / `desc`) `affine`, `paged`, and `dense` columns via `getColumnOrder()`.

### Added
- **`SeriesOptions.columnStorage`**: Exposed optional `ColumnStoragePolicy` forwarding from `PointLineAreaSeries` to `DataSetXY` (for example `{ mode: 'paged' }`) to enable memory-efficient paged streaming buffers.

## [1.0.7] - 2026-12-01

### Added
- `SharedWebGLContext`, `SharedContextOptions`, and `SharedWebGLContextStats` for optional single-context WebGL2 rendering across multiple 2D charts.
- `cryChart({ sharedContext | sharedContextOptions })` (`CryChartOptions`) and `getSharedContext()` on the returned context, with automatic injection for `ChartXY`, `Polar`, and `Dashboard` children.
- `ChartOptions.sharedContext` (`SharedWebGLContext | null`), allowing per-chart opt-in or opt-out (`null`) from a `cryChart()`-level shared context.
- `FrameworkChartOptions.sharedContext` in `createCRYChartAdapter`.
- Offscreen render culling via `IntersectionObserver` (`cullOffscreen`, enabled by default in shared mode).

### Behavior Notes
- **2D charts only**: Shared WebGL2 contexts support `ChartXY` and `Polar` (including GPU heatmaps and `experimentalLineCoverage`). Passing `sharedContext` explicitly to `Chart3D` throws `UnsupportedFeatureError`; `cryChart()` and `Dashboard` do not inject `sharedContext` into `Chart3D`.
- **2D presentation canvas**: In shared mode, each chart's data layer (`chart.canvas`) is presented as a 2D canvas, so `chart.canvas.getContext('webgl2')` returns `null`.
- **Context-level antialiasing**: Per-chart `antialias` does not take effect in shared mode; MSAA is controlled by `SharedContextOptions.antialias` (defaults to `false`).
- **Offscreen culling**: When `cullOffscreen` is enabled (default), offscreen charts defer scheduled `requestAnimationFrame` draws (including animations) until they re-enter the viewport, where animations resume from the current timestamp. Explicit `renderNow()` and `captureFrame()` / `exportToImage()` calls still render synchronously.
- **Context loss and restoration**: When the shared WebGL2 context is lost, all charts sharing it freeze on their last rendered 2D frame (unless resized while lost, which clears the backing canvas as in default mode) and automatically redraw once the context is restored.
- **Disposal order**: Dispose all charts registered to an externally created `SharedWebGLContext` before calling `sharedContext.dispose()`.

## [1.0.6] - 2026-11-30
- Reduced 3D mesh and wireframe allocations by reusing unchanged topology while preserving sample values and ordered geometry.
