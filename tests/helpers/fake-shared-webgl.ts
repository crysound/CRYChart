import type { TestContext } from "node:test";
import { chartDocument } from "./chart-document.js";

/** Shared recording WebGL2 + 2D blit + EventTarget harness for shared-context unit tests. */
export interface SharedGLCall {
  name: string;
  args: any[];
}

export class FakeSharedWebGL2 {
  [name: string]: any;
  readonly calls: SharedGLCall[] = [];
  lost = false;
  loseContextCalls = 0;
  maxVertexAttribs: number | undefined = 4;
  maxTextureSize = 4096;
  createdPrograms = 0;
  deletedPrograms = 0;
  createdBuffers = 0;
  deletedBuffers = 0;
  createdTextures = 0;
  deletedTextures = 0;
  createdVaos = 0;
  deletedVaos = 0;
  private nextId = 1;
  readonly canvas: any;

  constructor(canvas?: any, sharedLog?: SharedGLCall[]) {
    this.canvas = canvas ?? { width: 300, height: 150 };
    if (sharedLog) this.calls = sharedLog;
    const constants = [
      "DRAW_FRAMEBUFFER",
      "READ_FRAMEBUFFER",
      "BACK",
      "ARRAY_BUFFER",
      "ELEMENT_ARRAY_BUFFER",
      "PIXEL_UNPACK_BUFFER",
      "PIXEL_PACK_BUFFER",
      "COPY_READ_BUFFER",
      "COPY_WRITE_BUFFER",
      "UNIFORM_BUFFER",
      "TRANSFORM_FEEDBACK",
      "TEXTURE_2D",
      "UNPACK_ALIGNMENT",
      "PACK_ALIGNMENT",
      "UNPACK_ROW_LENGTH",
      "UNPACK_SKIP_ROWS",
      "UNPACK_SKIP_PIXELS",
      "UNPACK_IMAGE_HEIGHT",
      "UNPACK_SKIP_IMAGES",
      "UNPACK_FLIP_Y_WEBGL",
      "UNPACK_PREMULTIPLY_ALPHA_WEBGL",
      "DEPTH_TEST",
      "STENCIL_TEST",
      "CULL_FACE",
      "RASTERIZER_DISCARD",
      "SAMPLE_ALPHA_TO_COVERAGE",
      "SAMPLE_COVERAGE",
      "SCISSOR_TEST",
      "POLYGON_OFFSET_FILL",
      "BLEND",
      "DITHER",
      "FUNC_ADD",
      "SRC_ALPHA",
      "ONE_MINUS_SRC_ALPHA",
      "ONE",
      "COLOR_BUFFER_BIT",
      "MAX_VERTEX_ATTRIBS",
      "MAX_TEXTURE_SIZE",
      "VERTEX_SHADER",
      "FRAGMENT_SHADER",
      "COMPILE_STATUS",
      "LINK_STATUS",
      "FLOAT",
      "UNSIGNED_BYTE",
      "UNSIGNED_INT",
      "RGBA",
      "RGBA8",
      "R32UI",
      "RED_INTEGER",
      "R32F",
      "RED",
      "NEAREST",
      "LINEAR",
      "CLAMP_TO_EDGE",
      "TEXTURE_MIN_FILTER",
      "TEXTURE_MAG_FILTER",
      "TEXTURE_WRAP_S",
      "TEXTURE_WRAP_T",
      "DYNAMIC_DRAW",
      "STATIC_DRAW",
      "TRIANGLE_STRIP",
      "TRIANGLES",
      "POINTS",
      "CURRENT_PROGRAM",
      "VERTEX_ARRAY_BINDING",
      "ARRAY_BUFFER_BINDING",
      "ACTIVE_TEXTURE",
      "TEXTURE_BINDING_2D",
      "SAMPLER_BINDING",
      "PIXEL_UNPACK_BUFFER_BINDING",
      "DRAW_FRAMEBUFFER_BINDING",
      "READ_FRAMEBUFFER_BINDING",
      "VIEWPORT",
      "SCISSOR_BOX",
      "COLOR_CLEAR_VALUE",
      "COLOR_WRITEMASK",
      "BLEND_SRC_RGB",
      "BLEND_SRC_ALPHA",
      "BLEND_DST_RGB",
      "BLEND_DST_ALPHA",
      "BLEND_EQUATION_RGB",
      "BLEND_EQUATION_ALPHA",
      "COLOR_ATTACHMENT0",
      "FRAMEBUFFER_COMPLETE",
      "R8",
      "MAX",
      "DEPTH_TEST_FUNC",
      "LESS",
      "LEQUAL",
      "DEPTH_BUFFER_BIT",
    ];
    constants.forEach((name, index) => {
      this[name] = 0x1000 + index;
    });
    this.TEXTURE0 = 0x84c0;
    this.TEXTURE1 = 0x84c1;
    this.TEXTURE2 = 0x84c2;

    const methods = [
      "bindFramebuffer",
      "drawBuffers",
      "readBuffer",
      "bindVertexArray",
      "disableVertexAttribArray",
      "enableVertexAttribArray",
      "vertexAttribDivisor",
      "vertexAttribPointer",
      "vertexAttrib1f",
      "vertexAttrib2f",
      "vertexAttrib3f",
      "vertexAttrib4f",
      "bindBuffer",
      "bufferData",
      "bufferSubData",
      "bindTransformFeedback",
      "activeTexture",
      "bindTexture",
      "bindSampler",
      "pixelStorei",
      "useProgram",
      "colorMask",
      "depthMask",
      "stencilMask",
      "disable",
      "enable",
      "blendEquationSeparate",
      "blendFuncSeparate",
      "blendFunc",
      "viewport",
      "scissor",
      "clearColor",
      "clear",
      "shaderSource",
      "compileShader",
      "attachShader",
      "linkProgram",
      "deleteShader",
      "texImage2D",
      "texSubImage2D",
      "texStorage2D",
      "texParameteri",
      "framebufferTexture2D",
      "depthFunc",
      "uniform1i",
      "uniform1f",
      "uniform1fv",
      "uniform2f",
      "uniform2i",
      "uniform3f",
      "uniform4f",
      "uniform4fv",
      "uniformMatrix4fv",
      "drawArrays",
      "drawArraysInstanced",
      "drawElements",
    ];
    for (const method of methods) {
      this[method] = (...args: any[]) => {
        this.calls.push({ name: method, args });
      };
    }
  }

  get drawingBufferWidth(): number {
    return this.canvas.width;
  }

  get drawingBufferHeight(): number {
    return this.canvas.height;
  }

  isContextLost(): boolean {
    return this.lost;
  }

  getParameter(pname: number): any {
    if (pname === this.MAX_VERTEX_ATTRIBS) return this.maxVertexAttribs;
    if (pname === this.MAX_TEXTURE_SIZE) return this.maxTextureSize;
    if (pname === this.VIEWPORT) return [0, 0, this.canvas.width, this.canvas.height];
    if (pname === this.SCISSOR_BOX) return [0, 0, this.canvas.width, this.canvas.height];
    if (pname === this.COLOR_CLEAR_VALUE) return [0, 0, 0, 0];
    if (pname === this.COLOR_WRITEMASK) return [true, true, true, true];
    if (pname === this.ACTIVE_TEXTURE) return this.TEXTURE0;
    return 0;
  }

  isEnabled(): boolean {
    return false;
  }

  createFramebuffer() {
    this.calls.push({ name: "createFramebuffer", args: [] });
    return { kind: "fbo", id: this.nextId++ };
  }

  deleteFramebuffer(fbo: any) {
    this.calls.push({ name: "deleteFramebuffer", args: [fbo] });
  }

  checkFramebufferStatus(): number {
    return this.FRAMEBUFFER_COMPLETE;
  }

  getExtension(name: string): any {
    if (name === "WEBGL_lose_context") {
      return {
        loseContext: () => {
          this.loseContextCalls++;
          this.calls.push({ name: "loseContext", args: [] });
        },
      };
    }
    return null;
  }

  createShader(type: number) {
    this.calls.push({ name: "createShader", args: [type] });
    return { kind: "shader", id: this.nextId++ };
  }

  createProgram() {
    this.createdPrograms++;
    this.calls.push({ name: "createProgram", args: [] });
    return { kind: "program", id: this.nextId++ };
  }

  deleteProgram(program: any) {
    this.deletedPrograms++;
    this.calls.push({ name: "deleteProgram", args: [program] });
  }

  createBuffer() {
    this.createdBuffers++;
    this.calls.push({ name: "createBuffer", args: [] });
    return { kind: "buffer", id: this.nextId++ };
  }

  deleteBuffer(buffer: any) {
    this.deletedBuffers++;
    this.calls.push({ name: "deleteBuffer", args: [buffer] });
  }

  createTexture() {
    this.createdTextures++;
    this.calls.push({ name: "createTexture", args: [] });
    return { kind: "texture", id: this.nextId++ };
  }

  deleteTexture(texture: any) {
    this.deletedTextures++;
    this.calls.push({ name: "deleteTexture", args: [texture] });
  }

  createVertexArray() {
    this.createdVaos++;
    this.calls.push({ name: "createVertexArray", args: [] });
    return { kind: "vao", id: this.nextId++ };
  }

  deleteVertexArray(vao: any) {
    this.deletedVaos++;
    this.calls.push({ name: "deleteVertexArray", args: [vao] });
  }

  getShaderParameter() {
    return true;
  }

  getProgramParameter() {
    return true;
  }

  getShaderInfoLog() {
    return null;
  }

  getProgramInfoLog() {
    return null;
  }

  getAttribLocation(_program: any, name: string) {
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = (hash + name.charCodeAt(i)) % 8;
    return hash;
  }

  getUniformLocation(_program: any, name: string) {
    return { name };
  }
}

export interface Fake2DBlitRecord {
  name: string;
  args: any[];
  globalCompositeOperation?: string;
  globalAlpha?: number;
  imageSmoothingEnabled?: boolean;
}

export function createRecording2DContext(sharedLog?: SharedGLCall[]) {
  const records: Fake2DBlitRecord[] = [];
  let savedDepth = 0;
  const state: any = {
    globalCompositeOperation: "source-over",
    globalAlpha: 1,
    imageSmoothingEnabled: true,
    transform: [1, 0, 0, 1, 0, 0],
  };
  const stack: any[] = [];
  const ctx: any = {
    get globalCompositeOperation() {
      return state.globalCompositeOperation;
    },
    set globalCompositeOperation(value: string) {
      state.globalCompositeOperation = value;
    },
    get globalAlpha() {
      return state.globalAlpha;
    },
    set globalAlpha(value: number) {
      state.globalAlpha = value;
    },
    get imageSmoothingEnabled() {
      return state.imageSmoothingEnabled;
    },
    set imageSmoothingEnabled(value: boolean) {
      state.imageSmoothingEnabled = value;
    },
    save() {
      savedDepth++;
      stack.push({ ...state });
      records.push({ name: "save", args: [] });
      sharedLog?.push({ name: "ctx2d.save", args: [] });
    },
    restore() {
      savedDepth--;
      Object.assign(state, stack.pop() ?? {});
      records.push({ name: "restore", args: [] });
      sharedLog?.push({ name: "ctx2d.restore", args: [] });
    },
    setTransform(...args: number[]) {
      state.transform = args;
      records.push({ name: "setTransform", args });
      sharedLog?.push({ name: "ctx2d.setTransform", args });
    },
    drawImage(...args: any[]) {
      records.push({
        name: "drawImage",
        args,
        globalCompositeOperation: state.globalCompositeOperation,
        globalAlpha: state.globalAlpha,
        imageSmoothingEnabled: state.imageSmoothingEnabled,
      });
      sharedLog?.push({ name: "ctx2d.drawImage", args });
    },
    clearRect(...args: number[]) {
      records.push({ name: "clearRect", args });
      sharedLog?.push({ name: "ctx2d.clearRect", args });
    },
  };
  return {
    ctx: ctx as CanvasRenderingContext2D,
    records,
    getSavedDepth: () => savedDepth,
    state,
  };
}

export interface FakeCanvasOptions {
  width?: number;
  height?: number;
  webgl2?: "fake" | "null" | "throw";
  sharedLog?: SharedGLCall[];
  maxVertexAttribs?: number | undefined;
}

export function createFakeWebGLCanvas(options: FakeCanvasOptions = {}) {
  const listeners = new Map<string, Set<EventListener>>();
  const getContextCalls: Array<{ kind: string; attrs: any }> = [];
  const resizeLog: Array<{ prop: "width" | "height"; value: number }> = [];
  let width = options.width ?? 300;
  let height = options.height ?? 150;
  const ctx2d = createRecording2DContext(options.sharedLog);
  let gl: FakeSharedWebGL2 | null = null;

  const canvas: any = {
    tagName: "CANVAS",
    style: { cssText: "" },
    get width() {
      return width;
    },
    set width(value: number) {
      width = value;
      resizeLog.push({ prop: "width", value });
      options.sharedLog?.push({ name: "canvas.width", args: [value] });
    },
    get height() {
      return height;
    },
    set height(value: number) {
      height = value;
      resizeLog.push({ prop: "height", value });
      options.sharedLog?.push({ name: "canvas.height", args: [value] });
    },
    getContext(kind: string, attrs?: any) {
      getContextCalls.push({ kind, attrs });
      if (kind === "webgl2") {
        if (options.webgl2 === "throw") throw new Error("Simulated WebGL2 failure");
        if (options.webgl2 === "null") return null;
        if (!gl) {
          gl = new FakeSharedWebGL2(canvas, options.sharedLog);
          if ("maxVertexAttribs" in options) gl.maxVertexAttribs = options.maxVertexAttribs;
        }
        return gl;
      }
      if (kind === "2d") return ctx2d.ctx;
      return null;
    },
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: Event) {
      for (const fn of [...(listeners.get(event.type) ?? [])]) {
        fn(event);
      }
      return !event.defaultPrevented;
    },
  };

  return {
    canvas: canvas as HTMLCanvasElement,
    getGL: () => gl,
    ctx2d,
    listeners,
    getContextCalls,
    resizeLog,
  };
}

export interface SharedChartDocumentOptions {
  dpr?: number;
  allowDataCanvasWebGL2?: boolean;
  sharedLog?: SharedGLCall[];
}

/** Wraps chartDocument(t) to add EventTarget.dispatchEvent, toDataURL, and WebGL2 call tracking. */
export function sharedChartDocument(
  t: TestContext,
  options: SharedChartDocumentOptions = {},
) {
  const dom = chartDocument(t);
  if (options.dpr !== undefined) {
    Object.defineProperty(globalThis, "devicePixelRatio", {
      value: options.dpr,
      writable: true,
      configurable: true,
    });
  }
  const webgl2Calls: Array<{ canvas: any; attrs: any }> = [];
  const doc = globalThis.document as any;
  const originalCreateElement = doc.createElement.bind(doc);

  const enhance = (node: any, tag: string) => {
    node.dispatchEvent = (event: Event) => {
      for (const fn of [...(node.listeners.get(event.type) ?? [])]) {
        fn(event);
      }
      return !event.defaultPrevented;
    };
    if (tag === "div") {
      node.getBoundingClientRect = function () {
        const w = this._explicitWidth ?? this.parentElement?._explicitWidth ?? this.clientWidth;
        const h = this._explicitHeight ?? this.parentElement?._explicitHeight ?? this.clientHeight;
        return { left: 10, top: 20, width: w, height: h };
      };
    }
    if (tag === "canvas") {
      node.toDataURL = (type = "image/png") =>
        `data:${type};base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=`;
      const baseGetContext = node.getContext.bind(node);
      let ownGL: FakeSharedWebGL2 | null = null;
      let wrapped2d: any = null;
      node.getContextCalls = [] as Array<{ kind: string; attrs: any }>;
      node.getContext = (kind: string, attrs?: any) => {
        node.getContextCalls.push({ kind, attrs });
        if (kind === "webgl2") {
          webgl2Calls.push({ canvas: node, attrs });
          if (options.allowDataCanvasWebGL2) {
            if (!ownGL) ownGL = new FakeSharedWebGL2(node, options.sharedLog);
            return ownGL;
          }
          return null;
        }
        const ctx = baseGetContext(kind);
        if (ctx && kind === "2d" && options.sharedLog) {
          if (!wrapped2d) {
            wrapped2d = new Proxy(ctx, {
              get(target, prop, receiver) {
                if (prop === "drawImage") {
                  return (...args: any[]) => {
                    options.sharedLog!.push({ name: "ctx2d.drawImage", args });
                    return target.drawImage(...args);
                  };
                }
                return Reflect.get(target, prop, receiver);
              },
            });
          }
          return wrapped2d;
        }
        return ctx;
      };
    }
    return node;
  };

  doc.createElement = (tag = "div") => {
    const node = originalCreateElement(tag);
    return enhance(node, tag);
  };

  const makeContainer = (width: number, height: number) => {
    const el = doc.createElement("div");
    el.clientWidth = width;
    el.clientHeight = height;
    el._explicitWidth = width;
    el._explicitHeight = height;
    dom.body.append(el);
    return el as HTMLDivElement;
  };

  return {
    ...dom,
    webgl2Calls,
    makeContainer,
  };
}

