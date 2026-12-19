import test from 'node:test';
import assert from 'node:assert/strict';
import {ChartXY} from '../src/chart.js';
import {AxisScrollStrategies} from '../src/core/styles.js';
import {DataSetXY} from '../src/core/data.js';
import {getColumnBoundsWithinOtherAxis} from '../src/data-bounds.js';

test('logarithmic X fit excludes DC 0 Hz bin for dense FFT spectra and preserves raw DC samples', () => {
  const chart = new ChartXY({defaultAxisX: {type: 'logarithmic', base: 10}});
  try {
    const axisX = chart.getDefaultAxisX().setScrollMargins(false);
    const line = chart.addLineSeries();
    const count = 6401;
    const xValues = Float64Array.from({length: count}, (_, i) => i * 1.5625);
    const yValues = Float32Array.from({length: count}, (_, i) => (i === 640 ? -20 : -120));
    line.appendSamples({xValues, yValues});

    // Fixed range -> fit view to data (Issue #1382 flow).
    axisX.setInterval({start: 907.434, end: 1090, stopAxisAfter: true});
    axisX.fit(false, true);
    assert.deepEqual(axisX.getInterval(), {start: 1.5625, end: 10000});
    assert.equal(axisX.getStopped(), true);

    // Rect zoom -> re-fit stays exact.
    axisX.setInterval({start: 500, end: 1500, stopAxisAfter: true});
    axisX.fit(false, true);
    assert.deepEqual(axisX.getInterval(), {start: 1.5625, end: 10000});

    // Raw data and public getXMin preserve 0 Hz DC bin.
    assert.equal(line.getXMin(), 0);
    assert.equal(line.getXMax(), 10000);
    assert.equal(line.getDataSet().readBack().data.xValues[0], 0);
  } finally {
    chart.dispose();
  }
});

test('logarithmic X fit excludes DC 0 Hz bin for affine auto-X spectra without dense materialization', () => {
  const data = new DataSetXY({schema: {xValues: {auto: true, storage: Float64Array}, yValues: {storage: Float32Array}}});
  const chart = new ChartXY({defaultAxisX: {type: 'logarithmic', base: 10}});
  try {
    const axisX = chart.getDefaultAxisX().setScrollMargins(false);
    const line = chart.addLineSeries({dataSet: data}).setDataMapping({x: 'xValues', y: 'yValues'});
    data.appendSamples({yValues: new Float32Array(6401).fill(-80)}, {start: 0, step: 1.5625});
    axisX.fit(false, true);
    assert.deepEqual(axisX.getInterval(), {start: 1.5625, end: 10000});
    assert.equal(data.getColumnRuns('xValues').kind, 'affine');
    assert.equal(line.getXMin(), 0);
  } finally {
    chart.dispose();
    data.dispose();
  }
});

test('logarithmic pending fit and auto-update wait for first positive point and honor visibility and dynamic range', () => {
  const chart = new ChartXY({defaultAxisX: {type: 'logarithmic', base: 10}});
  try {
    const axisX = chart.getDefaultAxisX().setScrollMargins(false);
    axisX.setInterval({start: 10, end: 1000, stopAxisAfter: true});
    const a = chart.addLineSeries();
    const hidden = chart.addLineSeries().setVisible(false);
    a.appendSamples({xValues: new Float64Array([-5, 0]), yValues: new Float32Array([1, 2])});
    hidden.appendSamples({xValues: new Float64Array([0.25, 20000]), yValues: new Float32Array([1, 2])});

    // All visible points are <= 0 -> pending fit remains armed and valid positive interval is preserved.
    axisX.fit(false, true);
    assert.equal(axisX.hasPendingFit(), true);
    assert.deepEqual(axisX.getInterval(), {start: 10, end: 1000});

    // Appending first positive points consumes pending fit and stops axis.
    a.appendSamples({xValues: new Float64Array([0.0625, 100]), yValues: new Float32Array([3, 4])});
    chart.renderNow();
    assert.equal(axisX.hasPendingFit(), false);
    assert.deepEqual(axisX.getInterval(), {start: 0.0625, end: 100});
    assert.equal(axisX.getStopped(), true);

    // > 6-decade positive data is never artificially clamped to end * 1e-6.
    a.clear();
    a.appendSamples({xValues: new Float64Array([0, 1e-4, 1e4]), yValues: new Float32Array([1, 2, 3])});
    axisX.fit(false, false);
    assert.deepEqual(axisX.getInterval(), {start: 1e-4, end: 1e4});
    assert.equal(axisX.getStopped(), false);

    // Single positive point with zero scroll margins retains sqrt(10) symmetric expansion.
    a.clear();
    a.appendSamples({xValues: new Float64Array([0, 5]), yValues: new Float32Array([1, 2])});
    axisX.fit(false, true);
    const singleton = axisX.getInterval();
    assert.ok(Math.abs(singleton.start - 5 / Math.sqrt(10)) < 1e-12);
    assert.ok(Math.abs(singleton.end - 5 * Math.sqrt(10)) < 1e-12);
  } finally {
    chart.dispose();
  }
});

test('default logarithmic axis without scroll margins preserves decade minimum end policy', () => {
  const chart = new ChartXY({defaultAxisX: {type: 'logarithmic', base: 10}});
  try {
    const line = chart.addLineSeries();
    line.appendSamples({xValues: new Float64Array([0, 100, 200]), yValues: new Float32Array([1, 2, 3])});
    chart.axisX.fit(false, true);
    assert.deepEqual(chart.axisX.getInterval(), {start: 100, end: 1000});
  } finally {
    chart.dispose();
  }
});

test('visible-range fitting on logarithmic axis excludes non-positive samples and isolates cache from linear axes', () => {
  const data = new DataSetXY({schema: {x: {storage: Float64Array, pattern: 'progressive'}, y: {storage: Float64Array}}});
  const chart = new ChartXY({defaultAxisY: {type: 'logarithmic', base: 10}});
  try {
    const axisY = chart.getDefaultAxisY().setScrollMargins(false);
    const linearY = chart.addAxisY().setScrollMargins(false);
    const logSeries = chart.addLineSeries({dataSet: data, axisY}).setDataMapping({x: 'x', y: 'y'});
    const linSeries = chart.addLineSeries({dataSet: data, axisY: linearY}).setDataMapping({x: 'x', y: 'y'});
    data.appendSamples({x: [0, 1, 2, 3, 4], y: [-10, 0, 2.5, 50, 999]});

    chart.axisX.setInterval({start: 0, end: 3});
    const visible = AxisScrollStrategies.fitting({considerVisibleRangeOnly: true});
    axisY.setScrollStrategy(visible).fit(false, false);
    linearY.setScrollStrategy(visible).fit(false, false);
    assert.deepEqual(axisY.getInterval(), {start: 2.5, end: 50});
    assert.deepEqual(linearY.getInterval(), {start: -10, end: 50});
    assert.equal(logSeries.getYMin(), -10);
    assert.equal(linSeries.getYMin(), -10);

    // Same owner alternating positiveOnly false -> true -> false must isolate visible-fit cache.
    const owner = {};
    assert.deepEqual(getColumnBoundsWithinOtherAxis(owner, data, 'y', 'x', {start: 0, end: 3}, false), {start: -10, end: 50});
    assert.deepEqual(getColumnBoundsWithinOtherAxis(owner, data, 'y', 'x', {start: 0, end: 3}, true), {start: 2.5, end: 50});
    assert.deepEqual(getColumnBoundsWithinOtherAxis(owner, data, 'y', 'x', {start: 0, end: 3}, false), {start: -10, end: 50});
  } finally {
    chart.dispose();
    data.dispose();
  }
});

test('visible-range logarithmic fitting covers >1024-sample cached blocks, unordered filters and one-sided scroll margins', () => {
  const ordered = new DataSetXY({schema: {x: {storage: Float64Array, pattern: 'progressive'}, y: {storage: Float64Array}}}).setMaxSampleCount(4096);
  const unordered = new DataSetXY({schema: {x: {storage: Float64Array}, y: {storage: Float64Array}}});
  const chart = new ChartXY({defaultAxisX: {type: 'logarithmic', base: 10}, defaultAxisY: {type: 'logarithmic', base: 10}});
  try {
    const xs = Float64Array.from({length: 3000}, (_, i) => i);
    const ys = Float64Array.from({length: 3000}, (_, i) => (i === 1500 ? 0.5 : i % 3 === 0 ? 0 : i % 5 === 0 ? -4 : 10 + i));
    ordered.appendSamples({x: xs, y: ys});
    const owner = {};
    assert.deepEqual(getColumnBoundsWithinOtherAxis(owner, ordered, 'y', 'x', {start: 200, end: 2600}, true), {start: 0.5, end: 2609});
    assert.deepEqual(getColumnBoundsWithinOtherAxis(owner, ordered, 'y', 'x', {start: 200, end: 2600}, false), {start: -4, end: 2609});
    assert.deepEqual(getColumnBoundsWithinOtherAxis(owner, ordered, 'y', 'x', {start: 200, end: 2600}, true), {start: 0.5, end: 2609});

    // Unordered filter column with NaN and non-positive targets.
    unordered.appendSamples({x: [5, NaN, 1, 3, 2], y: [999, 0.1, -5, 0, 7.5]});
    assert.deepEqual(getColumnBoundsWithinOtherAxis(owner, unordered, 'y', 'x', {start: 1, end: 3}, true), {start: 7.5, end: 7.5});

    // One-sided non-zero scroll margin preserves exact zero-margin side.
    chart.axisX.setScrollMargins({start: 0, end: 12});
    chart.addLineSeries().appendSamples({xValues: new Float64Array([0, 1.5625, 10000]), yValues: new Float32Array([1, 2, 3])});
    chart.axisX.fit(false, true);
    const iv = chart.axisX.getInterval();
    assert.equal(iv.start, 1.5625);
    assert.ok(iv.end > 10000);
  } finally {
    chart.dispose();
    ordered.dispose();
    unordered.dispose();
  }
});
