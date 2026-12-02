import test from 'node:test';
import assert from 'node:assert/strict';
import {DataSetXY} from '../src/core/data.js';
import {LineDisplayCache, type LineDisplayRequest, type LineDisplayResult} from '../src/line-display-cache.js';
import {LineSelectionLedger, ownLedgerPage, A} from '../src/line-selection-ledger.js';
import type {DrawPacket} from '../src/contracts.js';

function makeWaveform(count: number, offset = 0, withSpecials = false): Float64Array {
  const values = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const k = offset + i;
    if (withSpecials && k % 317 === 41) values[i] = NaN;
    else if (withSpecials && k % 733 === 11) values[i] = Infinity;
    else if (withSpecials && k % 997 === 7) values[i] = -Infinity;
    else if (withSpecials && k % 53 === 0) values[i] = 0.5; // equal tie extrema
    else values[i] = Math.sin(k * 0.037) * 2.5 + Math.cos(k * 0.213) * 0.8;
  }
  return values;
}

function flattenPositions(result: LineDisplayResult): Float32Array {
  assert.equal(result.kind, 'display');
  if (result.packet) return result.packet.positions;
  const packets = result.packets ?? [];
  let total = 0;
  for (const p of packets) total += p.count;
  const out = new Float32Array(total * 2);
  let cursor = 0;
  for (const p of packets) {
    const first = p.drawFirst ?? 0;
    const count = p.drawCount ?? p.count;
    out.set(p.positions.subarray(first * 2, (first + count) * 2), cursor * 2);
    cursor += count;
  }
  return out.subarray(0, cursor * 2);
}

function makeRequest(
  data: DataSetXY,
  opts: {
    first?: number;
    end?: number;
    xStart?: number;
    xEnd?: number;
    yStart?: number;
    yEnd?: number;
    width?: number;
    height?: number;
    maximumPixelSpan?: number;
    packetMode?: 'flat' | 'pages' | 'arena';
    reuseCertifiedPages?: boolean;
    reuseUnchangedGroups?: boolean;
    collectSourceIndices?: boolean;
  } = {},
): LineDisplayRequest {
  const next = data.getNextSampleIndex();
  const firstSampleIndex = next - data.getSampleCount();
  const first = opts.first ?? firstSampleIndex;
  const end = opts.end ?? next - 1;
  const xMin = opts.xStart ?? first * 0.001;
  const xMax = opts.xEnd ?? Math.max(xMin + 1, end * 0.001);
  const plotRect = {x: 0, y: 0, width: opts.width ?? 640, height: opts.height ?? 320};
  return {
    source: {
      identity: data,
      contentEpoch: data.getContentEpoch(),
      revision: data.revision,
      firstSampleIndex,
      nextSampleIndex: next,
      x: data.getColumnRuns('x'),
      y: data.getColumnRuns('y'),
    },
    strokeGroup: 1,
    coordinateMode: 'linear',
    projectionKey: 'x:y:linear',
    bindingRevision: 1,
    styleRevision: 1,
    visibleSegments: {first, end},
    domain: {
      x: {start: xMin, end: xMax},
      y: {start: opts.yStart ?? -4, end: opts.yEnd ?? 4},
    },
    clipRect: plotRect,
    style: {color: [0.1, 0.5, 0.9, 1], thickness: 1},
    monotonicX: 'verified-strict',
    plotRect,
    devicePixelRatio: 1,
    maximumPixelSpan: opts.maximumPixelSpan ?? 1,
    packetMode: opts.packetMode ?? 'flat',
    reuseCertifiedPages: opts.reuseCertifiedPages ?? false,
    reuseUnchangedGroups: opts.reuseUnchangedGroups ?? false,
    collectSourceIndices: opts.collectSourceIndices ?? true,
  };
}

test('P3-WP1: paged display tree matches dense bit-for-bit across pageSizes, incremental builds, ties, specials, and sub-page ring wraps', () => {
  for (const pageSize of [16, 1000, 1024, 4096, 8192]) {
    const dense = new DataSetXY({
      schema: {x: {storage: Float64Array, auto: true}, y: {storage: Float64Array}},
    }).setMaxSampleCount(20000);
    const paged = new DataSetXY({
      schema: {x: {storage: Float64Array, auto: true}, y: {storage: Float64Array}},
      columnStorage: {mode: 'paged', pageSize},
    }).setMaxSampleCount(20000);
    const cacheDense = new LineDisplayCache();
    const cachePaged = new LineDisplayCache();
    try {
      // Incremental appends crossing leaves, page boundaries, and equal ties / NaN / +/-Infinity.
      const batchSizes = [777, 1300, 2900, 4096, 3500, 5100];
      let offset = 0;
      for (const size of batchSizes) {
        const y = makeWaveform(size, offset, true);
        dense.appendSamples({y}, {start: offset * 0.001, step: 0.001});
        paged.appendSamples({y}, {start: offset * 0.001, step: 0.001});
        offset += size;

        const rDense = cacheDense.update(makeRequest(dense, {packetMode: 'flat'}));
        const rPaged = cachePaged.update(makeRequest(paged, {packetMode: 'flat'}));
        assert.equal(rDense.kind, 'display', `pageSize=${pageSize} dense display`);
        assert.equal(rPaged.kind, 'display', `pageSize=${pageSize} paged display`);
        assert.deepEqual(Array.from(rPaged.sourceIndices), Array.from(rDense.sourceIndices), `pageSize=${pageSize} sourceIndices`);
        assert.deepEqual(Array.from(flattenPositions(rPaged)), Array.from(flattenPositions(rDense)), `pageSize=${pageSize} positions`);
      }
    } finally {
      cacheDense.dispose(); cachePaged.dispose(); dense.dispose(); paged.dispose();
    }
  }

  // Ring capacity smaller than one 4096 display page: prefix evicted within the same paged 4096 page.
  const denseSmall = new DataSetXY({
    schema: {x: {storage: Float64Array, auto: true}, y: {storage: Float64Array}},
  }).setMaxSampleCount(2500);
  const pagedSmall = new DataSetXY({
    schema: {x: {storage: Float64Array, auto: true}, y: {storage: Float64Array}},
    columnStorage: {mode: 'paged', pageSize: 4096},
  }).setMaxSampleCount(2500);
  const cDense = new LineDisplayCache();
  const cPaged = new LineDisplayCache();
  try {
    let offset = 0;
    for (let step = 0; step < 6; step++) {
      const len = 700;
      const y = makeWaveform(len, offset, true);
      denseSmall.appendSamples({y}, {start: offset * 0.001, step: 0.001});
      pagedSmall.appendSamples({y}, {start: offset * 0.001, step: 0.001});
      offset += len;

      const rd = cDense.update(makeRequest(denseSmall, {packetMode: 'flat'}));
      const rp = cPaged.update(makeRequest(pagedSmall, {packetMode: 'flat'}));
      assert.equal(rd.kind, 'display');
      assert.equal(rp.kind, 'display');
      assert.deepEqual(Array.from(rp.sourceIndices), Array.from(rd.sourceIndices));
      assert.deepEqual(Array.from(flattenPositions(rp)), Array.from(flattenPositions(rd)));
    }
  } finally {
    cDense.dispose(); cPaged.dispose(); denseSmall.dispose(); pagedSmall.dispose();
  }
});

test('P3-WP1: malformed or short paged getPage() responses safely fall back to exact NaN reader semantics', () => {
  const count = 4096;
  const full = makeWaveform(count, 0, false);
  const shortPage = full.subarray(0, 1024); // truncated page
  const refValues = new Float64Array(count);
  refValues.set(shortPage, 0);
  refValues.fill(NaN, 1024);

  const dense = new DataSetXY({
    schema: {x: {storage: Float64Array, auto: true}, y: {storage: Float64Array}},
  }).setMaxSampleCount(count);
  dense.appendSamples({y: refValues}, {start: 0, step: 0.001});

  const cRef = new LineDisplayCache();
  const cShort = new LineDisplayCache();
  const cUndef = new LineDisplayCache();
  try {
    const reqRef = makeRequest(dense, {packetMode: 'flat'});
    const rRef = cRef.update(reqRef);
    const rShort = cShort.update({
      ...reqRef,
      source: {
        ...reqRef.source,
        y: {
          kind: 'paged',
          firstIndex: 0,
          count,
          pageSize: 4096,
          revision: 1,
          storage: Float64Array,
          bytesPerElement: 8,
          getPage: () => shortPage,
        },
      },
    });
    assert.equal(rRef.kind, 'display');
    assert.equal(rShort.kind, 'display');
    assert.deepEqual(Array.from(rShort.sourceIndices), Array.from(rRef.sourceIndices));
    assert.deepEqual(Array.from(flattenPositions(rShort)), Array.from(flattenPositions(rRef)));

    const allNaN = new DataSetXY({
      schema: {x: {storage: Float64Array, auto: true}, y: {storage: Float64Array}},
    }).setMaxSampleCount(count);
    allNaN.appendSamples({y: new Float64Array(count).fill(NaN)}, {start: 0, step: 0.001});
    const reqNaN = makeRequest(allNaN, {packetMode: 'flat'});
    const rNaN = new LineDisplayCache().update(reqNaN);
    const rUndef = cUndef.update({
      ...reqNaN,
      source: {
        ...reqNaN.source,
        y: {
          kind: 'paged',
          firstIndex: 0,
          count,
          pageSize: 4096,
          revision: 1,
          storage: Float64Array,
          bytesPerElement: 8,
          getPage: () => undefined,
        },
      },
    });
    assert.equal(rNaN.kind, 'display');
    assert.equal(rUndef.kind, 'display');
    assert.deepEqual(Array.from(rUndef.sourceIndices), Array.from(rNaN.sourceIndices));
    allNaN.dispose();
  } finally {
    cRef.dispose(); cShort.dispose(); cUndef.dispose(); dense.dispose();
  }
});

test('P3-WP2: direct readers & scratch buffers preserve boundary chunks (empty groups), halos, and multi-run affine seams', () => {
  const data = new DataSetXY({
    schema: {x: {storage: Float64Array, auto: true}, y: {storage: Float64Array}},
    columnStorage: {mode: 'paged', pageSize: 4096},
  }).setMaxSampleCount(20000);
  const cache = new LineDisplayCache();
  try {
    // Append multiple short runs with varying steps so AffineColumnRun seams land inside 4096 pages.
    let t = 0;
    const runs = [
      {count: 1500, step: 0.001},
      {count: 1800, step: 0.0015},
      {count: 2500, step: 0.001},
      {count: 6000, step: 0.002},
      {count: 4200, step: 0.001},
    ];
    let offset = 0;
    for (const run of runs) {
      data.appendSamples({y: makeWaveform(run.count, offset, true)}, {start: t, step: run.step});
      t += run.count * run.step;
      offset += run.count;
    }

    // Clip inside first and last pages so BOTH appendBoundary calls AND hasBefore/hasAfter halo emits execute.
    const first = 513;
    const end = offset - 617;
    const xRuns = data.getColumnRuns('x');
    assert.equal(xRuns.kind, 'affine');
    const req = makeRequest(data, {
      first,
      end,
      xStart: 0.5,
      xEnd: t - 0.5,
      packetMode: 'flat',
      reuseUnchangedGroups: true,
      collectSourceIndices: true,
    });
    const res = cache.update(req);
    assert.equal(res.kind, 'display');
    // Verify halo samples exist at both boundaries.
    assert.equal(res.sourceIndices[0], first - 1);
    assert.equal(res.sourceIndices[res.sourceIndices.length - 1], end + 1);

    // Compare against a dense dataset with identical explicit X and Y (disables affine fast path).
    const readback = data.readBack();
    const explicit = new DataSetXY({
      schema: {x: {storage: Float64Array}, y: {storage: Float64Array}},
    }).setMaxSampleCount(20000);
    explicit.appendSamples({x: readback.data.x!, y: readback.data.y!});
    const refCache = new LineDisplayCache();
    try {
      const refRes = refCache.update(makeRequest(explicit, {
        first,
        end,
        xStart: 0.5,
        xEnd: t - 0.5,
        packetMode: 'flat',
        reuseUnchangedGroups: true,
        collectSourceIndices: true,
      }));
      assert.equal(refRes.kind, 'display');
      assert.deepEqual(Array.from(res.sourceIndices), Array.from(refRes.sourceIndices));
      assert.deepEqual(Array.from(flattenPositions(res)), Array.from(flattenPositions(refRes)));
    } finally {
      refCache.dispose(); explicit.dispose();
    }

    // Verify boundary chunks in arena mode do not leak topology groups/groupLookup.
    const arenaCache = new LineDisplayCache();
    try {
      const a1 = arenaCache.update(makeRequest(data, {
        first,
        end,
        xStart: 0.5,
        xEnd: t - 0.5,
        packetMode: 'arena',
        reuseUnchangedGroups: true,
        collectSourceIndices: false,
      }));
      assert.equal(a1.kind, 'display');
      // Cached pages exist; boundary queries run on clipped interior pages.
      const pagesMap = (arenaCache as unknown as {pages: Map<number, {selected?: {groups: Int32Array; groupLookup?: Uint16Array}}>}).pages;
      assert.ok(pagesMap.size >= 3);
      // Scratch arrays must be empty after update().
      const scratchSel = (arenaCache as unknown as {scratchSelection: number[]}).scratchSelection;
      const scratchTop = (arenaCache as unknown as {scratchTopology: number[]}).scratchTopology;
      assert.equal(scratchSel.length, 0);
      assert.equal(scratchTop.length, 0);
    } finally {
      arenaCache.dispose();
    }
  } finally {
    cache.dispose(); data.dispose();
  }
});

test('P3-WP3: LineSelectionLedger differential test across 1-ULP scale jitter, in-place capacity growth, and real zoom miss', () => {
  const totalSamples = 4096 * 90; // grows past initial 64-page tree capacity -> triggers in-place growth
  const data = new DataSetXY({
    schema: {x: {storage: Float64Array, auto: true}, y: {storage: Float64Array}},
    columnStorage: {mode: 'paged', pageSize: 4096},
  }).setMaxSampleCount(totalSamples);
  const certified = new LineDisplayCache();
  const reference = new LineDisplayCache();
  try {
    // Seed initial 10 pages.
    let offset = 0;
    const step = 0.001;
    const seedCount = 4096 * 10;
    data.appendSamples({y: makeWaveform(seedCount, offset, false)}, {start: 0, step});
    offset += seedCount;

    const windowDuration = 4096 * 80 * step;
    const runFrame = (xStart: number, xEnd: number, width = 640) => {
      const next = data.getNextSampleIndex();
      const firstIdx = Math.max(next - data.getSampleCount(), Math.floor(xStart / step));
      const endIdx = Math.min(next - 1, Math.ceil(xEnd / step));
      const baseOpts = {
        first: firstIdx,
        end: endIdx,
        xStart,
        xEnd,
        width,
        packetMode: 'arena' as const,
        reuseUnchangedGroups: true,
        collectSourceIndices: false,
      };
      const rc = certified.update(makeRequest(data, {...baseOpts, reuseCertifiedPages: true}));
      const rr = reference.update(makeRequest(data, {...baseOpts, reuseCertifiedPages: false}));
      assert.equal(rc.kind, 'display');
      assert.equal(rr.kind, 'display');
      const posC = flattenPositions(rc);
      const posR = flattenPositions(rr);
      assert.equal(posC.length, posR.length, `position count mismatch at xStart=${xStart}, xEnd=${xEnd}`);
      assert.deepEqual(Array.from(posC), Array.from(posR), `positions mismatch at xStart=${xStart}, xEnd=${xEnd}`);
      // largestSimplifiedPixelSpan must agree within floating-point rounding and remain conservative.
      const diff = Math.abs(rc.stats.largestSimplifiedPixelSpan - rr.stats.largestSimplifiedPixelSpan);
      assert.ok(diff <= Math.max(1, rr.stats.largestSimplifiedPixelSpan) * 1e-12, `span diff ${diff}`);
      return {rc, rr};
    };

    // Frame 0: seeds ledger at 10 pages.
    runFrame(0, windowDuration);

    // Phase 1: Ramp up from 10 -> 75 pages with +/-1 ULP scale jitter; must grow in-place without page-capacity-growth miss!
    let prevHits = 0;
    let growthHits = 0;
    for (let i = 0; i < 65; i++) {
      const chunk = 4096;
      data.appendSamples({y: makeWaveform(chunk, offset, false)}, {start: offset * step, step});
      offset += chunk;
      const jitter = (i % 2 === 0 ? 1 : -1) * Number.EPSILON * windowDuration * 2;
      const {rc} = runFrame(0, windowDuration + jitter);
      const deltaStats = rc.stats.selectionDelta!;
      assert.notEqual(deltaStats.lastReason, 'page-capacity-growth', `unexpected page-capacity-growth miss at frame ${i}`);
      if (deltaStats.hits > prevHits) {
        growthHits++;
        prevHits = deltaStats.hits;
      }
    }
    assert.ok(growthHits >= 60, `expected >=60 ledger hits during ramp + jitter, got ${growthHits}`);

    // Phase 2: Rolling scroll with +/-1 ULP window jitter for 20 frames -> must keep hitting ledger!
    let scrollHits = 0;
    for (let i = 0; i < 20; i++) {
      const chunk = 2048;
      data.appendSamples({y: makeWaveform(chunk, offset, false)}, {start: offset * step, step});
      offset += chunk;
      const xEnd = offset * step;
      const jitter = (i % 3 - 1) * Number.EPSILON * windowDuration * 4;
      const xStart = Math.max(0, xEnd - windowDuration + jitter);
      const {rc} = runFrame(xStart, xEnd);
      if (rc.stats.selectionDelta!.hits > prevHits) {
        scrollHits++;
        prevHits = rc.stats.selectionDelta!.hits;
      }
    }
    assert.ok(scrollHits >= 18, `expected >=18 ledger hits during rolling scroll with jitter, got ${scrollHits}`);

    // Phase 3: Real zoom-out (scale *= 0.45 -> scale / maxSelectedScale < 0.5) MUST miss!
    const xEnd3 = offset * step;
    const xStart3 = Math.max(0, xEnd3 - windowDuration);
    const {rc: rcZoomOut} = runFrame(xStart3, xEnd3, Math.round(640 * 0.45));
    assert.equal(rcZoomOut.stats.selectionDelta!.lastReason, 'seeded', 'zoom-out < 0.5x must miss and re-seed');

    // Re-hit once at zoomed-out scale so ledger is active again.
    data.appendSamples({y: makeWaveform(2048, offset, false)}, {start: offset * step, step});
    offset += 2048;
    const xEnd4 = offset * step;
    const xStart4 = Math.max(0, xEnd4 - windowDuration);
    const {rc: rcZoomOutHit} = runFrame(xStart4, xEnd4, Math.round(640 * 0.45));
    assert.equal(rcZoomOutHit.stats.selectionDelta!.lastReason, 'certified-complete-middle');

    // Phase 4: Real zoom-in (scale *= 2.8 -> normSpan * scale > maximumSpan) MUST miss!
    const {rc: rcZoomIn} = runFrame(xStart4, xEnd4, Math.round(640 * 0.45 * 2.8));
    assert.equal(rcZoomIn.stats.selectionDelta!.lastReason, 'seeded', 'zoom-in exceeding maximumSpan must miss and re-seed');
  } finally {
    certified.dispose(); reference.dispose(); data.dispose();
  }
});

test('P3-WP3: LineSelectionLedger in-place grow preserves tree consistency if followed by miss and re-prepare', () => {
  const data = new DataSetXY({
    schema: {x: {storage: Float64Array, auto: true}, y: {storage: Float64Array}},
    columnStorage: {mode: 'paged', pageSize: 4096},
  }).setMaxSampleCount(4096 * 20);
  // Small maxPages = 16, start by seeding 4 pages (initial capacity = min(16, max(64, 8)) = 16 -> use maxPages=128 to test grow 64->128)
  const dataBig = new DataSetXY({
    schema: {x: {storage: Float64Array, auto: true}, y: {storage: Float64Array}},
    columnStorage: {mode: 'paged', pageSize: 4096},
  }).setMaxSampleCount(4096 * 100);
  const ledger = new LineSelectionLedger(4096, 128);
  try {
    // Seed 64 pages so capacity starts at 128? Let's seed 20 pages so capacity = 64, then grow to 70 pages (64 -> 128)!
    dataBig.appendSamples({y: makeWaveform(4096 * 20, 0, false)}, {start: 0, step: 0.001});
    const makeSource = () => {
      const next = dataBig.getNextSampleIndex();
      return {
        identity: dataBig,
        contentEpoch: dataBig.getContentEpoch(),
        revision: dataBig.revision,
        firstSampleIndex: next - dataBig.getSampleCount(),
        nextSampleIndex: next,
        x: dataBig.getColumnRuns('x'),
        y: dataBig.getColumnRuns('y'),
      };
    };
    const policy = (scale: number) => ({
      identity: dataBig,
      binding: 1,
      projection: 'x:y:linear:original-v4',
      preserveNeighbors: true,
      reuseGroups: true,
      numbers: [scale, 1, 1, undefined, 0, 0, 0, 0, 0],
    });
    const makePage = (index: number, scale: number) => {
      const positions = new Float32Array([index * 4.096, 0, (index + 0.5) * 4.096, 1]);
      const selected = {
        indices: new Float64Array([index * 4096, index * 4096 + 2048]),
        positions,
        groups: new Int32Array([1, 0, 4096, 0, 2]),
        strict: true,
        maximumXError: 0,
        maximumYError: 0,
        largestSpan: 0.8,
        scale,
      };
      return ownLedgerPage(index, selected, [{key: `${index * 4096}:middle`, selected, first: 0, end: 2}], 0.8);
    };
    const pages = Array.from({length: 20}, (_, i) => makePage(i, 10));
    assert.equal(ledger.seed(makeSource(), policy(10), 0, 4096 * 20, pages), true);

    // Append 50 more pages -> total 70 pages (> initial capacity 64, <= maxPages 128).
    dataBig.appendSamples({y: makeWaveform(4096 * 50, 4096 * 20, false)}, {start: 4096 * 20 * 0.001, step: 0.001});
    // First attempt with bad scale (0.4x) MUST miss BEFORE growing capacity.
    assert.equal(ledger.prepare(makeSource(), policy(4), 0, 4096 * 70), undefined);
    assert.equal(ledger.getStats().lastReason, 'selection-policy-changed');
    // Second attempt with valid 1-ULP jittered scale MUST succeed and grow capacity cleanly.
    const plan = ledger.prepare(makeSource(), policy(10 + 1e-12), 0, 4096 * 70);
    assert.ok(plan, 'expected plan after valid prepare');
    assert.equal(plan.stable[A.normSpan], 0.08);
    assert.equal(plan.stable[A.maxSelectedScale], 10);
  } finally {
    ledger.dispose(); data.dispose(); dataBig.dispose();
  }
});
