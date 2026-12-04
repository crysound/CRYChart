import test from "node:test";
import assert from "node:assert/strict";
import { SharedWebGLContext } from "../src/index.js";
import { sharedContextCore } from "../src/shared-webgl-context.js";
import { apiTest } from "./helpers/api-test.js";
import {
  createFakeWebGLCanvas,
  createRecording2DContext,
  type SharedGLCall,
} from "./helpers/fake-shared-webgl.js";

function withMockDocument(t: test.TestContext, createCanvas: () => HTMLCanvasElement | undefined) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "document");
  const mockDoc = createCanvas
    ? {
        createElement(tag: string) {
          if (tag === "canvas") return createCanvas();
          throw new Error(`Unexpected tag ${tag}`);
        },
      }
    : undefined;
  Object.defineProperty(globalThis, "document", {
    value: mockDoc,
    writable: true,
    configurable: true,
  });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, "document", prev);
    else Reflect.deleteProperty(globalThis, "document");
  });
}

apiTest(
  "SharedWebGLContext acquires WebGL2 lazily once with exact context attributes",
  ["SharedWebGLContext.constructor", "SharedWebGLContext.isAvailable", "SharedWebGLContext.getStats"],
  () => {
    const fake = createFakeWebGLCanvas();
    const ctx = new SharedWebGLContext({ canvas: fake.canvas });
    assert.equal(fake.getContextCalls.length, 0);
    assert.equal(ctx.getStats().available, false);
    assert.equal(ctx.getStats().backingWidth, 0);
    assert.equal(ctx.getStats().backingHeight, 0);

    assert.equal(ctx.isAvailable(), true);
    assert.equal(fake.getContextCalls.length, 1);
    assert.equal(ctx.isAvailable(), true);
    assert.equal(ctx.isAvailable(), true);
    assert.equal(ctx.isAvailable(), true);
    assert.equal(fake.getContextCalls.length, 1);
    assert.equal(fake.getContextCalls[0]!.kind, "webgl2");
    assert.deepEqual(fake.getContextCalls[0]!.attrs, {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
    });

    const msaaFake = createFakeWebGLCanvas();
    const msaaCtx = new SharedWebGLContext({ canvas: msaaFake.canvas, antialias: true, cullOffscreen: false });
    assert.equal(msaaCtx.isAvailable(), true);
    assert.equal(msaaFake.getContextCalls[0]!.attrs.antialias, true);
    assert.equal(sharedContextCore(msaaCtx).cullOffscreen, false);

    ctx.dispose();
    msaaCtx.dispose();
  },
);

apiTest(
  "SharedWebGLContext handles unavailable WebGL2, throwing getContext, and missing document",
  ["SharedWebGLContext.isAvailable", "SharedWebGLContext.getStats"],
  (t) => {
    const nullFake = createFakeWebGLCanvas({ webgl2: "null" });
    const nullCtx = new SharedWebGLContext({ canvas: nullFake.canvas });
    assert.equal(nullCtx.isAvailable(), false);
    assert.equal(sharedContextCore(nullCtx).beginChartDraw(320, 240), false);
    assert.equal(nullCtx.getStats().available, false);
    assert.equal(nullFake.getContextCalls.length, 1);
    assert.equal(nullCtx.isAvailable(), false);
    assert.equal(nullFake.getContextCalls.length, 1);
    nullCtx.dispose();

    const throwFake = createFakeWebGLCanvas({ webgl2: "throw" });
    const throwCtx = new SharedWebGLContext({ canvas: throwFake.canvas });
    assert.equal(throwCtx.isAvailable(), false);
    assert.equal(sharedContextCore(throwCtx).beginChartDraw(320, 240), false);
    assert.equal(throwCtx.getStats().available, false);
    throwCtx.dispose();

    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    Reflect.deleteProperty(globalThis, "document");
    t.after(() => {
      if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
    });
    const noDocCtx = new SharedWebGLContext();
    assert.equal(noDocCtx.isAvailable(), false);
    assert.equal(sharedContextCore(noDocCtx).beginChartDraw(100, 100), false);
    assert.equal(noDocCtx.getStats().available, false);
    assert.equal(noDocCtx.getStats().backingWidth, 0);
    noDocCtx.dispose();
  },
);

test("SharedWebGLContext grows backing canvas on high-water-mark without shrinking and blits exact sub-rect", () => {
  const fake = createFakeWebGLCanvas({ width: 300, height: 150 });
  const target = createRecording2DContext();
  const ctx = new SharedWebGLContext({ canvas: fake.canvas });
  const core = sharedContextCore(ctx);

  // 300x200 grows height once (300x150 -> 300x200).
  assert.equal(core.beginChartDraw(300, 200), true);
  core.present(target.ctx, 300, 200);
  // Same size: no resize.
  assert.equal(core.beginChartDraw(300, 200), true);
  // 400x100 grows width to 400 while keeping high-water height 200 (300x200 -> 400x200).
  assert.equal(core.beginChartDraw(400, 100), true);
  core.present(target.ctx, 400, 100);
  assert.equal(ctx.getStats().backingResizes, 2);
  assert.equal(fake.canvas.width, 400);
  assert.equal(fake.canvas.height, 200);
  assert.equal(ctx.getStats().backingWidth, 400);
  assert.equal(ctx.getStats().backingHeight, 200);

  // Smaller draws (including clamped 0x0 -> 1x1) do not shrink or reallocate the backing canvas.
  assert.equal(core.beginChartDraw(0, 0), true);
  core.present(target.ctx, 0, 0);
  assert.equal(fake.canvas.width, 400);
  assert.equal(fake.canvas.height, 200);
  assert.equal(ctx.getStats().backingResizes, 2);

  const blits = target.records.filter((r) => r.name === "drawImage");
  assert.equal(blits.length, 3);
  // Exact match uses 3-arg drawImage; sub-rect uses 9-arg top-left copy.
  assert.deepEqual(blits[0]!.args, [fake.canvas, 0, 0]);
  assert.deepEqual(blits[1]!.args, [fake.canvas, 0, 0, 400, 100, 0, 0, 400, 100]);
  assert.deepEqual(blits[2]!.args, [fake.canvas, 0, 0, 1, 1, 0, 0, 1, 1]);
  ctx.dispose();
});

test("SharedWebGLContext resets complete WebGL2 baseline before each chart draw and ends on TEXTURE0", () => {
  const fake = createFakeWebGLCanvas({ maxVertexAttribs: 4 });
  const ctx = new SharedWebGLContext({ canvas: fake.canvas });
  const core = sharedContextCore(ctx);
  const gl = core.acquire() as any;
  assert.ok(gl);

  // Dirty state before beginChartDraw.
  gl.enable(gl.DEPTH_TEST);
  gl.blendFunc(gl.ONE, gl.ONE);
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, { kind: "dirty-tex" });
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, { kind: "dirty-pbo" });
  gl.calls.length = 0;

  assert.equal(core.beginChartDraw(320, 180), true);

  const hasCall = (name: string, expectedArgs: any[]) =>
    gl.calls.some(
      (call: SharedGLCall) =>
        call.name === name &&
        call.args.length === expectedArgs.length &&
        call.args.every((arg, i) =>
          Array.isArray(expectedArgs[i])
            ? Array.isArray(arg) &&
              arg.length === expectedArgs[i].length &&
              arg.every((v: any, j: number) => v === expectedArgs[i][j])
            : arg === expectedArgs[i],
        ),
    );

  assert.ok(hasCall("bindFramebuffer", [gl.DRAW_FRAMEBUFFER, null]));
  assert.ok(hasCall("bindFramebuffer", [gl.READ_FRAMEBUFFER, null]));
  assert.ok(hasCall("drawBuffers", [[gl.BACK]]));
  assert.ok(hasCall("readBuffer", [gl.BACK]));
  assert.ok(hasCall("bindVertexArray", [null]));
  for (let i = 0; i < 4; i++) {
    assert.ok(hasCall("disableVertexAttribArray", [i]));
    assert.ok(hasCall("vertexAttribDivisor", [i, 0]));
  }
  for (const target of [
    gl.ARRAY_BUFFER,
    gl.ELEMENT_ARRAY_BUFFER,
    gl.PIXEL_UNPACK_BUFFER,
    gl.PIXEL_PACK_BUFFER,
    gl.COPY_READ_BUFFER,
    gl.COPY_WRITE_BUFFER,
    gl.UNIFORM_BUFFER,
  ]) {
    assert.ok(hasCall("bindBuffer", [target, null]));
  }
  assert.ok(hasCall("bindTransformFeedback", [gl.TRANSFORM_FEEDBACK, null]));
  for (const unit of [2, 1, 0]) {
    assert.ok(hasCall("activeTexture", [gl.TEXTURE0 + unit]));
    assert.ok(hasCall("bindSampler", [unit, null]));
  }
  const activeTexCalls = gl.calls.filter((call: SharedGLCall) => call.name === "activeTexture");
  assert.deepEqual(
    activeTexCalls.map((call: SharedGLCall) => call.args[0]),
    [gl.TEXTURE0 + 2, gl.TEXTURE0 + 1, gl.TEXTURE0],
  );
  assert.equal(activeTexCalls.at(-1)!.args[0], gl.TEXTURE0);

  assert.ok(hasCall("pixelStorei", [gl.UNPACK_ALIGNMENT, 4]));
  assert.ok(hasCall("pixelStorei", [gl.PACK_ALIGNMENT, 4]));
  assert.ok(hasCall("pixelStorei", [gl.UNPACK_ROW_LENGTH, 0]));
  assert.ok(hasCall("pixelStorei", [gl.UNPACK_SKIP_ROWS, 0]));
  assert.ok(hasCall("pixelStorei", [gl.UNPACK_SKIP_PIXELS, 0]));
  assert.ok(hasCall("pixelStorei", [gl.UNPACK_IMAGE_HEIGHT, 0]));
  assert.ok(hasCall("pixelStorei", [gl.UNPACK_SKIP_IMAGES, 0]));
  assert.ok(hasCall("pixelStorei", [gl.UNPACK_FLIP_Y_WEBGL, false]));
  assert.ok(hasCall("pixelStorei", [gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false]));
  assert.ok(hasCall("useProgram", [null]));
  assert.ok(hasCall("colorMask", [true, true, true, true]));
  assert.ok(hasCall("depthMask", [true]));
  assert.ok(hasCall("stencilMask", [0xff]));
  for (const cap of [
    gl.DEPTH_TEST,
    gl.STENCIL_TEST,
    gl.CULL_FACE,
    gl.RASTERIZER_DISCARD,
    gl.SAMPLE_ALPHA_TO_COVERAGE,
    gl.SAMPLE_COVERAGE,
    gl.SCISSOR_TEST,
    gl.POLYGON_OFFSET_FILL,
  ]) {
    assert.ok(hasCall("disable", [cap]));
  }
  assert.ok(hasCall("enable", [gl.BLEND]));
  assert.ok(hasCall("enable", [gl.DITHER]));
  assert.ok(hasCall("blendEquationSeparate", [gl.FUNC_ADD, gl.FUNC_ADD]));
  assert.ok(hasCall("blendFuncSeparate", [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]));
  assert.ok(hasCall("viewport", [0, 0, 320, 180]));
  assert.ok(hasCall("scissor", [0, 0, 320, 180]));
  assert.ok(hasCall("clearColor", [0, 0, 0, 0]));
  assert.ok(hasCall("clear", [gl.COLOR_BUFFER_BIT]));

  ctx.dispose();

  // Also cover non-positive / undefined MAX_VERTEX_ATTRIBS safely.
  const zeroAttribFake = createFakeWebGLCanvas({ maxVertexAttribs: undefined });
  const zeroAttribCtx = new SharedWebGLContext({ canvas: zeroAttribFake.canvas });
  assert.equal(sharedContextCore(zeroAttribCtx).beginChartDraw(100, 100), true);
  zeroAttribCtx.dispose();
});

test("SharedWebGLContext presents synchronously after drawArrays with copy composite mode", () => {
  const sharedLog: SharedGLCall[] = [];
  const fake = createFakeWebGLCanvas({ sharedLog });
  const target2d = createRecording2DContext(sharedLog);
  const ctx = new SharedWebGLContext({ canvas: fake.canvas });
  const core = sharedContextCore(ctx);

  assert.equal(core.beginChartDraw(320, 200), true);
  const gl = fake.getGL()!;
  gl.drawArrays(gl.TRIANGLES, 0, 6);
  core.present(target2d.ctx, 320, 200);

  const drawArraysIndex = sharedLog.findIndex((entry) => entry.name === "drawArrays");
  const drawImageIndex = sharedLog.findIndex((entry) => entry.name === "ctx2d.drawImage");
  assert.ok(drawArraysIndex >= 0 && drawImageIndex > drawArraysIndex);

  const blit = target2d.records.find((entry) => entry.name === "drawImage");
  assert.ok(blit);
  assert.deepEqual(blit.args, [fake.canvas, 0, 0]);
  assert.equal(blit.globalCompositeOperation, "copy");
  assert.equal(blit.globalAlpha, 1);
  assert.equal(blit.imageSmoothingEnabled, false);
  assert.equal(target2d.records.at(-1)!.name, "restore");
  assert.equal(target2d.getSavedDepth(), 0);
  assert.equal(ctx.getStats().blits, 1);
  assert.equal(ctx.getStats().chartDraws, 1);
  ctx.dispose();
});

test("SharedWebGLContext present guards skip drawImage on invalid state, dimension mismatch, or null ctx", () => {
  const fake = createFakeWebGLCanvas();
  const target2d = createRecording2DContext();
  const ctx = new SharedWebGLContext({ canvas: fake.canvas });
  const core = sharedContextCore(ctx);

  // Present without begin.
  core.present(target2d.ctx, 300, 150);
  assert.equal(target2d.records.length, 0);
  assert.equal(ctx.getStats().blits, 0);

  // Dimension mismatch.
  assert.equal(core.beginChartDraw(300, 200), true);
  core.present(target2d.ctx, 301, 200);
  assert.equal(target2d.records.length, 0);
  assert.equal(ctx.getStats().blits, 0);

  // Null 2D context.
  assert.equal(core.beginChartDraw(300, 200), true);
  core.present(null, 300, 200);
  assert.equal(ctx.getStats().blits, 0);

  // Stale pendingPresent cleared when next beginChartDraw returns false.
  assert.equal(core.beginChartDraw(300, 200), true);
  fake.getGL()!.lost = true;
  assert.equal(core.beginChartDraw(300, 200), false);
  core.present(target2d.ctx, 300, 200);
  assert.equal(target2d.records.length, 0);
  assert.equal(ctx.getStats().blits, 0);

  ctx.dispose();
});

test("SharedWebGLContext tracks webglcontextlost and webglcontextrestored events", () => {
  const fake = createFakeWebGLCanvas();
  const ctx = new SharedWebGLContext({ canvas: fake.canvas });
  const core = sharedContextCore(ctx);
  assert.equal(ctx.isAvailable(), true);

  const lostEvent = new Event("webglcontextlost", { cancelable: true });
  fake.getGL()!.lost = true;
  fake.canvas.dispatchEvent(lostEvent);
  assert.equal(lostEvent.defaultPrevented, true);
  assert.equal(ctx.getStats().contextLosses, 1);
  assert.equal(ctx.getStats().available, false);
  assert.equal(core.beginChartDraw(300, 200), false);

  fake.getGL()!.lost = false;
  fake.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(ctx.getStats().contextRestores, 1);
  assert.equal(ctx.getStats().available, true);
  assert.equal(core.beginChartDraw(300, 200), true);

  ctx.dispose();
});

apiTest(
  "SharedWebGLContext dispose releases internal canvas, rejects further registration, and is idempotent",
  [
    "SharedWebGLContext.constructor",
    "SharedWebGLContext.isDisposed",
    "SharedWebGLContext.getChartCount",
    "SharedWebGLContext.dispose",
  ],
  (t) => {
    const internalFake = createFakeWebGLCanvas({ width: 512, height: 256 });
    withMockDocument(t, () => internalFake.canvas);

    const ctx = new SharedWebGLContext();
    const core = sharedContextCore(ctx);
    const client = { root: {} as HTMLElement };
    core.register(client);
    core.register(client); // idempotent
    assert.equal(ctx.getChartCount(), 1);
    assert.equal(ctx.isAvailable(), true);
    assert.equal(ctx.isDisposed(), false);

    ctx.dispose();
    assert.equal(ctx.isDisposed(), true);
    assert.equal(ctx.getChartCount(), 0);
    assert.equal(internalFake.getGL()!.loseContextCalls, 1);
    assert.equal(internalFake.canvas.width, 1);
    assert.equal(internalFake.canvas.height, 1);
    assert.equal(internalFake.listeners.get("webglcontextlost")?.size ?? 0, 0);
    assert.equal(internalFake.listeners.get("webglcontextrestored")?.size ?? 0, 0);
    assert.equal(core.acquire(), null);
    assert.throws(() => core.register(client), /disposed/i);
    assert.doesNotThrow(() => core.unregister(client));
    assert.doesNotThrow(() => ctx.dispose());

    // Internal canvas disposed before acquire() should still shrink without throwing.
    const unusedFake = createFakeWebGLCanvas({ width: 400, height: 300 });
    withMockDocument(t, () => unusedFake.canvas);
    const unusedCtx = new SharedWebGLContext();
    unusedCtx.dispose();
    assert.equal(unusedFake.canvas.width, 1);
    assert.equal(unusedFake.canvas.height, 1);
  },
);

test("SharedWebGLContext dispose preserves externally owned canvas and enforces exclusive active binding", () => {
  const externalFake = createFakeWebGLCanvas({ width: 640, height: 360 });
  const ctx = new SharedWebGLContext({ canvas: externalFake.canvas });
  assert.equal(ctx.isAvailable(), true);
  assert.throws(
    () => new SharedWebGLContext({ canvas: externalFake.canvas }),
    /already bound to an active SharedWebGLContext/i,
  );

  ctx.dispose();
  assert.equal(externalFake.getGL()!.loseContextCalls, 0);
  assert.equal(externalFake.canvas.width, 640);
  assert.equal(externalFake.canvas.height, 360);
  assert.equal(externalFake.listeners.get("webglcontextlost")?.size ?? 0, 0);
  assert.equal(externalFake.listeners.get("webglcontextrestored")?.size ?? 0, 0);

  // After dispose(), the same external canvas can be bound again and acquire() succeeds.
  const reused = new SharedWebGLContext({ canvas: externalFake.canvas });
  assert.equal(reused.isAvailable(), true);
  assert.equal(sharedContextCore(reused).acquire(), externalFake.getGL());
  reused.dispose();
});

test("SharedWebGLContext validates constructor options and internal core lookup", () => {
  assert.throws(() => new SharedWebGLContext(5 as any), TypeError);
  assert.throws(() => new SharedWebGLContext(null as any), TypeError);
  assert.throws(() => new SharedWebGLContext({ canvas: {} as any }), TypeError);
  assert.throws(() => new SharedWebGLContext({ canvas: null as any }), TypeError);
  assert.throws(() => sharedContextCore({} as any), TypeError);
});

apiTest(
  "SharedWebGLContext.getStats returns the exact documented key set",
  ["SharedWebGLContext.getStats"],
  () => {
    const fake = createFakeWebGLCanvas();
    const ctx = new SharedWebGLContext({ canvas: fake.canvas });
    const stats = ctx.getStats();
    assert.deepEqual(Object.keys(stats).sort(), [
      "available",
      "backingHeight",
      "backingResizes",
      "backingWidth",
      "blits",
      "chartDraws",
      "contextLosses",
      "contextRestores",
      "disposed",
      "offscreenCharts",
      "registeredCharts",
    ]);
    ctx.dispose();
  },
);
