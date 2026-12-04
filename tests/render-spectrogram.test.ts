import test from "node:test";
import assert from "node:assert/strict";
import {
  DataRendererSpectrogram,
  type DrawPacketSpectrogram,
} from "../src/render-spectrogram.js";
import {
  SpectrogramTileStore,
  buildSpectrogramYGeometry,
  buildYScreenLookup,
} from "../src/spectrogram-store.js";

class RecordingGL {
  VERTEX_SHADER = 1; FRAGMENT_SHADER = 2; COMPILE_STATUS = 3; LINK_STATUS = 4; MAX_TEXTURE_SIZE = 5;
  SCISSOR_TEST = 6; DEPTH_TEST = 7; CULL_FACE = 8; STENCIL_TEST = 9; BLEND = 10; SRC_ALPHA = 11;
  ONE_MINUS_SRC_ALPHA = 12; ONE = 13; COLOR_BUFFER_BIT = 14;
  TEXTURE0 = 15; TEXTURE1 = 16; TEXTURE2 = 17; TEXTURE3 = 18; TEXTURE4 = 19;
  TEXTURE_2D = 20; TEXTURE_MIN_FILTER = 21; TEXTURE_MAG_FILTER = 22; TEXTURE_WRAP_S = 23; TEXTURE_WRAP_T = 24;
  CLAMP_TO_EDGE = 25; NEAREST = 26; LINEAR = 27;
  R32UI = 28; R16UI = 46; RED_INTEGER = 29; UNSIGNED_INT = 30; UNSIGNED_SHORT = 47;
  RGBA8 = 31; RGBA = 32; UNSIGNED_BYTE = 33;
  R32F = 34; RED = 35; FLOAT = 36;
  RG32F = 37; RG = 38; RGBA32F = 39;
  TRIANGLES = 40; UNPACK_ALIGNMENT = 41; UNPACK_ROW_LENGTH = 42; UNPACK_SKIP_PIXELS = 43; UNPACK_SKIP_ROWS = 44;
  DRAW_FRAMEBUFFER_BINDING = 45;

  framebuffer: WebGLFramebuffer | null = null;
  uniforms = new Map<string, unknown>();
  pixelStore = new Map<number, number>();
  boundByUnit = new Map<number, unknown>();
  transfers: Array<{ mode: "allocate" | "update"; x?: number; y?: number; width: number; height: number; unit: number; format: number }> = [];
  createdTextures = 0;
  deletedTextures = 0;
  drawCount = 0;
  clearCount = 0;
  activeUnit = 15;
  private id = 0;

  createShader() { return { id: ++this.id }; }
  shaderSource() {}
  compileShader() {}
  getShaderParameter() { return true; }
  getShaderInfoLog() { return ""; }
  deleteShader() {}
  createProgram() { return { id: ++this.id }; }
  attachShader() {}
  linkProgram() {}
  getProgramParameter() { return true; }
  getProgramInfoLog() { return ""; }
  deleteProgram() {}
  createVertexArray() { return { id: ++this.id }; }
  bindVertexArray() {}
  deleteVertexArray() {}
  getParameter(key: number) { return key === this.DRAW_FRAMEBUFFER_BINDING ? this.framebuffer : 4096; }
  getUniformLocation(_p: unknown, name: string) { return name; }
  isContextLost() { return false; }
  enable() {}
  disable() {}
  colorMask() {}
  depthMask() {}
  clearColor() {}
  clear() { this.clearCount++; }
  viewport() {}
  scissor() {}
  blendFuncSeparate() {}
  useProgram() {}
  uniform1i(name: string, value: number) { this.uniforms.set(name, value); }
  uniform1f(name: string, value: number) { this.uniforms.set(name, value); }
  uniform2f(name: string, ...value: number[]) { this.uniforms.set(name, value); }
  uniform3f(name: string, ...value: number[]) { this.uniforms.set(name, value); }
  uniform4f(name: string, ...value: number[]) { this.uniforms.set(name, value); }
  pixelStorei(name: number, value: number) { this.pixelStore.set(name, value); }
  activeTexture(unit: number) { this.activeUnit = unit; }
  bindTexture(_target: number, tex: unknown) { this.boundByUnit.set(this.activeUnit, tex); }
  createTexture() { this.createdTextures++; return { id: ++this.id }; }
  deleteTexture() { this.deletedTextures++; }
  texParameteri() {}
  texImage2D(_t: number, _l: number, format: number, width: number, height: number) {
    this.transfers.push({ mode: "allocate", width, height, unit: this.activeUnit, format });
  }
  texSubImage2D(_t: number, _l: number, x: number, y: number, width: number, height: number, format: number) {
    this.transfers.push({ mode: "update", x, y, width, height, unit: this.activeUnit, format });
  }
  drawArrays() { this.drawCount++; }
}

const rect = { left: 0, top: 0, width: 200, height: 100 };

test("DataRendererSpectrogram performs incremental column uploads, prunes evicted tiles, preserves epoch precision and cleans GL state", () => {
  const gl = new RecordingGL();
  const canvas = Object.assign(new EventTarget(), { width: 200, height: 100 });
  const renderer = new DataRendererSpectrogram(
    gl as unknown as WebGL2RenderingContext,
    canvas as unknown as HTMLCanvasElement,
  );
  const geom = buildSpectrogramYGeometry({ kind: "uniform", start: 100, step: 100, count: 4 });
  const yLut = buildYScreenLookup(
    geom,
    { type: "linear", inverted: false, fractionToValue: (f) => 100 + f * 300 },
    100,
  );
  const store = new SpectrogramTileStore(4, {
    tileColumns: 4,
    retention: { maxColumns: 8 },
  });
  // Use epoch ms (~1.7e12) to verify relative origin subtraction avoids float32 cancellation.
  const epochBase = 1700000000000;
  store.appendColumns({
    xStarts: [epochBase, epochBase + 10],
    xEnds: [epochBase + 10, epochBase + 20],
    values: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]),
  });

  const makePacket = (): DrawPacketSpectrogram => {
    const tiles = store.getTiles();
    return {
      id: 1,
      rows: 4,
      yLut,
      yLutHeight: 100,
      yLutRevision: 1,
      tiles: tiles.map((tile) => ({
        tile,
        quadExtent: [0, 1, 0, 1],
        relXStart: 0,
        relXSpan: tile.maxX - tile.minX,
        relXPixelWidth: (tile.maxX - tile.minX) / 200,
      })),
      liveTileIds: store.getLiveTileIds(),
      intensityRange: { start: 0, end: 10 },
      palette: new Uint8Array([0, 0, 255, 255, 255, 0, 0, 255]),
      paletteRevision: 1,
    };
  };

  renderer.render([makePacket()], rect, 1);
  assert.equal(gl.drawCount, 1);
  assert.equal(gl.uniforms.get("u_relXStart"), 0);
  assert.equal(gl.uniforms.get("u_relXSpan"), 20);
  // All texture units 0..4 must be unbound in finally for SharedWebGLContext safety.
  for (const unit of [gl.TEXTURE0, gl.TEXTURE1, gl.TEXTURE2, gl.TEXTURE3, gl.TEXTURE4]) {
    assert.equal(gl.boundByUnit.get(unit), null);
  }
  assert.equal(gl.pixelStore.get(gl.UNPACK_ALIGNMENT), 4);

  // Append 1 more column into the same tile -> must do incremental texSubImage2D of height 1!
  gl.transfers.length = 0;
  store.appendColumns({
    xStarts: [epochBase + 20],
    xEnds: [epochBase + 30],
    values: new Float32Array([9, 10, 11, 12]),
  });
  renderer.render([makePacket()], rect, 1);
  const valueUpdates = gl.transfers.filter((t) => t.unit === gl.TEXTURE0 && t.mode === "update");
  assert.equal(valueUpdates.length, 1);
  assert.equal(valueUpdates[0]!.y, 2);
  assert.equal(valueUpdates[0]!.height, 1);
  assert.equal(valueUpdates[0]!.width, 4);

  // Trigger tile eviction (> 8 columns across 3 tiles of capacity 4) -> old tile textures deleted automatically.
  const deletedBefore = gl.deletedTextures;
  store.appendColumns({
    xStarts: [
      epochBase + 30, epochBase + 40, epochBase + 50,
      epochBase + 60, epochBase + 70, epochBase + 80,
    ],
    xEnds: [
      epochBase + 40, epochBase + 50, epochBase + 60,
      epochBase + 70, epochBase + 80, epochBase + 90,
    ],
    values: new Float32Array(24).fill(5),
  });
  renderer.render([makePacket()], rect, 1);
  assert.ok(gl.deletedTextures >= deletedBefore + 2);

  // Explicit GPU release drops cached tile textures and re-uploads cleanly on next render.
  renderer.releaseAllTextures();
  assert.equal(renderer.stats.cachedTextures, 0);
  renderer.render([makePacket()], rect, 1);
  assert.ok(renderer.stats.cachedTextures > 0);

  // Context loss & restore recovery.
  canvas.dispatchEvent(new Event("webglcontextlost"));
  const drawsBeforeLoss = gl.drawCount;
  renderer.render([makePacket()], rect, 1);
  assert.equal(gl.drawCount, drawsBeforeLoss);
  canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(renderer.stats.contextRestores, 1);
  renderer.render([makePacket()], rect, 1);
  assert.equal(gl.drawCount, drawsBeforeLoss + store.getTiles().length);

  renderer.dispose();
});

test("DataRendererSpectrogram supports R16UI float16/uint16, time LOD selection, GPU LRU eviction, and onContextRestored", () => {
  const gl = new RecordingGL();
  const canvas = new EventTarget() as unknown as HTMLCanvasElement;
  Object.assign(canvas, { width: 100, height: 100 });
  let restoredHooks = 0;
  const renderer = new DataRendererSpectrogram(
    gl as unknown as WebGL2RenderingContext,
    canvas,
    { onContextRestored: () => { restoredHooks += 1; } },
  );

  const geom = buildSpectrogramYGeometry({ kind: "uniform", start: 0, step: 10, count: 4 });
  const yLut = buildYScreenLookup(geom, { type: "linear", inverted: false, fractionToValue: (f) => f * 30 }, 16);
  const store = new SpectrogramTileStore(4, { tileColumns: 32, storageFormat: "float16" });
  const xStarts: number[] = [];
  const xEnds: number[] = [];
  const values = new Float32Array(96 * 4).fill(42);
  for (let c = 0; c < 96; c++) {
    xStarts.push(c * 10);
    xEnds.push((c + 1) * 10);
  }
  store.appendColumns({ xStarts, xEnds, values }); // 3 tiles of 32 cols each
  const tiles = store.getTiles();
  assert.equal(tiles.length, 3);

  const makePacketForTiles = (
    selectedTiles: readonly typeof tiles[number][],
    relXPixelWidth: number,
    gpuMaxBytes: number,
  ): DrawPacketSpectrogram => ({
    id: 77,
    rows: 4,
    yLut,
    yLutHeight: 16,
    yLutRevision: 1,
    tiles: selectedTiles.map((tile) => ({
      tile,
      quadExtent: [0, 1, 0, 1] as const,
      relXStart: 0,
      relXSpan: tile.maxX - tile.minX,
      relXPixelWidth,
    })),
    liveTileIds: store.getLiveTileIds(),
    gpuMaxBytes,
    intensityRange: { start: 0, end: 100 },
    palette: new Uint8Array([0, 0, 255, 255, 255, 0, 0, 255]),
    paletteRevision: 1,
  });

  // 1) Zoomed-in draw of tile 0 uses R16UI base texture and restores UNPACK_ALIGNMENT=4.
  renderer.render([makePacketForTiles([tiles[0]!], 1, 1024 * 1024)], { left: 0, top: 0, width: 100, height: 100 }, 1);
  assert.equal(gl.uniforms.get("u_storageFormat"), 1);
  assert.equal(gl.pixelStore.get(gl.UNPACK_ALIGNMENT), 4);
  assert.ok(gl.transfers.some((t) => t.format === gl.R16UI));
  assert.equal(renderer.stats.lodDraws, 0);

  // 2) Zoomed-out draw (colsPerPixel = 32 * 200 / 320 = 20 > 16) selects lod16 automatically.
  renderer.render([makePacketForTiles([tiles[1]!], 200, 1024 * 1024)], { left: 0, top: 0, width: 100, height: 100 }, 1);
  assert.equal(renderer.stats.lodDraws, 1);

  // 3) Tight GPU LRU budget forces eviction of offscreen tiles while keeping CPU tiles intact.
  const tightBudget = 700;
  renderer.render([makePacketForTiles([tiles[2]!], 1, tightBudget)], { left: 0, top: 0, width: 100, height: 100 }, 1);
  assert.ok(renderer.stats.lruEvictions >= 1);
  assert.equal(renderer.getSeriesGpuStats(77).gpuTiles, 1);

  // 4) Scrolling back to tile 0 seamlessly re-uploads from CPU store.
  renderer.render([makePacketForTiles([tiles[0]!], 1, tightBudget)], { left: 0, top: 0, width: 100, height: 100 }, 1);
  assert.equal(renderer.getSeriesGpuStats(77).gpuTiles, 1);

  // 5) Oversized rows (> MAX_TEXTURE_SIZE) skip safely without throwing or blocking sibling packets.
  const oversizedPacket: DrawPacketSpectrogram = {
    ...makePacketForTiles([tiles[0]!], 1, 1024 * 1024),
    id: 999,
    rows: 8192, // > mock MAX_TEXTURE_SIZE (4096)
  };
  const drawsBeforeOversized = gl.drawCount;
  assert.doesNotThrow(() =>
    renderer.render(
      [oversizedPacket, makePacketForTiles([tiles[0]!], 1, 1024 * 1024)],
      { left: 0, top: 0, width: 100, height: 100 },
      1,
    ),
  );
  assert.equal(renderer.stats.skippedOversized, 1);
  assert.equal(gl.drawCount, drawsBeforeOversized + 1);

  // 6) Context restore invokes onContextRestored callback.
  canvas.dispatchEvent(new Event("webglcontextlost"));
  canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(restoredHooks, 1);

  // 7) LOD 4 selection (colsPerPixel = 32 * 50 / 320 = 5, in (4, 16]), empty-tile eviction,
  // uint16 valueRange upload, degenerate quad skip, releaseSeries, and stale series cleanup.
  renderer.render([makePacketForTiles([tiles[0]!], 50, 1024 * 1024)], { left: 0, top: 0, width: 100, height: 100 }, 1);
  assert.equal(renderer.stats.lodDraws, 1);

  const uint16Store = new SpectrogramTileStore(4, {
    tileColumns: 8,
    storageFormat: "uint16-normalized",
    valueRange: { min: -120, max: 0 },
  });
  uint16Store.appendColumns({
    xStarts: [0, 10],
    xEnds: [10, 20],
    values: new Float32Array([-100, -80, -60, -40, -90, -70, -50, -30]),
  });
  const uint16Tile = uint16Store.getTiles()[0]!;
  const uint16Packet: DrawPacketSpectrogram = {
    id: 88,
    rows: 4,
    yLut: new Float32Array([0, 0, 0, 1, 3, 3, 3, 1]),
    yLutHeight: 2,
    yLutRevision: 1,
    tiles: [
      { tile: uint16Tile, quadExtent: [0, 0, 0, 1], relXStart: 0, relXSpan: 20, relXPixelWidth: 1 }, // degenerate skip
      { tile: uint16Tile, quadExtent: [0, 1, 0, 1], relXStart: 0, relXSpan: 20, relXPixelWidth: 1 },
    ],
    liveTileIds: uint16Store.getLiveTileIds(),
    gpuMaxBytes: 1024 * 1024,
    intensityRange: { start: -120, end: 0 },
    palette: new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]),
    paletteRevision: 1,
    paletteStops: new Float32Array([-120, 0]),
  };
  renderer.render([uint16Packet], { left: 0, top: 0, width: 100, height: 100 }, 1);
  assert.equal(renderer.getSeriesGpuStats(88).gpuTiles, 1);
  // Series 77 disappeared from packets and was cleaned up.
  assert.equal(renderer.getSeriesGpuStats(77).gpuTiles, 0);

  // Append a column to uint16 tile + update yLutRevision + drop paletteStops to exercise
  // incremental R16UI texSubImage2D, yLut texSubImage2D, and stops texture cleanup.
  uint16Store.appendColumns({
    xStarts: [20],
    xEnds: [30],
    values: new Float32Array([-80, -60, -40, -20]),
  });
  renderer.render(
    [
      {
        ...uint16Packet,
        yLutRevision: 2,
        paletteStops: undefined,
        tiles: [{ tile: uint16Tile, quadExtent: [0, 1, 0, 1], relXStart: 0, relXSpan: 30, relXPixelWidth: 1 }],
      },
    ],
    { left: 0, top: 0, width: 100, height: 100 },
    1,
  );
  assert.equal(renderer.getSeriesGpuStats(88).gpuTiles, 1);

  // Empty tiles packet triggers LRU eviction path without drawing.
  renderer.render([{ ...uint16Packet, tiles: [] }], { left: 0, top: 0, width: 100, height: 100 }, 1);
  assert.equal(renderer.stats.drawCalls, 0);

  // releaseSeries and releaseAllTextures clean entries safely.
  renderer.releaseSeries(88);
  renderer.releaseSeries(99999);
  assert.equal(renderer.getSeriesGpuStats(88).gpuTiles, 0);
  renderer.render([uint16Packet], { left: 0, top: 0, width: 100, height: 100 }, 1);
  renderer.releaseAllTextures();
  assert.equal(renderer.stats.cachedTextures, 0);

  // Invalid viewport/DPR throws RangeError, and rendering after dispose throws Error.
  assert.throws(() => renderer.render([], { left: 0, top: 0, width: 0, height: 100 }, 1), RangeError);
  assert.throws(() => renderer.render([], { left: 0, top: 0, width: 100, height: 100 }, 0), RangeError);

  renderer.dispose();
  assert.throws(() => renderer.render([], { left: 0, top: 0, width: 100, height: 100 }, 1), /disposed/);
});
