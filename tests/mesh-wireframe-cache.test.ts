import test from 'node:test';
import assert from 'node:assert/strict';
import { Chart3D } from '../src/chart.js';
import { SolidLine, SolidFill, ColorRGBA } from '../src/core/styles.js';

function fixture() {
  const chart = new Chart3D({ width: 800, height: 600 });
  const mesh = chart.addSurfaceMeshSeries();
  mesh.setWireframeStyle(new SolidLine({ fillStyle: new SolidFill({ color: ColorRGBA(0, 0, 0) }), thickness: .5 }));
  return { chart, mesh };
}
function reference(positions: number[], indices: number[]) {
  const seen = new Set(), result = [];
  for (let i = 0; i < indices.length; i += 3) {
    const triangle = indices.slice(i, i + 3);
    if (!triangle.every(index => positions.slice(index * 3, index * 3 + 3).every(Number.isFinite))) continue;
    for (let j = 0; j < 3; j++) {
      const a = triangle[j], b = triangle[(j + 1) % 3], key = [a, b].sort((a, b) => a - b).join(':');
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(...positions.slice(a * 3, a * 3 + 3), ...positions.slice(b * 3, b * 3 + 3), NaN, NaN, NaN);
    }
  }
  return Float32Array.from(result);
}
test('wireframe matches original ordered edges across topology, height, and finite-mask changes', () => {
  const { chart, mesh } = fixture();
  try {
    for (const positions of [[0, 0, 0, 1, 2, 0, 0, 3, 1, 1, 4, 1], [0, 1, 0, 1, 5, 0, 0, 4, 1, 1, 6, 1], [NaN, 0, 0, 1, 2, 0, 0, 3, 1, 1, 4, 1]]) {
      for (const indices of [[0, 2, 1, 1, 2, 3], [0, 1, 3], [3, 2, 1, 1, 2, 0]]) {
        mesh.setGeometry({ positions, indices });
        const packets = mesh.getDrawPackets(value => value, 'same');
        assert.deepEqual(packets[1].positions, reference(positions, indices));
        assert.deepEqual(Array.from(mesh.getGeometry().positions), positions);
      }
    }
  } finally { chart.dispose(); }
});
test('height-only snapshots reuse edge topology without rebuilding a Set', () => {
  const { chart, mesh } = fixture();
  const positions = [0, 0, 0, 1, 2, 0, 0, 3, 1, 1, 4, 1], indices = [0, 2, 1, 1, 2, 3];
  const OriginalSet = globalThis.Set;
  try {
    mesh.setGeometry({ positions, indices });
    mesh.getDrawPackets(value => value, 'initial');
    mesh.setGeometry({ positions: positions.map((value, index) => index % 3 === 1 ? value + 1 : value), indices });
    let sets = 0;
    globalThis.Set = class extends OriginalSet { constructor(...args: any[]) { super(...args as []); sets++; } };
    mesh.getDrawPackets(value => value, 'changed-axis');
    globalThis.Set = OriginalSet;
    assert.equal(sets, 0);
  } finally { globalThis.Set = OriginalSet; chart.dispose(); }
});

test('unchanged indices rebuild wire edges when vertices become missing and recover', () => {
  const { chart, mesh } = fixture();
  const positions = [0, 0, 0, 1, 2, 0, 0, 3, 1, 1, 4, 1], indices = [0, 2, 1, 1, 2, 3];
  try {
    mesh.setGeometry({ positions, indices });
    for (const next of [positions, positions.map((value, i) => i === 1 ? NaN : value), positions]) {
      mesh.invalidateVertexPositions(next);
      assert.deepEqual(mesh.getDrawPackets(value => value, 'fixed')[1].positions, reference(next, indices));
    }
  } finally { chart.dispose(); }
});

test('same-topology snapshots retain render buffers and validate indices before mutation', () => {
  const { chart, mesh } = fixture();
  try {
    const positions = [0, 0, 0, 1, 2, 0, 0, 3, 1, 1, 4, 1], indices = [0, 2, 1, 1, 2, 3];
    mesh.setGeometry({ positions, indices });
    const first = mesh.getDrawPackets(value => value, 'fixed')[0];
    const next = positions.map((value, index) => index % 3 === 1 ? value + 2 : value);
    mesh.setGeometry({ positions: next, indices: Uint32Array.from(indices) });
    const second = mesh.getDrawPackets(value => value, 'fixed')[0];
    assert.equal(second.positions, first.positions);
    assert.equal(second.indices, first.indices);
    assert.deepEqual(Array.from(second.positions), next);
    next[0] = 99;
    assert.equal(mesh.getGeometry().positions[0], 0);
    const revision = mesh.revision;
    for (const invalid of [-1, .5, NaN, Infinity, 2 ** 32]) {
      assert.throws(() => mesh.setGeometry({ positions, indices: [0, 1, invalid] }), /index/);
      assert.equal(mesh.revision, revision);
      assert.equal(mesh.getGeometry().positions[1], 2);
    }
    mesh.setGeometry({ positions, indices: [0, 1, 3] });
    assert.notEqual(mesh.getDrawPackets(value => value, 'fixed')[0].indices, first.indices);
  } finally { chart.dispose(); }
});

test('complete structured grids build exact ordered wire edges without a hash Set', () => {
  for (const columns of [2, 3, 8]) for (const rows of [2, 5]) {
    const { chart, mesh } = fixture();
    const positions: number[] = [], indices: number[] = [];
    for (let row = 0; row < rows; row++) for (let col = 0; col < columns; col++) {
      positions.push(col * col / 10, row + col, row * row / 5);
      if (row + 1 < rows && col + 1 < columns) { const i = row * columns + col; indices.push(i, i + columns, i + 1, i + 1, i + columns, i + columns + 1); }
    }
    const OriginalSet = globalThis.Set;
    try {
      mesh.setGeometry({ positions, indices });
      let sets = 0;
      globalThis.Set = class extends OriginalSet { constructor(...args: any[]) { super(...args as []); sets++; } };
      const wire = mesh.getDrawPackets(value => value, 'fixed')[1];
      globalThis.Set = OriginalSet;
      assert.deepEqual(wire.positions, reference(positions, indices));
      assert.equal(sets, 0);
    } finally { globalThis.Set = OriginalSet; chart.dispose(); }
  }
});

