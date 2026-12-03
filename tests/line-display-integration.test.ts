import test from 'node:test';
import assert from 'node:assert/strict';
import {ChartXY} from '../src/chart.js';
import {DataSetXY} from '../src/core/data.js';
import {SolidLine, SolidFill, ColorRGBA} from '../src/core/styles.js';

const rect = {left: 100, top: 80, width: 800, height: 420};
function setup() {
  const chart = new ChartXY({experimentalLineDisplayPixels: 1});
  chart.getDefaultAxisX().setInterval({start: 0, end: 1000});
  chart.getDefaultAxisY().setInterval({start: -1.5, end: 1.5});
  const data = new DataSetXY({schema: {x: {storage: Float64Array, auto: true, pattern: 'progressive'}, y: {storage: Float64Array}}});
  data.setMaxSampleCount(48000);
  data.appendSamples({y: Float64Array.from({length: 48000}, (_,i) => i % 997 ? Math.sin(i * .017) : NaN)}, {start: 0, step: 1000 / 48000});
  const series = chart.addLineSeries({schema: data.schema}).setDataSet(data).setDataMapping({x:'x',y:'y'});
  series.setStrokeStyle(new SolidLine({thickness:2,fillStyle:new SolidFill({color:ColorRGBA(30,200,170,255)})}));
  return {chart,data,series};
}

test('display integration keeps complete raw readback and bounds while publishing reduced diagnostic packets', () => {
  const {chart,data,series} = setup(), before = data.readBack();
  const packets = series.drawLineDisplayPackets(rect,rect,1,1), stats=series.getLineDisplayStats()!;
  assert.equal(packets.length,1); assert.equal(stats.retainedSourceSamples,48000); assert.ok(stats.submittedDisplaySamples<10000);
  assert.equal(series.getSampleCount(),48000); assert.deepEqual(data.readBack(),before);
  assert.ok(series.getXYProjectionStorageBytes()>0); assert.equal(series.getLineBlockStats(),undefined);
  assert.ok(series.bounds('y')!.start<-0.99&&series.bounds('y')!.end>0.99);
  chart.dispose(); assert.equal(data.getSampleCount(),48000); data.dispose();
});

test('display caches release on hide, remapping, external clear, fallback and series disposal', () => {
  const {chart,data,series} = setup();
  const prepare=()=>{series.drawLineDisplayPackets(rect);assert.ok(series.getLineDisplayStats());};
  prepare();series.setVisible(false);assert.equal(series.getLineDisplayStats(),undefined);series.setVisible(true);
  prepare();series.setDataMapping({x:'x',y:'y'});assert.equal(series.getLineDisplayStats(),undefined);
  prepare();series.drawLinePackets(rect);assert.equal(series.getLineDisplayStats(),undefined);
  prepare();data.clear();assert.equal(series.getLineDisplayStats(),undefined);assert.equal(series.getSampleCount(),0);
  data.appendSamples({y:new Float64Array(48000).fill(.2)},{start:0,step:1000/48000});prepare();
  series.dispose();assert.equal(series.getLineDisplayStats(),undefined);assert.equal(series.getXYProjectionStorageBytes(),0);assert.equal(data.getSampleCount(),48000);
  chart.dispose();data.dispose();
});

test('display options reject invalid pixel limits and sparse source falls back without fabricated reduction', () => {
  for(const value of [0,-1,NaN,Infinity,5])assert.throws(()=>new ChartXY({experimentalLineDisplayPixels:value}),RangeError);
  const chart=new ChartXY(),series=chart.addLineSeries();series.addArraysXY([0,1,2],[1,2,1]);
  const packets=series.drawLineDisplayPackets(rect);assert.equal(packets[0]!.count,3);assert.equal(series.getLineDisplayStats(),undefined);chart.dispose();
});

test('dense bounded stream view keeps raw precision, spikes and gaps through wrap and zoom', () => {
  const chart=new ChartXY(),count=262144,base=1700000000000,step=.125;
  const data=new DataSetXY({schema:{x:{storage:Float64Array,auto:true},y:{storage:Float64Array}}}).setMaxSampleCount(count);
  const value=(i:number)=>i%10007===0?NaN:i%997===0?1.2:i%991===0?-1.2:.7*Math.sin(i*.019);
  data.appendSamples({y:Float64Array.from({length:count},(_,i)=>value(i))},{start:base,step});
  const series=chart.addLineSeries({schema:data.schema}).setDataSet(data).setDataMapping({x:'x',y:'y'});
  series.setStrokeStyle(new SolidLine({thickness:2,fillStyle:new SolidFill({color:ColorRGBA(30,200,170,255)})}));
  chart.getDefaultAxisY().setInterval({start:-1.5,end:1.5,stopAxisAfter:true});
  const prepare=()=>{
    const first=data.getNextSampleIndex()-count;
    chart.getDefaultAxisX().setInterval({start:base+first*step,end:base+(first+count-1)*step,stopAxisAfter:true});
    const packets=series.drawStreamingLinePackets(rect,rect,1),stats=series.getLineDisplayStats()!;
    assert.ok(stats&&stats.displayReduction);assert.equal(stats.retainedSourceSamples,count);assert.equal(stats.sourceReduction,false);
    const projected=packets.flatMap(p=>Array.from({length:p.count},(_,i)=>p.positions[i*2+1]!+p.origin.y));
    assert.ok(projected.some(v=>Math.abs(v-1.2)<1e-6));assert.ok(projected.some(v=>Math.abs(v+1.2)<1e-6));
    assert.ok(projected.some(v=>!Number.isFinite(v)),'source gaps survive view preparation');
    const raw=data.readBack().data;
    for(let i=0;i<count;i++){assert.ok(Object.is(raw.y![i],value(first+i)));assert.equal(data.getValue('x',i),base+(first+i)*step);}
    assert.deepEqual(series.bounds('y'),{start:-1.2,end:1.2});
  };
  prepare();data.appendSamples({y:Float64Array.from({length:137},(_,i)=>value(count+i))},{start:base+count*step,step});prepare();
  chart.getDefaultAxisX().setInterval({start:base+200*step,end:base+300*step,stopAxisAfter:true});
  series.drawStreamingLinePackets(rect);assert.equal(series.getLineDisplayStats(),undefined,'zoom restores exact source blocks');
  series.dispose();assert.equal(series.getXYProjectionStorageBytes(),0);assert.equal(data.getSampleCount(),count);chart.dispose();data.dispose();
});

test('automatic dense view excludes transparent strokes, areas and unbounded retention', () => {
  const chart=new ChartXY(),count=262144;
  const data=new DataSetXY({schema:{x:{storage:Float64Array,auto:true},y:{storage:Float64Array}}});
  data.appendSamples({y:new Float64Array(count).fill(.25)},{start:0,step:1});
  const series=chart.addLineSeries({schema:data.schema}).setDataSet(data).setDataMapping({x:'x',y:'y'});
  chart.getDefaultAxisX().setInterval({start:0,end:count,stopAxisAfter:true});chart.getDefaultAxisY().setInterval({start:-1,end:1,stopAxisAfter:true});
  const style=(alpha:number)=>new SolidLine({thickness:2,fillStyle:new SolidFill({color:ColorRGBA(30,200,170,alpha)})});
  series.setStrokeStyle(style(255));series.drawStreamingLinePackets(rect);assert.equal(series.getLineDisplayStats(),undefined);
  data.setMaxSampleCount(count);
  series.setStrokeStyle(style(128));series.drawStreamingLinePackets(rect);assert.equal(series.getLineDisplayStats(),undefined);
  series.setStrokeStyle(style(255)).setAreaFillStyle(new SolidFill({color:ColorRGBA(20,30,40,255)}));
  series.drawStreamingLinePackets(rect);assert.equal(series.getLineDisplayStats(),undefined);
  chart.dispose();data.dispose();
});

test('explicit display view preserves ordinary translucent raster and complete source geometry',()=>{
 const{chart,data,series}=setup();
 try{
  const before=data.readBack();series.drawLineDisplayPackets(rect);assert.ok(series.getLineDisplayStats());
  series.setStrokeStyle(new SolidLine({thickness:2,fillStyle:new SolidFill({color:ColorRGBA(30,200,170,128)})}));
  const packets=series.drawLineDisplayPackets(rect);
  assert.equal(series.getLineDisplayStats(),undefined);assert.equal(series.getLineBlockStats(),undefined);
  assert.equal(packets.length,1);assert.equal(packets[0].count,data.getSampleCount());
  assert.deepEqual(data.readBack(),before);
 }finally{chart.dispose();data.dispose();}
});

// Real Monitor retention and sample spacing. The first projection origin stays
// behind the rolling window until the tail crosses Float32's 2^16-ms boundary.
test('192kHz 60-second rolling waveform keeps display reduction across Float32 origin drift', () => {
  const count = 192000 * 60, batch = 192000 * 6, step = 1000 / 192000;
  const chart = new ChartXY({experimentalLineDisplayPixels: 1, experimentalLineDisplayPackets: true, experimentalLineCoverage: true});
  const data = new DataSetXY({schema: {x: {storage: Float64Array, auto: true, pattern: 'progressive'}, y: {storage: Float64Array}}});
  data.setMaxSampleCount(count);
  // Isolated peaks retain adjacent samples, including those that collide in
  // Float32. Constant data would omit the close neighbors and miss this bug.
  const values = (length: number, first = 0) => Float64Array.from({length}, (_, i) => (i + first) % 997 === 0 ? 1 : 0);
  data.appendSamples({y: values(count)}, {start: 1811059, step});
  const series = chart.addLineSeries({schema: data.schema}).setDataSet(data).setDataMapping({x: 'x', y: 'y'});
  series.setStrokeStyle(new SolidLine({thickness: 1, fillStyle: new SolidFill({color: ColorRGBA(30, 200, 170, 255)})}));
  chart.getDefaultAxisY().setInterval({start: -0.2, end: 1.2});
  try {
    let previousOrigin: number | undefined, originChanges = 0;
    for (let pass = 0; pass <= 7; pass++) {
      if (pass) data.appendSamples({y: values(batch, data.getNextSampleIndex())});
      chart.getDefaultAxisX().setInterval({start: data.getValue('x', 0)!, end: data.getValue('x', count - 1)!});
      const packets = series.drawLineDisplayPackets(rect, rect, 1.5, 1, true);
      const stats = series.getLineDisplayStats();
      assert.ok(stats, `pass ${pass}: display cache must not fall back to all ${count} raw samples`);
      assert.equal(series.getLineBlockStats(), undefined);
      assert.equal(data.getSampleCount(), count);
      assert.ok(stats.submittedDisplaySamples < 100000);
      if (pass) assert.ok(stats.sourceSamplesScannedThisUpdate <= batch + 32, 'old summary pages must survive a projection rebase');
      const origin = packets[0]!.origin.x;
      if (previousOrigin !== undefined && previousOrigin !== origin) originChanges++;
      previousOrigin = origin;
      for (const packet of packets) {
        assert.ok(packet.strictlyMonotonicX);
        for (let i = 1; i < packet.count; i++) assert.ok(packet.positions[i * 2]! > packet.positions[(i - 1) * 2]!);
      }
    }
    assert.ok(originChanges >= 2, 'exercise repeated origin recovery, not just initial projection');
  } finally {chart.dispose(); data.dispose();}
});

test('192kHz >70s paged waveform promotes LineDisplayCache tier without falling back to raw LineBlockCache and downgrades on zoom', () => {
  // Exceeds Tier 0 limit (3276 pages * 4096 = 13,418,496 samples = 69.89s @ 192kHz).
  const initialCount = 13_410_000;
  const appendBatch = 600_000; // Crosses 14,010,000 samples (> 13.42M Tier 0 limit)
  const step = 1000 / 192000;
  const chart = new ChartXY({experimentalLineDisplayPixels: 1, experimentalLineDisplayPackets: true, experimentalLineCoverage: true});
  const data = new DataSetXY({
    schema: {x: {storage: Float64Array, auto: true, pattern: 'progressive'}, y: {storage: Float64Array}},
    columnStorage: {mode: 'paged', pageSize: 4096, maxPoolBytesPerStorage: 1024 * 1024},
  });
  data.setMaxSampleCount({mode: 'auto'});
  const chunk = new Float64Array(192000);
  for (let offset = 0; offset < initialCount; offset += chunk.length) {
    const len = Math.min(chunk.length, initialCount - offset);
    const slice = len === chunk.length ? chunk : chunk.subarray(0, len);
    slice.fill(0);
    // Inject a known positive spike inside the first 100k samples and negative spike near 13.4M
    if (offset === 0) slice[50000] = 9.5;
    if (offset + len > 13_400_000 && offset <= 13_400_000) slice[13_400_000 - offset] = -8.5;
    data.appendSamples({y: slice}, offset === 0 ? {start: 0, step} : undefined);
  }
  const series = chart.addLineSeries({schema: data.schema}).setDataSet(data).setDataMapping({x: 'x', y: 'y'});
  series.setStrokeStyle(new SolidLine({thickness: 1, fillStyle: new SolidFill({color: ColorRGBA(30, 200, 170, 255)})}));
  chart.getDefaultAxisY().setInterval({start: -10, end: 10});

  try {
    // Pass 1: Tier 0 (<= 13.42M samples)
    chart.getDefaultAxisX().setInterval({start: 0, end: (initialCount - 1) * step});
    series.drawLineDisplayPackets(rect, rect, 1.5, 1, true);
    const statsT0 = series.getLineDisplayStats();
    assert.ok(statsT0, 'Tier 0 should use display cache before 13.42M');
    assert.equal(series.getLineBlockStats(), undefined);
    assert.ok(statsT0.summaryBytes <= 8 * 1024 * 1024);

    // Pass 2: Append past 13.42M -> promotes to Tier 1 (32768/128), still <= 8 MiB, NO LineBlockCache fallback!
    const tail = new Float64Array(appendBatch);
    tail[appendBatch - 100] = 7.25;
    data.appendSamples({y: tail});
    const totalCount = data.getSampleCount();
    chart.getDefaultAxisX().setInterval({start: 0, end: (totalCount - 1) * step});
    const packetsT1 = series.drawLineDisplayPackets(rect, rect, 1.5, 1, true);
    const statsT1 = series.getLineDisplayStats();
    assert.ok(statsT1, 'Tier 1 must keep display simplification past 13.42M samples');
    assert.equal(series.getLineBlockStats(), undefined, 'must NOT fall back to raw LineBlockCache');
    assert.equal(statsT1.displayReduction, true);
    assert.ok(statsT1.summaryBytes <= 8 * 1024 * 1024, `summaryBytes=${statsT1.summaryBytes} must stay <= 8 MiB`);
    assert.ok(statsT1.submittedDisplaySamples < 100000, `submitted=${statsT1.submittedDisplaySamples}`);

    // Verify all 3 injected extrema survived Tier 1 simplification
    const allY: number[] = [];
    for (const p of packetsT1) {
      for (let i = 0; i < p.count; i++) allY.push(p.positions[i * 2 + 1]! + p.origin.y);
    }
    assert.ok(allY.some((v) => Math.abs(v - 9.5) < 1e-3), '9.5 spike must survive Tier 1');
    assert.ok(allY.some((v) => Math.abs(v - (-8.5)) < 1e-3), '-8.5 spike must survive Tier 1');
    assert.ok(allY.some((v) => Math.abs(v - 7.25) < 1e-3), '7.25 tail spike must survive Tier 1');

    // Pass 3: Incremental tail append in Tier 1 only scans newly appended tail samples (not all 14M!)
    const smallTail = new Float64Array(4096);
    data.appendSamples({y: smallTail});
    chart.getDefaultAxisX().setInterval({start: 0, end: (data.getSampleCount() - 1) * step});
    series.drawLineDisplayPackets(rect, rect, 1.5, 1, true);
    const statsInc = series.getLineDisplayStats()!;
    assert.ok(statsInc.sourceSamplesScannedThisUpdate <= 4096 + 256, `expected incremental scan, got ${statsInc.sourceSamplesScannedThisUpdate}`);

    // Pass 4: Zoom into [0, 5s] (< 50% of Tier 0 budget) -> smoothly downgrades back to Tier 0 with spike intact
    chart.getDefaultAxisX().setInterval({start: 0, end: 5000});
    const zoomPackets = series.drawLineDisplayPackets(rect, rect, 1.5, 1, true);
    const statsZoom = series.getLineDisplayStats()!;
    assert.ok(statsZoom.summaryPages < 300);
    const zoomY: number[] = [];
    for (const p of zoomPackets) for (let i = 0; i < p.count; i++) zoomY.push(p.positions[i * 2 + 1]! + p.origin.y);
    assert.ok(zoomY.some((v) => Math.abs(v - 9.5) < 1e-3), '9.5 spike must survive zoom downgrade');

    // Pass 5: Zoom back out to full 14M -> promotes cleanly back to Tier 1 without fallback
    chart.getDefaultAxisX().setInterval({start: 0, end: (data.getSampleCount() - 1) * step});
    series.drawLineDisplayPackets(rect, rect, 1.5, 1, true);
    assert.ok(series.getLineDisplayStats(), 'zoom back out must stay on Tier 1');
    assert.equal(series.getLineBlockStats(), undefined);
  } finally {chart.dispose(); data.dispose();}
});

test('repeated non-summary resource-limit fallback memoizes key and avoids rebuilding display cache every frame', () => {
  const {chart, data, series} = setup(20000);
  try {
    // First populate via normal call, then swap in a tiny maximumDisplaySamples cache at Tier 0.
    series.drawLineDisplayPackets(rect, rect, 1, 1, true);
    const tiny = new (series as any).lineDisplay.constructor({maximumDisplaySamples: 10});
    let updateCalls = 0;
    const origUpdate = tiny.update.bind(tiny);
    tiny.update = (req: any) => { updateCalls++; return origUpdate(req); };
    (series as any).lineDisplay.dispose();
    (series as any).lineDisplay = tiny;

    // Frame 1 hits resource-limit (:671) and falls back.
    series.drawLineDisplayPackets(rect, rect, 1, 1, true);
    assert.equal(series.getLineDisplayStats(), undefined);
    assert.equal(updateCalls, 1);

    // Frame 2 with identical data/viewport skips redundant LineDisplayCache.update() rebuild!
    series.drawLineDisplayPackets(rect, rect, 1, 1, true);
    assert.equal(series.getLineDisplayStats(), undefined);
    assert.equal(updateCalls, 1, 'memoized fallback key must prevent per-frame summary rebuild');
  } finally {chart.dispose(); data.dispose();}
});

test('192kHz >131s (34.56M samples) paged waveform switches to per-page local origins without falling back to raw LineBlockCache', () => {
  // Exceeds single-origin Float32 sample precision limit at 192 kHz:
  // totalSpan/2 = 90,000 ms > 65,536 ms -> ulp(90,000) = 0.0078125 ms > step (0.005208 ms).
  const totalCount = 192000 * 180; // 34,560,000 samples (3 minutes @ 192 kHz)
  const step = 1000 / 192000;
  const chart = new ChartXY({experimentalLineDisplayPixels: 1, experimentalLineDisplayPackets: true, experimentalLineCoverage: true});
  const data = new DataSetXY({
    schema: {x: {storage: Float64Array, auto: true, pattern: 'progressive'}, y: {storage: Float64Array}},
    columnStorage: {mode: 'paged', pageSize: 4096, maxPoolBytesPerStorage: 1024 * 1024},
  });
  data.setMaxSampleCount({mode: 'auto'});
  const chunk = new Float64Array(192000);
  // Populate sharp alternating peaks near both edges so adjacent neighbors are retained and would collide under single origin.
  for (let sec = 0; sec < 180; sec++) {
    chunk.fill(0);
    if (sec === 0 || sec === 179) {
      for (let k = 10; k < 200; k += 2) chunk[k] = 5;
      chunk[100] = -7;
    }
    data.appendSamples({y: chunk}, sec === 0 ? {start: 0, step} : undefined);
  }
  const series = chart.addLineSeries({schema: data.schema}).setDataSet(data).setDataMapping({x: 'x', y: 'y'});
  series.setStrokeStyle(new SolidLine({thickness: 1, fillStyle: new SolidFill({color: ColorRGBA(30, 200, 170, 255)})}));
  chart.getDefaultAxisY().setInterval({start: -10, end: 10});

  try {
    chart.getDefaultAxisX().setInterval({start: 0, end: (totalCount - 1) * step});
    const packets = series.drawLineDisplayPackets(rect, rect, 1.5, 1, true);
    const stats = series.getLineDisplayStats();
    assert.ok(stats, '3-min 192kHz waveform must stay in LineDisplayCache via per-page local origins');
    assert.equal(series.getLineBlockStats(), undefined, 'must NOT fall back to raw LineBlockCache at >131s');
    assert.equal(stats.displayReduction, true);
    assert.ok(stats.submittedDisplaySamples < 100000, `submitted=${stats.submittedDisplaySamples}`);
    // Tier 2 (262144/1024) keeps packet/draw-call count bounded (~264 packets at 34.56M samples, down from >2100).
    assert.ok(stats.summaryPages <= 200, `expected <= 200 Tier 2 pages at 34.56M, got ${stats.summaryPages}`);
    assert.ok(packets.length > 10 && packets.length <= 400, `expected bounded packets <= 400, got ${packets.length}`);
    for (const p of packets) {
      assert.equal(p.strictlyMonotonicX, true);
      for (let i = 1; i < p.count; i++) assert.ok(p.positions[i * 2]! > p.positions[(i - 1) * 2]!);
    }

    // Incremental tail append after switching to local origins stays O(tail), not full rebuild!
    const tail = new Float64Array(4096);
    tail[2048] = 8.25;
    data.appendSamples({y: tail});
    chart.getDefaultAxisX().setInterval({start: 0, end: (data.getSampleCount() - 1) * step});
    const packets2 = series.drawLineDisplayPackets(rect, rect, 1.5, 1, true);
    const stats2 = series.getLineDisplayStats()!;
    assert.ok(stats2.sourceSamplesScannedThisUpdate <= 4096 + 1024, `expected incremental scan, got ${stats2.sourceSamplesScannedThisUpdate}`);
    assert.equal(stats2.projectionRebasesThisUpdate, 0);
    assert.ok(packets2.some((p) => {
      for (let i = 0; i < p.count; i++) if (Math.abs((p.positions[i * 2 + 1]! + p.origin.y) - 8.25) < 1e-3) return true;
      return false;
    }), 'tail spike must appear in local-origin display packets');
  } finally {chart.dispose(); data.dispose();}
});
