export interface SharedContextOptions {
  /**
   * Optional externally owned canvas used to host the shared WebGL2 context.
   * Must be a dedicated canvas not currently bound to another active SharedWebGLContext.
   * When omitted, an offscreen detached canvas is created via document.createElement('canvas').
   * Reusing an external canvas after dispose() retains the browser's existing WebGL2 context
   * attributes; changing antialias requires passing a fresh canvas.
   */
  canvas?: HTMLCanvasElement;
  /** Whether the shared WebGL2 context enables MSAA. Defaults to false (matching ChartXY). */
  antialias?: boolean;
  /** Pause scheduled redraws for charts outside the viewport. Defaults to true (implemented in WP5). */
  cullOffscreen?: boolean;
}

export interface SharedWebGLContextStats {
  available: boolean;
  disposed: boolean;
  registeredCharts: number;
  offscreenCharts: number;
  backingWidth: number;
  backingHeight: number;
  chartDraws: number;
  blits: number;
  backingResizes: number;
  contextLosses: number;
  contextRestores: number;
}

/** @internal Used by chart.ts and render.ts; must not be re-exported from src/index.ts. */
export interface SharedChartClient {
  readonly root: HTMLElement;
  setOffscreen?(offscreen: boolean): void;
}

const cores = new WeakMap<SharedWebGLContext, SharedContextCore>();
const claimedCanvases = new WeakMap<HTMLCanvasElement, SharedContextCore>();

/** @internal Resolve the private core for a SharedWebGLContext; must not be re-exported from src/index.ts. */
export function sharedContextCore(context: SharedWebGLContext): SharedContextCore {
  const core = cores.get(context);
  if (!core) throw new TypeError("Expected a valid SharedWebGLContext");
  return core;
}

function resetSharedBaseline(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  maxVertexAttribs: number,
): void {
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  gl.drawBuffers([gl.BACK]);
  gl.readBuffer(gl.BACK);
  gl.bindVertexArray(null);
  for (let i = 0; i < maxVertexAttribs; i++) {
    gl.disableVertexAttribArray(i);
    gl.vertexAttribDivisor(i, 0);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
  gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  gl.bindBuffer(gl.COPY_READ_BUFFER, null);
  gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
  gl.bindBuffer(gl.UNIFORM_BUFFER, null);
  gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
  for (let unit = 2; unit >= 0; unit--) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindSampler(unit, null);
  }
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
  gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
  gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
  gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, 0);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.useProgram(null);
  gl.colorMask(true, true, true, true);
  gl.depthMask(true);
  gl.stencilMask(0xff);
  for (const capability of [
    gl.DEPTH_TEST,
    gl.STENCIL_TEST,
    gl.CULL_FACE,
    gl.RASTERIZER_DISCARD,
    gl.SAMPLE_ALPHA_TO_COVERAGE,
    gl.SAMPLE_COVERAGE,
    gl.SCISSOR_TEST,
    gl.POLYGON_OFFSET_FILL,
  ]) {
    gl.disable(capability);
  }
  gl.enable(gl.BLEND);
  gl.enable(gl.DITHER);
  gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.viewport(0, 0, width, height);
  gl.scissor(0, 0, width, height);
}

/** @internal Private backing implementation for SharedWebGLContext. */
export class SharedContextCore {
  readonly canvas: HTMLCanvasElement | undefined;
  readonly cullOffscreen: boolean;
  readonly rootMargin: string;
  private readonly antialias: boolean;
  private readonly ownsCanvas: boolean;
  private readonly clients = new Set<SharedChartClient>();
  private observer?: IntersectionObserver;
  private readonly observedRoots = new Map<Element, SharedChartClient>();
  private readonly offscreenClients = new Set<SharedChartClient>();
  private gl: WebGL2RenderingContext | null = null;
  private attempted = false;
  private disposed = false;
  private maxVertexAttribs = 0;
  private maxBackingDimension = 0;
  private pendingPresent?: {
    width: number;
    height: number;
    requestedWidth: number;
    requestedHeight: number;
  };
  private baselineClean = false;
  private chartDraws = 0;
  private blits = 0;
  private backingResizes = 0;
  private contextLosses = 0;
  private contextRestores = 0;

  private readonly onLost = (event: Event): void => {
    event.preventDefault();
    this.baselineClean = false;
    this.contextLosses++;
  };

  private readonly onRestore = (): void => {
    this.baselineClean = false;
    this.contextRestores++;
    if (this.gl && !this.gl.isContextLost()) {
      this.readCapabilities(this.gl);
    }
  };

  private readCapabilities(gl: WebGL2RenderingContext): void {
    const maxAttribs = gl.getParameter(gl.MAX_VERTEX_ATTRIBS);
    this.maxVertexAttribs = typeof maxAttribs === "number" && maxAttribs > 0 ? maxAttribs : 0;
    const maxRb = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE);
    const maxVp = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    const rbLimit = typeof maxRb === "number" && maxRb > 0 ? maxRb : 0;
    const vpLimit =
      maxVp && typeof maxVp[0] === "number" && typeof maxVp[1] === "number" && maxVp[0] > 0 && maxVp[1] > 0
        ? Math.min(maxVp[0], maxVp[1])
        : 0;
    this.maxBackingDimension =
      rbLimit > 0 && vpLimit > 0 ? Math.min(rbLimit, vpLimit) : Math.max(rbLimit, vpLimit);
  }

  constructor(options: SharedContextOptions | undefined) {
    if (options !== undefined && (typeof options !== "object" || options === null)) {
      throw new TypeError("SharedWebGLContext options must be an object");
    }
    if (options?.canvas !== undefined) {
      if (
        typeof options.canvas !== "object" ||
        options.canvas === null ||
        typeof options.canvas.getContext !== "function"
      ) {
        throw new TypeError("SharedWebGLContext canvas must provide getContext");
      }
      if (claimedCanvases.has(options.canvas)) {
        throw new Error("Canvas is already bound to an active SharedWebGLContext");
      }
      this.canvas = options.canvas;
      this.ownsCanvas = false;
      claimedCanvases.set(options.canvas, this);
    } else if (typeof document !== "undefined") {
      this.canvas = document.createElement("canvas");
      this.ownsCanvas = true;
    } else {
      this.canvas = undefined;
      this.ownsCanvas = false;
    }
    this.antialias = options?.antialias === true;
    this.cullOffscreen = options?.cullOffscreen !== false;
    this.rootMargin = "120px 0px";
  }

  acquire(): WebGL2RenderingContext | null {
    this.baselineClean = false;
    if (this.disposed) return null;
    if (!this.attempted) {
      this.attempted = true;
      if (!this.canvas) return null;
      let gl: WebGL2RenderingContext | null = null;
      try {
        gl = this.canvas.getContext("webgl2", {
          alpha: true,
          antialias: this.antialias,
          depth: false,
          stencil: false,
          premultipliedAlpha: true,
          preserveDrawingBuffer: false,
        });
      } catch {
        gl = null;
      }
      if (gl) {
        this.gl = gl;
        if (!gl.isContextLost()) {
          this.readCapabilities(gl);
        }
        this.canvas.addEventListener("webglcontextlost", this.onLost);
        this.canvas.addEventListener("webglcontextrestored", this.onRestore);
      }
    }
    return this.gl && !this.gl.isContextLost() ? this.gl : null;
  }

  isAvailable(): boolean {
    const gl = this.acquire();
    return gl !== null && !this.disposed && !gl.isContextLost();
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  getChartCount(): number {
    return this.clients.size;
  }

  getStats(): SharedWebGLContextStats {
    const active = this.gl !== null && !this.disposed;
    return {
      available: active && !this.gl!.isContextLost(),
      disposed: this.disposed,
      registeredCharts: this.clients.size,
      offscreenCharts: this.offscreenClients.size,
      backingWidth: active && this.canvas ? this.canvas.width : 0,
      backingHeight: active && this.canvas ? this.canvas.height : 0,
      chartDraws: this.chartDraws,
      blits: this.blits,
      backingResizes: this.backingResizes,
      contextLosses: this.contextLosses,
      contextRestores: this.contextRestores,
    };
  }

  register(client: SharedChartClient): void {
    if (this.disposed) throw new Error("SharedWebGLContext has been disposed");
    if (this.clients.has(client)) return;
    this.clients.add(client);
    if (this.cullOffscreen && typeof IntersectionObserver === "function") {
      if (!this.observer) {
        this.observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const targetClient = this.observedRoots.get(entry.target);
              if (!targetClient) continue;
              const offscreen = !entry.isIntersecting;
              if (offscreen) this.offscreenClients.add(targetClient);
              else this.offscreenClients.delete(targetClient);
              targetClient.setOffscreen?.(offscreen);
            }
          },
          { threshold: 0, rootMargin: this.rootMargin },
        );
      }
      this.observedRoots.set(client.root, client);
      this.observer.observe(client.root);
    }
  }

  unregister(client: SharedChartClient): void {
    this.clients.delete(client);
    this.offscreenClients.delete(client);
    if (this.observedRoots.delete(client.root)) {
      this.observer?.unobserve(client.root);
    }
    if (this.clients.size === 0 && !this.disposed && this.ownsCanvas && this.canvas) {
      this.pendingPresent = undefined;
      this.baselineClean = false;
      if (this.canvas.width > 1) this.canvas.width = 1;
      if (this.canvas.height > 1) this.canvas.height = 1;
    }
  }

  beginChartDraw(pixelWidth: number, pixelHeight: number): boolean {
    this.pendingPresent = undefined;
    const gl = this.acquire();
    if (!gl || this.disposed || gl.isContextLost()) return false;
    const canvas = this.canvas!;
    const rawWidth = Math.max(1, Math.round(pixelWidth));
    const rawHeight = Math.max(1, Math.round(pixelHeight));
    const cap = this.maxBackingDimension;
    const width = cap > 0 ? Math.min(rawWidth, cap) : rawWidth;
    const height = cap > 0 ? Math.min(rawHeight, cap) : rawHeight;
    const currentWidth = Math.max(0, canvas.width || 0);
    const currentHeight = Math.max(0, canvas.height || 0);
    const targetWidth =
      cap > 0 ? Math.min(Math.max(currentWidth, width), cap) : Math.max(currentWidth, width);
    const targetHeight =
      cap > 0 ? Math.min(Math.max(currentHeight, height), cap) : Math.max(currentHeight, height);
    let resized = false;
    if (canvas.width !== targetWidth) {
      canvas.width = targetWidth;
      resized = true;
    }
    if (canvas.height !== targetHeight) {
      canvas.height = targetHeight;
      resized = true;
    }
    if (resized) this.backingResizes++;
    const backingWidth = gl.drawingBufferWidth > 0 ? gl.drawingBufferWidth : canvas.width;
    const backingHeight = gl.drawingBufferHeight > 0 ? gl.drawingBufferHeight : canvas.height;
    resetSharedBaseline(gl, backingWidth, backingHeight, this.maxVertexAttribs);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.pendingPresent = {
      width: Math.min(width, backingWidth),
      height: Math.min(height, backingHeight),
      requestedWidth: rawWidth,
      requestedHeight: rawHeight,
    };
    this.baselineClean = true;
    this.chartDraws++;
    return true;
  }

  /** Consume the clean baseline established by beginChartDraw() for the first drawGPU() in this chart frame. */
  consumeCleanBaseline(): boolean {
    if (!this.baselineClean || this.disposed || !this.pendingPresent) return false;
    this.baselineClean = false;
    return true;
  }

  present(target: CanvasRenderingContext2D | null, pixelWidth: number, pixelHeight: number): void {
    const pending = this.pendingPresent;
    this.pendingPresent = undefined;
    this.baselineClean = false;
    const rawWidth = Math.max(1, Math.round(pixelWidth));
    const rawHeight = Math.max(1, Math.round(pixelHeight));
    if (
      !pending ||
      !target ||
      !this.canvas ||
      pending.requestedWidth !== rawWidth ||
      pending.requestedHeight !== rawHeight
    ) {
      return;
    }
    target.save();
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.globalAlpha = 1;
    target.globalCompositeOperation = "copy";
    target.imageSmoothingEnabled = false;
    if (
      this.canvas.width === pending.width &&
      this.canvas.height === pending.height &&
      pending.width === rawWidth &&
      pending.height === rawHeight
    ) {
      target.drawImage(this.canvas, 0, 0);
    } else {
      target.drawImage(
        this.canvas,
        0,
        0,
        pending.width,
        pending.height,
        0,
        0,
        pending.width,
        pending.height,
      );
    }
    target.restore();
    this.blits++;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingPresent = undefined;
    this.baselineClean = false;
    this.observer?.disconnect();
    this.observer = undefined;
    this.observedRoots.clear();
    this.offscreenClients.clear();
    this.clients.clear();
    if (this.canvas) {
      if (this.gl) {
        this.canvas.removeEventListener("webglcontextlost", this.onLost);
        this.canvas.removeEventListener("webglcontextrestored", this.onRestore);
      }
      if (this.ownsCanvas) {
        this.gl?.getExtension("WEBGL_lose_context")?.loseContext();
        this.canvas.width = 1;
        this.canvas.height = 1;
      } else {
        claimedCanvases.delete(this.canvas);
      }
    }
    this.gl = null;
  }
}

/**
 * Coordinates a single shared WebGL2 rendering context across multiple 2D charts.
 * Always dispose charts registered to this context before calling dispose() on the context itself.
 */
export class SharedWebGLContext {
  constructor(options?: SharedContextOptions) {
    cores.set(this, new SharedContextCore(options));
  }

  /** Lazily acquires the shared WebGL2 context on first call and caches the result without retrying. */
  isAvailable(): boolean {
    return sharedContextCore(this).isAvailable();
  }

  isDisposed(): boolean {
    return sharedContextCore(this).isDisposed();
  }

  /** Number of charts currently registered with this shared context. */
  getChartCount(): number {
    return sharedContextCore(this).getChartCount();
  }

  getStats(): SharedWebGLContextStats {
    return sharedContextCore(this).getStats();
  }

  /** Idempotently disposes the shared context. Dispose all registered charts first. */
  dispose(): void {
    sharedContextCore(this).dispose();
  }
}
