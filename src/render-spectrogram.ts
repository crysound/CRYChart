import type { Rect } from "./contracts.js";
import {
  containedRasterClip,
  requireRasterTarget,
  type GpuClipPolicy,
  type RasterTarget,
} from "./raster-clip.js";
import type { HeatmapRange } from "./render-heatmap.js";
import {
  ensureTileLod,
  type SpectrogramStorageFormat,
  type SpectrogramTile,
  type SpectrogramTileLod,
} from "./spectrogram-store.js";

export const DEFAULT_SPECTROGRAM_GPU_BUDGET_BYTES = 32 * 1024 * 1024;

export interface SpectrogramVisibleTileDraw {
  tile: SpectrogramTile;
  /** Quad fractions inside the plot rect: [x0, x1, y0, y1]. */
  quadExtent: readonly [number, number, number, number];
  /** Pre-subtracted in Float64 on CPU: worldX(quadU=0) - tile.minX. */
  relXStart: number;
  /** Pre-subtracted in Float64 on CPU: worldX(quadU=1) - worldX(quadU=0). */
  relXSpan: number;
  /** Width of one physical pixel in relative X units. */
  relXPixelWidth: number;
}

export interface DrawPacketSpectrogram {
  id: number;
  rows: number;
  yLut: Float32Array;
  yLutHeight: number;
  yLutRevision: number;
  tiles: readonly SpectrogramVisibleTileDraw[];
  liveTileIds: ReadonlySet<number>;
  gpuMaxBytes?: number;
  clipRect?: Rect;
  intensityRange: HeatmapRange;
  palette: Uint8Array;
  paletteRevision?: number;
  paletteStops?: Float32Array;
  paletteFilter?: "nearest" | "linear";
  intensityInterpolation?: "disabled" | "bilinear";
  downsampling?: "max" | "nearest";
  valueTransform?: "none" | "20log10";
}

export interface SpectrogramRenderOptions {
  clear?: boolean;
  rasterTarget?: RasterTarget;
}

const vertexSource = `#version 300 es
precision highp float;
precision highp int;
uniform vec4 u_quadExtent;
out vec2 v_uv;
const vec2 corners[6] = vec2[6](
  vec2(0., 0.), vec2(1., 0.), vec2(0., 1.),
  vec2(0., 1.), vec2(1., 0.), vec2(1., 1.)
);
void main() {
  v_uv = corners[gl_VertexID];
  vec2 position = vec2(
    mix(u_quadExtent.x, u_quadExtent.y, v_uv.x),
    mix(u_quadExtent.z, u_quadExtent.w, v_uv.y)
  );
  gl_Position = vec4(position * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragmentSource = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;

uniform usampler2D u_values;
uniform sampler2D u_palette;
uniform sampler2D u_stops;
uniform sampler2D u_yLut;
uniform sampler2D u_xIntervals;

uniform int u_rows;
uniform int u_tileCount;
uniform int u_yLutHeight;
uniform float u_relXStart;
uniform float u_relXSpan;
uniform float u_relXPixelWidth;
uniform int u_storageFormat;
uniform vec2 u_quantRange;

uniform vec3 u_range;
uniform float u_paletteSize;
uniform bool u_exactPalette;
uniform bool u_paletteLinear;
uniform int u_stopCount;
uniform bool u_bilinear;
uniform bool u_downsamplingMax;
uniform int u_valueTransform;

in vec2 v_uv;
out vec4 color;

const int MAX_X_SAMPLES = 4;
const int MAX_Y_SAMPLES = 8;

bool readIntensity(int row, int col, out float value) {
  int r = clamp(row, 0, u_rows - 1);
  int c = clamp(col, 0, u_tileCount - 1);
  uint bits = texelFetch(u_values, ivec2(r, c), 0).r;
  if (u_storageFormat == 0) {
    // float32 (R32UI): inspect IEEE-754 exponent bits before float math so NaN/Inf remain missing.
    if ((bits & 0x7f800000u) == 0x7f800000u) return false;
    value = uintBitsToFloat(bits);
    return true;
  } else if (u_storageFormat == 1) {
    // float16 (R16UI): IEEE-754 binary16 unpack; exponent 31 is NaN/Inf.
    uint h = bits & 0xffffu;
    if ((h & 0x7c00u) == 0x7c00u) return false;
    uint sign = (h >> 15u) & 1u;
    uint exp = (h >> 10u) & 0x1fu;
    uint mant = h & 0x3ffu;
    float mag;
    if (exp == 0u) {
      mag = float(mant) * 5.960464477539063e-8;
    } else {
      mag = (1.0 + float(mant) * 9.765625e-4) * exp2(float(int(exp) - 15));
    }
    value = sign == 1u ? -mag : mag;
    return true;
  } else {
    // uint16-normalized (R16UI): 0xFFFF is NaN sentinel, [0..65534] maps linearly to u_quantRange.
    uint q = bits & 0xffffu;
    if (q == 0xffffu) return false;
    value = u_quantRange.x + (float(q) / 65534.0) * u_quantRange.y;
    return true;
  }
}

vec2 readInterval(int col) {
  return texelFetch(u_xIntervals, ivec2(clamp(col, 0, u_tileCount - 1), 0), 0).rg;
}

int findFirstColWithEndAtLeast(float target) {
  int low = 0;
  int high = u_tileCount;
  for (int i = 0; i < 13; i++) {
    if (low >= high) break;
    int mid = (low + high) / 2;
    if (readInterval(mid).y < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

int findLastColWithStartAtMost(float target) {
  int low = -1;
  int high = u_tileCount - 1;
  for (int i = 0; i < 13; i++) {
    if (low >= high) break;
    int mid = (low + high + 1) / 2;
    if (readInterval(mid).x <= target) low = mid;
    else high = mid - 1;
  }
  return low;
}

void main() {
  if (u_tileCount <= 0 || u_rows <= 0 || u_yLutHeight <= 0) discard;

  int py = clamp(int(floor(v_uv.y * float(u_yLutHeight))), 0, u_yLutHeight - 1);
  vec4 yInfo = texelFetch(u_yLut, ivec2(py, 0), 0);
  if (yInfo.w < 0.5) discard;
  int rowStart = clamp(int(yInfo.x + 0.5), 0, u_rows - 1);
  int rowEnd = clamp(int(yInfo.y + 0.5), rowStart, u_rows - 1);
  float exactRow = yInfo.z;

  float relX = u_relXStart + v_uv.x * u_relXSpan;
  float halfPx = 0.5 * max(0.0, u_relXPixelWidth);
  float relXLow = relX - halfPx;
  float relXHigh = relX + halfPx;

  int colStart = findFirstColWithEndAtLeast(relXLow);
  int colEnd = findLastColWithStartAtMost(relXHigh);
  if (colStart >= u_tileCount || colEnd < 0 || colEnd < colStart) discard;

  // When a single column covers the pixel, enforce exact interval bounds so gaps stay transparent.
  if (colStart == colEnd) {
    vec2 iv = readInterval(colStart);
    if (relX < iv.x || relX > iv.y) discard;
  }

  float value = 0.0;
  bool multiCell = (rowEnd > rowStart) || (colEnd > colStart);

  if (multiCell && u_downsamplingMax) {
    int colSpan = colEnd - colStart + 1;
    int rowSpan = rowEnd - rowStart + 1;
    int xSteps = min(colSpan, MAX_X_SAMPLES);
    int ySteps = min(rowSpan, MAX_Y_SAMPLES);
    bool found = false;
    float best = -3.4028234e38;
    for (int xi = 0; xi < MAX_X_SAMPLES; xi++) {
      if (xi >= xSteps) break;
      int col = xSteps == 1
        ? colStart
        : colStart + (xi * (colSpan - 1)) / (xSteps - 1);
      for (int yi = 0; yi < MAX_Y_SAMPLES; yi++) {
        if (yi >= ySteps) break;
        int row = ySteps == 1
          ? rowStart
          : rowStart + (yi * (rowSpan - 1)) / (ySteps - 1);
        float sampleVal = 0.0;
        if (readIntensity(row, col, sampleVal)) {
          if (!found || sampleVal > best) {
            best = sampleVal;
            found = true;
          }
        }
      }
    }
    if (!found) discard;
    value = best;
  } else if (u_bilinear) {
    // Pick the column containing relX for horizontal interpolation without bleeding across gaps.
    int centerCol = clamp(findLastColWithStartAtMost(relX), colStart, colEnd);
    vec2 iv = readInterval(centerCol);
    if (relX < iv.x || relX > iv.y) discard;
    float width = max(1e-12, iv.y - iv.x);
    float centerX = 0.5 * (iv.x + iv.y);
    int c0 = centerCol;
    int c1 = centerCol;
    float tx = 0.0;
    float gapTol = 1e-4 * max(1.0, width);
    if (relX < centerX && centerCol > 0) {
      vec2 prevIv = readInterval(centerCol - 1);
      if (abs(iv.x - prevIv.y) <= gapTol) {
        float prevCenter = 0.5 * (prevIv.x + prevIv.y);
        float span = centerX - prevCenter;
        if (span > 1e-12) {
          c0 = centerCol - 1;
          c1 = centerCol;
          tx = clamp((relX - prevCenter) / span, 0.0, 1.0);
        }
      }
    } else if (relX > centerX && centerCol + 1 < u_tileCount) {
      vec2 nextIv = readInterval(centerCol + 1);
      if (abs(nextIv.x - iv.y) <= gapTol) {
        float nextCenter = 0.5 * (nextIv.x + nextIv.y);
        float span = nextCenter - centerX;
        if (span > 1e-12) {
          c0 = centerCol;
          c1 = centerCol + 1;
          tx = clamp((relX - centerX) / span, 0.0, 1.0);
        }
      }
    }

    int r0 = clamp(int(floor(exactRow)), 0, u_rows - 1);
    int r1 = min(u_rows - 1, r0 + 1);
    float ty = clamp(exactRow - float(r0), 0.0, 1.0);

    float total = 0.0;
    for (int dy = 0; dy < 2; dy++) {
      float wy = dy == 0 ? (1.0 - ty) : ty;
      if (wy <= 0.0) continue;
      int r = dy == 0 ? r0 : r1;
      for (int dx = 0; dx < 2; dx++) {
        float wx = dx == 0 ? (1.0 - tx) : tx;
        float w = wx * wy;
        if (w <= 0.0) continue;
        float sVal = 0.0;
        if (!readIntensity(r, dx == 0 ? c0 : c1, sVal)) discard;
        total += sVal * w;
      }
    }
    value = total;
  } else {
    int col = clamp(findLastColWithStartAtMost(relX), colStart, colEnd);
    vec2 iv = readInterval(col);
    if (relX < iv.x || relX > iv.y) discard;
    if (!readIntensity(rowStart, col, value)) discard;
  }

  if (u_valueTransform == 1) {
    if (!(value > 0.0)) discard;
    value = 20.0 * log(value) / 2.302585092994046;
  }

  if (u_exactPalette) {
    int low = 0;
    int high = u_stopCount;
    for (int i = 0; i < 16; i++) {
      if (low >= high) break;
      int mid = (low + high) / 2;
      if (value < texelFetch(u_stops, ivec2(mid, 0), 0).r) high = mid;
      else low = mid + 1;
    }
    int first = max(0, low - 1);
    int last = min(u_stopCount - 1, low);
    color = texelFetch(u_palette, ivec2(first, 0), 0);
    if (u_paletteLinear && first != last) {
      float a = texelFetch(u_stops, ivec2(first, 0), 0).r / u_range.z;
      float b = texelFetch(u_stops, ivec2(last, 0), 0).r / u_range.z;
      float t = b == a ? 1.0 : clamp((value / u_range.z - a) / (b - a), 0.0, 1.0);
      color = mix(color, texelFetch(u_palette, ivec2(last, 0), 0), t);
    }
  } else {
    float t = u_range.y == 0.0 ? 0.5 : clamp((value / u_range.z - u_range.x) / u_range.y, 0.0, 1.0);
    float coordinate = (0.5 + t * (u_paletteSize - 1.0)) / u_paletteSize;
    color = texture(u_palette, vec2(coordinate, 0.5));
  }

  if (color.a == 0.0) discard;
}`;

interface TileLevelTextures {
  valuesTex: WebGLTexture;
  intervalsTex: WebGLTexture;
  rows: number;
  capacity: number;
  storageFormat: SpectrogramStorageFormat;
  originX: number;
  revision: number;
  bytes: number;
}

interface TileTextureEntry {
  base?: TileLevelTextures;
  lod4?: TileLevelTextures;
  lod16?: TileLevelTextures;
  lastUsedFrame: number;
}

interface SeriesGpuEntry {
  palette: WebGLTexture;
  yLut: WebGLTexture;
  paletteValues?: Uint8Array;
  paletteRevision?: number;
  paletteSize: number;
  paletteFilter?: "nearest" | "linear";
  stops?: WebGLTexture;
  stopsValues?: Float32Array;
  yLutHeight: number;
  yLutRevision: number;
  tiles: Map<number, TileTextureEntry>;
}

function formatCode(format: SpectrogramStorageFormat): number {
  if (format === "float16") return 1;
  if (format === "uint16-normalized") return 2;
  return 0;
}

function tileEntryBytes(entry: TileTextureEntry): number {
  return (
    (entry.base?.bytes ?? 0) +
    (entry.lod4?.bytes ?? 0) +
    (entry.lod16?.bytes ?? 0)
  );
}

function tileEntryTextureCount(entry: TileTextureEntry): number {
  return (
    (entry.base ? 2 : 0) +
    (entry.lod4 ? 2 : 0) +
    (entry.lod16 ? 2 : 0)
  );
}

export class DataRendererSpectrogram {
  readonly stats = {
    frames: 0,
    uploads: 0,
    textureUploads: 0,
    paletteUploads: 0,
    uploadedBytes: 0,
    drawCalls: 0,
    visibleTiles: 0,
    lodDraws: 0,
    lruEvictions: 0,
    skippedOversized: 0,
    renderTimeMs: 0,
    cachedTextures: 0,
    cacheBytes: 0,
    contextRestores: 0,
  };
  private readonly entries = new Map<number, SeriesGpuEntry>();
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private program?: WebGLProgram;
  private vao?: WebGLVertexArrayObject;
  private maxTextureSize = 0;
  private frameCounter = 0;
  private lost = false;
  private disposed = false;

  constructor(
    readonly gl: WebGL2RenderingContext,
    readonly canvas: HTMLCanvasElement,
    readonly options: {
      clipPolicy?: GpuClipPolicy;
      contextEvents?: EventTarget;
      onContextRestored?: () => void;
    } = {},
  ) {
    this.lost = !this.initialize();
    const events = this.options.contextEvents ?? this.canvas;
    events.addEventListener("webglcontextlost", this.contextLost);
    events.addEventListener("webglcontextrestored", this.contextRestored);
  }

  getSeriesGpuStats(id: number): { gpuBytes: number; gpuTiles: number } {
    const entry = this.entries.get(id);
    if (!entry) return { gpuBytes: 0, gpuTiles: 0 };
    let gpuBytes =
      entry.paletteSize * 4 +
      entry.yLutHeight * 16 +
      (entry.stopsValues?.byteLength ?? 0);
    for (const tile of entry.tiles.values()) {
      gpuBytes += tileEntryBytes(tile);
    }
    return { gpuBytes, gpuTiles: entry.tiles.size };
  }

  releaseSeries(id: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.deleteSeriesEntry(entry);
    this.entries.delete(id);
    this.recomputeCacheStats();
  }

  releaseAllTextures(): void {
    for (const entry of this.entries.values()) {
      this.deleteSeriesEntry(entry);
    }
    this.entries.clear();
    this.recomputeCacheStats();
  }

  private contextLost = (event: Event): void => {
    event.preventDefault();
    this.lost = true;
  };

  private contextRestored = (): void => {
    if (this.disposed || this.gl.isContextLost()) return;
    this.entries.clear();
    this.program = undefined;
    this.vao = undefined;
    this.stats.cachedTextures = 0;
    this.stats.cacheBytes = 0;
    if (this.initialize()) {
      this.lost = false;
      this.stats.contextRestores += 1;
      this.options.onContextRestored?.();
      this.canvas.dispatchEvent(new Event("crychartcontextrestored"));
    } else {
      this.lost = true;
    }
  };

  private initialize(): boolean {
    const gl = this.gl;
    if (gl.isContextLost()) return false;
    const shaders: WebGLShader[] = [];
    let program: WebGLProgram | null = null;
    let vao: WebGLVertexArrayObject | null = null;
    try {
      const compile = (type: number, source: string) => {
        const shader = gl.createShader(type);
        if (!shader) throw new Error("Unable to allocate spectrogram shader");
        shaders.push(shader);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          throw new Error(
            gl.getShaderInfoLog(shader) ?? "Spectrogram shader compilation failed",
          );
        }
        return shader;
      };
      const vertex = compile(gl.VERTEX_SHADER, vertexSource);
      const fragment = compile(gl.FRAGMENT_SHADER, fragmentSource);
      program = gl.createProgram();
      if (!program) throw new Error("Unable to allocate spectrogram program");
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(
          gl.getProgramInfoLog(program) ?? "Spectrogram program link failed",
        );
      }
      vao = gl.createVertexArray();
      if (!vao) throw new Error("Unable to allocate spectrogram VAO");
      this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      const names = [
        "quadExtent",
        "values",
        "palette",
        "stops",
        "yLut",
        "xIntervals",
        "rows",
        "tileCount",
        "yLutHeight",
        "relXStart",
        "relXSpan",
        "relXPixelWidth",
        "storageFormat",
        "quantRange",
        "range",
        "paletteSize",
        "exactPalette",
        "paletteLinear",
        "stopCount",
        "bilinear",
        "downsamplingMax",
        "valueTransform",
      ];
      this.uniforms = Object.fromEntries(
        names.map((name) => [name, gl.getUniformLocation(program!, `u_${name}`)]),
      );
      this.program = program;
      this.vao = vao;
      return true;
    } catch (error) {
      if (program) gl.deleteProgram(program);
      if (vao) gl.deleteVertexArray(vao);
      if (gl.isContextLost()) return false;
      throw error;
    } finally {
      shaders.forEach((s) => gl.deleteShader(s));
    }
  }

  private setNearestClamp(): void {
    const gl = this.gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private setFilterClamp(filter: number): void {
    const gl = this.gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  render(
    packets: readonly DrawPacketSpectrogram[],
    rect: Rect,
    dpr: number,
    options: SpectrogramRenderOptions = {},
  ): void {
    if (this.disposed) throw new Error("DataRendererSpectrogram is disposed");
    const started = performance.now();
    const currentFrame = ++this.frameCounter;
    this.stats.frames += 1;
    this.stats.drawCalls = 0;
    this.stats.visibleTiles = 0;
    this.stats.lodDraws = 0;
    this.stats.skippedOversized = 0;
    if (this.lost || this.gl.isContextLost() || !this.program || !this.vao) {
      this.stats.renderTimeMs = performance.now() - started;
      return;
    }
    if (
      ![rect.left, rect.top, rect.width, rect.height, dpr].every(Number.isFinite) ||
      rect.width <= 0 ||
      rect.height <= 0 ||
      dpr <= 0
    ) {
      throw new RangeError("Spectrogram viewport and DPR must be positive and finite");
    }

    const target =
      this.options.clipPolicy === "contained"
        ? requireRasterTarget(options.rasterTarget)
        : undefined;
    const clips = target
      ? packets.map((packet) => containedRasterClip(rect, packet.clipRect, target))
      : undefined;

    const gl = this.gl;
    if (target && gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) !== target.framebuffer) {
      throw new Error("Raster target does not match the destination framebuffer");
    }
    const targetHeight = gl.drawingBufferHeight > 0 ? gl.drawingBufferHeight : this.canvas.height;
    const vx = target?.viewport.x ?? Math.round(rect.left * dpr);
    const vy =
      target?.viewport.y ??
      Math.round(targetHeight - (rect.top + rect.height) * dpr);
    const vw = target?.viewport.width ?? Math.max(1, Math.round(rect.width * dpr));
    const vh = target?.viewport.height ?? Math.max(1, Math.round(rect.height * dpr));

    gl.bindVertexArray(this.vao!);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.STENCIL_TEST);
    gl.colorMask(true, true, true, true);
    gl.depthMask(false);
    if (options.clear !== false) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.viewport(vx, vy, vw, vh);
    gl.scissor(vx, vy, vw, vh);
    gl.enable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(
      gl.SRC_ALPHA,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA,
    );
    gl.useProgram(this.program!);
    gl.uniform1i(this.uniforms.values, 0);
    gl.uniform1i(this.uniforms.palette, 1);
    gl.uniform1i(this.uniforms.stops, 2);
    gl.uniform1i(this.uniforms.yLut, 3);
    gl.uniform1i(this.uniforms.xIntervals, 4);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);

    const liveSeries = new Set<number>();
    try {
      for (let i = 0; i < packets.length; i++) {
        const packet = packets[i]!;
        liveSeries.add(packet.id);
        const seriesEntry = this.ensureSeriesEntry(packet);
        this.pruneEvictedTiles(seriesEntry, packet.liveTileIds);

        if (target) {
          const clip = clips![i];
          if (!clip) continue;
          gl.scissor(clip.x, clip.y, clip.width, clip.height);
        }
        if (!packet.tiles.length || packet.rows < 1 || packet.yLutHeight < 1) {
          this.evictLruTiles(
            seriesEntry,
            packet.gpuMaxBytes ?? DEFAULT_SPECTROGRAM_GPU_BUDGET_BYTES,
            currentFrame,
          );
          continue;
        }
        if (packet.rows > this.maxTextureSize || packet.yLutHeight > this.maxTextureSize) {
          this.stats.skippedOversized += 1;
          continue;
        }

        this.uploadSeriesResources(seriesEntry, packet);

        const range = packet.intensityRange;
        const scale = Math.max(Math.abs(range.start), Math.abs(range.end), 1e-30);
        gl.uniform1i(this.uniforms.rows, packet.rows);
        gl.uniform1i(this.uniforms.yLutHeight, packet.yLutHeight);
        gl.uniform3f(
          this.uniforms.range,
          range.start / scale,
          range.end / scale - range.start / scale,
          scale,
        );
        gl.uniform1f(this.uniforms.paletteSize, seriesEntry.paletteSize);
        gl.uniform1i(this.uniforms.exactPalette, packet.paletteStops ? 1 : 0);
        gl.uniform1i(this.uniforms.stopCount, packet.paletteStops?.length ?? 0);
        gl.uniform1i(
          this.uniforms.paletteLinear,
          packet.paletteFilter !== "nearest" ? 1 : 0,
        );
        gl.uniform1i(
          this.uniforms.bilinear,
          packet.intensityInterpolation === "bilinear" ? 1 : 0,
        );
        gl.uniform1i(
          this.uniforms.downsamplingMax,
          packet.downsampling !== "nearest" ? 1 : 0,
        );
        gl.uniform1i(
          this.uniforms.valueTransform,
          packet.valueTransform === "20log10" ? 1 : 0,
        );

        const allowLod = packet.downsampling !== "nearest";

        for (const item of packet.tiles) {
          const tile = item.tile;
          if (tile.count <= 0) continue;
          if (tile.capacity > this.maxTextureSize) {
            this.stats.skippedOversized += 1;
            continue;
          }
          if (
            item.quadExtent[0] === item.quadExtent[1] ||
            item.quadExtent[2] === item.quadExtent[3]
          ) {
            continue;
          }

          const tileSpanX = tile.maxX - tile.minX;
          const colsPerPixel =
            tileSpanX > 0 && item.relXPixelWidth > 0
              ? (tile.count * item.relXPixelWidth) / tileSpanX
              : 0;
          let selectedLod: SpectrogramTileLod | undefined;
          if (allowLod && tile.enableTimeLod) {
            if (colsPerPixel > 16 && tile.count >= 16) {
              selectedLod = ensureTileLod(tile, 16);
            } else if (colsPerPixel > 4 && tile.count >= 4) {
              selectedLod = ensureTileLod(tile, 4);
            }
          }

          const tileEntry = this.ensureTileEntry(seriesEntry, tile.id, currentFrame);
          const level = selectedLod
            ? this.uploadTileLod(tileEntry, tile, selectedLod)
            : this.uploadTileBase(tileEntry, tile);
          const activeCount = selectedLod ? selectedLod.count : tile.count;
          if (selectedLod) this.stats.lodDraws += 1;

          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, level.valuesTex);
          gl.activeTexture(gl.TEXTURE4);
          gl.bindTexture(gl.TEXTURE_2D, level.intervalsTex);

          gl.uniform1i(this.uniforms.storageFormat, formatCode(tile.storageFormat));
          if (tile.valueRange) {
            gl.uniform2f(
              this.uniforms.quantRange,
              tile.valueRange.min,
              tile.valueRange.max - tile.valueRange.min,
            );
          } else {
            gl.uniform2f(this.uniforms.quantRange, 0, 1);
          }

          gl.uniform4f(
            this.uniforms.quadExtent,
            item.quadExtent[0],
            item.quadExtent[1],
            item.quadExtent[2],
            item.quadExtent[3],
          );
          gl.uniform1i(this.uniforms.tileCount, activeCount);
          gl.uniform1f(this.uniforms.relXStart, item.relXStart);
          gl.uniform1f(this.uniforms.relXSpan, item.relXSpan);
          gl.uniform1f(this.uniforms.relXPixelWidth, item.relXPixelWidth);
          gl.drawArrays(gl.TRIANGLES, 0, 6);
          this.stats.drawCalls += 1;
          this.stats.visibleTiles += 1;
        }

        this.evictLruTiles(
          seriesEntry,
          packet.gpuMaxBytes ?? DEFAULT_SPECTROGRAM_GPU_BUDGET_BYTES,
          currentFrame,
        );
      }
      for (const [id, entry] of this.entries) {
        if (!liveSeries.has(id)) {
          this.deleteSeriesEntry(entry);
          this.entries.delete(id);
        }
      }
    } finally {
      for (let unit = 4; unit >= 0; unit--) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      gl.bindVertexArray(null);
      gl.useProgram(null);
      gl.depthMask(true);
      gl.disable(gl.SCISSOR_TEST);
      gl.blendFuncSeparate(
        gl.SRC_ALPHA,
        gl.ONE_MINUS_SRC_ALPHA,
        gl.ONE,
        gl.ONE_MINUS_SRC_ALPHA,
      );
      this.recomputeCacheStats();
      this.stats.renderTimeMs = performance.now() - started;
    }
  }

  private ensureSeriesEntry(packet: DrawPacketSpectrogram): SeriesGpuEntry {
    let entry = this.entries.get(packet.id);
    if (!entry) {
      const gl = this.gl;
      const palette = gl.createTexture();
      const yLut = gl.createTexture();
      if (!palette || !yLut) {
        if (palette) gl.deleteTexture(palette);
        if (yLut) gl.deleteTexture(yLut);
        throw new Error("Unable to allocate spectrogram series textures");
      }
      entry = {
        palette,
        yLut,
        paletteSize: 0,
        yLutHeight: 0,
        yLutRevision: -1,
        tiles: new Map(),
      };
      this.entries.set(packet.id, entry);
    }
    return entry;
  }

  private ensureTileEntry(
    seriesEntry: SeriesGpuEntry,
    tileId: number,
    currentFrame: number,
  ): TileTextureEntry {
    let entry = seriesEntry.tiles.get(tileId);
    if (!entry) {
      entry = { lastUsedFrame: currentFrame };
      seriesEntry.tiles.set(tileId, entry);
    } else {
      entry.lastUsedFrame = currentFrame;
    }
    return entry;
  }

  private deleteTileLevel(level: TileLevelTextures | undefined): void {
    if (!level) return;
    this.gl.deleteTexture(level.valuesTex);
    this.gl.deleteTexture(level.intervalsTex);
  }

  private deleteTileEntry(entry: TileTextureEntry): void {
    this.deleteTileLevel(entry.base);
    this.deleteTileLevel(entry.lod4);
    this.deleteTileLevel(entry.lod16);
    entry.base = undefined;
    entry.lod4 = undefined;
    entry.lod16 = undefined;
  }

  private pruneEvictedTiles(
    entry: SeriesGpuEntry,
    liveTileIds: ReadonlySet<number>,
  ): void {
    for (const [tileId, texEntry] of entry.tiles) {
      if (!liveTileIds.has(tileId)) {
        this.deleteTileEntry(texEntry);
        entry.tiles.delete(tileId);
      }
    }
  }

  /** Evict least-recently-used non-visible GPU tiles when series VRAM exceeds gpuMaxBytes. */
  private evictLruTiles(
    seriesEntry: SeriesGpuEntry,
    gpuMaxBytes: number,
    currentFrame: number,
  ): void {
    if (!Number.isFinite(gpuMaxBytes) || gpuMaxBytes <= 0) return;
    let totalBytes =
      seriesEntry.paletteSize * 4 +
      seriesEntry.yLutHeight * 16 +
      (seriesEntry.stopsValues?.byteLength ?? 0);
    for (const tile of seriesEntry.tiles.values()) {
      totalBytes += tileEntryBytes(tile);
    }
    if (totalBytes <= gpuMaxBytes) return;

    const candidates: Array<{ id: number; entry: TileTextureEntry }> = [];
    for (const [id, entry] of seriesEntry.tiles) {
      if (entry.lastUsedFrame < currentFrame) {
        candidates.push({ id, entry });
      }
    }
    candidates.sort((a, b) => a.entry.lastUsedFrame - b.entry.lastUsedFrame);

    for (const candidate of candidates) {
      if (totalBytes <= gpuMaxBytes) break;
      const freed = tileEntryBytes(candidate.entry);
      this.deleteTileEntry(candidate.entry);
      seriesEntry.tiles.delete(candidate.id);
      totalBytes -= freed;
      this.stats.lruEvictions += 1;
    }
  }

  private uploadSeriesResources(
    entry: SeriesGpuEntry,
    packet: DrawPacketSpectrogram,
  ): void {
    const gl = this.gl;
    // Palette texture (unit 1).
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, entry.palette);
    const paletteSize = packet.palette.length / 4;
    const filter = packet.paletteFilter ?? "linear";
    if (
      entry.paletteSize !== paletteSize ||
      entry.paletteValues !== packet.palette ||
      entry.paletteRevision !== packet.paletteRevision
    ) {
      if (entry.paletteSize !== paletteSize) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA8,
          paletteSize,
          1,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          packet.palette,
        );
      } else {
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          paletteSize,
          1,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          packet.palette,
        );
      }
      entry.paletteSize = paletteSize;
      entry.paletteValues = packet.palette;
      entry.paletteRevision = packet.paletteRevision;
      this.stats.paletteUploads += 1;
      this.stats.textureUploads += 1;
      this.stats.uploadedBytes += packet.palette.byteLength;
    }
    if (entry.paletteFilter !== filter) {
      this.setFilterClamp(filter === "linear" ? gl.LINEAR : gl.NEAREST);
      entry.paletteFilter = filter;
    }

    // Optional exact palette stops texture (unit 2).
    gl.activeTexture(gl.TEXTURE2);
    if (packet.paletteStops) {
      if (!entry.stops) {
        const tex = gl.createTexture();
        if (!tex) throw new Error("Unable to allocate spectrogram stops texture");
        entry.stops = tex;
      }
      gl.bindTexture(gl.TEXTURE_2D, entry.stops);
      if (entry.stopsValues !== packet.paletteStops) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.R32F,
          packet.paletteStops.length,
          1,
          0,
          gl.RED,
          gl.FLOAT,
          packet.paletteStops,
        );
        this.setNearestClamp();
        entry.stopsValues = packet.paletteStops;
        this.stats.textureUploads += 1;
        this.stats.uploadedBytes += packet.paletteStops.byteLength;
      }
    } else {
      if (entry.stops) {
        gl.deleteTexture(entry.stops);
        entry.stops = undefined;
        entry.stopsValues = undefined;
      }
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

    // 1D Y screen-to-row LUT texture (unit 3).
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, entry.yLut);
    if (
      entry.yLutHeight !== packet.yLutHeight ||
      entry.yLutRevision !== packet.yLutRevision
    ) {
      if (entry.yLutHeight !== packet.yLutHeight) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA32F,
          packet.yLutHeight,
          1,
          0,
          gl.RGBA,
          gl.FLOAT,
          packet.yLut,
        );
        this.setNearestClamp();
      } else {
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          packet.yLutHeight,
          1,
          gl.RGBA,
          gl.FLOAT,
          packet.yLut,
        );
      }
      entry.yLutHeight = packet.yLutHeight;
      entry.yLutRevision = packet.yLutRevision;
      this.stats.textureUploads += 1;
      this.stats.uploadedBytes += packet.yLut.byteLength;
    }
  }

  private allocateTileLevel(
    storageFormat: SpectrogramStorageFormat,
    originX: number,
  ): TileLevelTextures {
    const gl = this.gl;
    const valuesTex = gl.createTexture();
    const intervalsTex = gl.createTexture();
    if (!valuesTex || !intervalsTex) {
      if (valuesTex) gl.deleteTexture(valuesTex);
      if (intervalsTex) gl.deleteTexture(intervalsTex);
      throw new Error("Unable to allocate spectrogram tile textures");
    }
    return {
      valuesTex,
      intervalsTex,
      rows: 0,
      capacity: 0,
      storageFormat,
      originX,
      revision: -1,
      bytes: 0,
    };
  }

  private uploadValuesTexture(
    values: Float32Array | Uint16Array,
    format: SpectrogramStorageFormat,
    rows: number,
    capacity: number,
    startCol: number,
    colSpan: number,
    resized: boolean,
  ): number {
    const gl = this.gl;
    const is16Bit = format !== "float32";
    const internalFormat = is16Bit ? gl.R16UI : gl.R32UI;
    const glType = is16Bit ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, is16Bit ? 2 : 4);

    if (is16Bit) {
      const data = values as Uint16Array;
      if (resized) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          internalFormat,
          rows,
          capacity,
          0,
          gl.RED_INTEGER,
          glType,
          data,
        );
        this.setNearestClamp();
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        return data.byteLength;
      }
      const sub = data.subarray(startCol * rows, (startCol + colSpan) * rows);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        startCol,
        rows,
        colSpan,
        gl.RED_INTEGER,
        glType,
        sub,
      );
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      return sub.byteLength;
    }

    const bits = new Uint32Array(
      values.buffer,
      values.byteOffset,
      values.length,
    );
    if (resized) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        internalFormat,
        rows,
        capacity,
        0,
        gl.RED_INTEGER,
        glType,
        bits,
      );
      this.setNearestClamp();
      return bits.byteLength;
    }
    const subBits = bits.subarray(startCol * rows, (startCol + colSpan) * rows);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      startCol,
      rows,
      colSpan,
      gl.RED_INTEGER,
      glType,
      subBits,
    );
    return subBits.byteLength;
  }

  private uploadTileBase(
    tileEntry: TileTextureEntry,
    tile: SpectrogramTile,
  ): TileLevelTextures {
    const gl = this.gl;
    let level = tileEntry.base;
    let created = false;
    if (!level) {
      level = this.allocateTileLevel(tile.storageFormat, tile.minX);
      tileEntry.base = level;
      created = true;
    }

    const resized =
      created ||
      level.rows !== tile.rows ||
      level.capacity !== tile.capacity ||
      level.storageFormat !== tile.storageFormat;
    if (!resized && level.revision === tile.revision) {
      return level;
    }

    const originX = tile.minX;
    const originChanged = !resized && level.originX !== originX;
    const fullUpload =
      resized ||
      originChanged ||
      tile.fullDirty ||
      level.revision < 0 ||
      tile.dirtyEndCol <= tile.dirtyStartCol;

    // Upload intensity values (width = rows, height = capacity -> contiguous column slices).
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, level.valuesTex);
    if (resized) {
      this.stats.uploadedBytes += this.uploadValuesTexture(
        tile.values,
        tile.storageFormat,
        tile.rows,
        tile.capacity,
        0,
        tile.capacity,
        true,
      );
    } else if (fullUpload) {
      this.stats.uploadedBytes += this.uploadValuesTexture(
        tile.values,
        tile.storageFormat,
        tile.rows,
        tile.capacity,
        0,
        tile.count,
        false,
      );
    } else {
      const startCol = Math.max(0, Math.min(tile.dirtyStartCol, tile.count));
      const endCol = Math.max(startCol, Math.min(tile.dirtyEndCol, tile.count));
      const colSpan = endCol - startCol;
      if (colSpan > 0) {
        this.stats.uploadedBytes += this.uploadValuesTexture(
          tile.values,
          tile.storageFormat,
          tile.rows,
          tile.capacity,
          startCol,
          colSpan,
          false,
        );
      }
    }

    // Upload relative X intervals (RG32F, width = capacity, height = 1).
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, level.intervalsTex);
    if (resized) {
      const rel = new Float32Array(tile.capacity * 2);
      for (let c = 0; c < tile.count; c++) {
        rel[c * 2] = tile.xStarts[c]! - originX;
        rel[c * 2 + 1] = tile.xEnds[c]! - originX;
      }
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RG32F,
        tile.capacity,
        1,
        0,
        gl.RG,
        gl.FLOAT,
        rel,
      );
      this.setNearestClamp();
      this.stats.uploadedBytes += rel.byteLength;
    } else if (fullUpload) {
      const count = tile.count;
      const rel = new Float32Array(count * 2);
      for (let c = 0; c < count; c++) {
        rel[c * 2] = tile.xStarts[c]! - originX;
        rel[c * 2 + 1] = tile.xEnds[c]! - originX;
      }
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, count, 1, gl.RG, gl.FLOAT, rel);
      this.stats.uploadedBytes += rel.byteLength;
    } else {
      const startCol = Math.max(0, Math.min(tile.dirtyStartCol, tile.count));
      const endCol = Math.max(startCol, Math.min(tile.dirtyEndCol, tile.count));
      const colSpan = endCol - startCol;
      if (colSpan > 0) {
        const rel = new Float32Array(colSpan * 2);
        for (let i = 0; i < colSpan; i++) {
          const c = startCol + i;
          rel[i * 2] = tile.xStarts[c]! - originX;
          rel[i * 2 + 1] = tile.xEnds[c]! - originX;
        }
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          startCol,
          0,
          colSpan,
          1,
          gl.RG,
          gl.FLOAT,
          rel,
        );
        this.stats.uploadedBytes += rel.byteLength;
      }
    }

    const sampleBytes = tile.storageFormat === "float32" ? 4 : 2;
    level.rows = tile.rows;
    level.capacity = tile.capacity;
    level.storageFormat = tile.storageFormat;
    level.originX = originX;
    level.revision = tile.revision;
    level.bytes = tile.rows * tile.capacity * sampleBytes + tile.capacity * 8;
    tile.dirtyStartCol = 0;
    tile.dirtyEndCol = 0;
    tile.fullDirty = false;
    this.stats.uploads += 1;
    this.stats.textureUploads += 2;
    return level;
  }

  private uploadTileLod(
    tileEntry: TileTextureEntry,
    tile: SpectrogramTile,
    lod: SpectrogramTileLod,
  ): TileLevelTextures {
    const gl = this.gl;
    const key = lod.factor === 4 ? "lod4" : "lod16";
    let level = tileEntry[key];
    let created = false;
    if (!level) {
      level = this.allocateTileLevel(tile.storageFormat, tile.minX);
      tileEntry[key] = level;
      created = true;
    }

    const resized =
      created ||
      level.rows !== tile.rows ||
      level.capacity !== lod.count ||
      level.storageFormat !== tile.storageFormat;
    if (!resized && level.revision === lod.revision && level.originX === tile.minX) {
      return level;
    }

    const originX = tile.minX;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, level.valuesTex);
    this.stats.uploadedBytes += this.uploadValuesTexture(
      lod.values,
      tile.storageFormat,
      tile.rows,
      lod.count,
      0,
      lod.count,
      resized,
    );

    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, level.intervalsTex);
    const rel = new Float32Array(lod.count * 2);
    for (let c = 0; c < lod.count; c++) {
      rel[c * 2] = lod.xStarts[c]! - originX;
      rel[c * 2 + 1] = lod.xEnds[c]! - originX;
    }
    if (resized) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RG32F,
        lod.count,
        1,
        0,
        gl.RG,
        gl.FLOAT,
        rel,
      );
      this.setNearestClamp();
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, lod.count, 1, gl.RG, gl.FLOAT, rel);
    }
    this.stats.uploadedBytes += rel.byteLength;

    const sampleBytes = tile.storageFormat === "float32" ? 4 : 2;
    level.rows = tile.rows;
    level.capacity = lod.count;
    level.storageFormat = tile.storageFormat;
    level.originX = originX;
    level.revision = lod.revision;
    level.bytes = tile.rows * lod.count * sampleBytes + lod.count * 8;
    this.stats.uploads += 1;
    this.stats.textureUploads += 2;
    return level;
  }

  private deleteSeriesEntry(entry: SeriesGpuEntry): void {
    const gl = this.gl;
    gl.deleteTexture(entry.palette);
    gl.deleteTexture(entry.yLut);
    if (entry.stops) gl.deleteTexture(entry.stops);
    for (const tile of entry.tiles.values()) {
      this.deleteTileEntry(tile);
    }
    entry.tiles.clear();
  }

  private recomputeCacheStats(): void {
    let textures = 0;
    let bytes = 0;
    for (const entry of this.entries.values()) {
      textures += 2 + (entry.stops ? 1 : 0);
      bytes +=
        entry.paletteSize * 4 +
        entry.yLutHeight * 16 +
        (entry.stopsValues?.byteLength ?? 0);
      for (const tile of entry.tiles.values()) {
        textures += tileEntryTextureCount(tile);
        bytes += tileEntryBytes(tile);
      }
    }
    this.stats.cachedTextures = textures;
    this.stats.cacheBytes = bytes;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.entries.values()) {
      this.deleteSeriesEntry(entry);
    }
    this.entries.clear();
    this.gl.bindVertexArray(null);
    this.gl.useProgram(null);
    if (this.vao) this.gl.deleteVertexArray(this.vao);
    if (this.program) this.gl.deleteProgram(this.program);
    this.vao = undefined;
    this.program = undefined;
    this.stats.cachedTextures = 0;
    this.stats.cacheBytes = 0;
    const events = this.options.contextEvents ?? this.canvas;
    events.removeEventListener("webglcontextlost", this.contextLost);
    events.removeEventListener("webglcontextrestored", this.contextRestored);
  }
}
