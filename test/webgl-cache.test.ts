import assert from "node:assert/strict";
import { test } from "node:test";
import { createCurlSheet, type CanvasLike, type WebGLFoldOptions } from "../src/webgl.ts";
import type { PageRef } from "../src/model.ts";
import type { Shading, SheetFrame } from "../src/sheet.ts";

/** A plain object standing in for a canvas/image source in the mock GL. */
function fakeImage(sheet: number): TexImageSource {
  return { sheet, width: 8, height: 8 } as unknown as TexImageSource;
}

/* ------------------------------------------------------- mock WebGL + DOM */

const GL_ENUM = {
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892,
  ELEMENT_ARRAY_BUFFER: 0x8893,
  STATIC_DRAW: 0x88e4,
  TEXTURE_2D: 0xde1,
  TEXTURE0: 0x84c0,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  UNSIGNED_SHORT: 0x1403,
  UNSIGNED_INT: 0x1405,
  TRIANGLES: 0x0004,
  LINEAR: 0x2601,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  CLAMP_TO_EDGE: 0x812f,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  DEPTH_TEST: 0x0b71,
  LEQUAL: 0x0203,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  FLOAT: 0x1406,
} as const;

interface Handle {
  id: number;
  kind: "texture" | "shader" | "program" | "buffer";
  deleted: boolean;
}

/**
 * A recording mock of a WebGL1 context: just enough of the surface the curl
 * sheet uses, with every GL object given a traceable handle so tests can prove
 * textures are deleted, recreated, and never used after destruction.
 */
function mockGL() {
  let nextId = 1;
  const make = (kind: Handle["kind"]): Handle & object => ({ id: nextId++, kind, deleted: false });
  const calls: { name: string; args: unknown[] }[] = [];
  const uniforms = new Map<string, unknown>();
  const textures = new Map<number, { source: unknown }>();
  const extensions = new Map<string, object>();
  let contextLost = false;
  let boundTexture: Handle | null = null;

  const gl = {
    isContextLost: () => contextLost,
    ...GL_ENUM,

    createShader: () => make("shader"),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => null,
    deleteShader: (shader: Handle) => {
      shader.deleted = true;
    },

    createProgram: () => make("program"),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => null,
    useProgram: () => {},
    deleteProgram: (program: Handle) => {
      program.deleted = true;
    },
    getUniformLocation: (_program: unknown, name: string) => ({ name }),
    getAttribLocation: () => 0,

    createBuffer: () => make("buffer"),
    bindBuffer: () => {},
    bufferData: () => {},
    deleteBuffer: (buffer: Handle) => {
      buffer.deleted = true;
    },

    createTexture: () => {
      const texture = make("texture");
      textures.set(texture.id, { source: null });
      return texture;
    },
    bindTexture: (_target: number, texture: Handle | null) => {
      boundTexture = texture;
    },
    texImage2D: (target: number, level: number, internal: number, format: number, type: number, source: unknown) => {
      calls.push({ name: "texImage2D", args: [target, level, internal, format, type, source] });
      if (boundTexture) textures.set(boundTexture.id, { source });
    },
    texParameteri: () => {},
    deleteTexture: (texture: Handle) => {
      texture.deleted = true;
      textures.delete(texture.id);
    },
    activeTexture: () => {},

    pixelStorei: () => {},
    enable: () => {},
    depthFunc: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    drawElements: () => {
      calls.push({ name: "drawElements", args: [] });
    },
    getExtension: (name: string) => extensions.get(name) ?? null,

    uniform1i: (location: { name: string }, value: unknown) => uniforms.set(location.name, value),
    uniform1f: (location: { name: string }, value: unknown) => uniforms.set(location.name, value),
    uniform2f: (location: { name: string }, a: unknown, b: unknown) => uniforms.set(location.name, [a, b]),
    uniform3f: (location: { name: string }, a: unknown, b: unknown, c: unknown) =>
      uniforms.set(location.name, [a, b, c]),
    uniform4f: (location: { name: string }, a: unknown, b: unknown, c: unknown, d: unknown) =>
      uniforms.set(location.name, [a, b, c, d]),
  };

  const lose = {
    loseContext: () => {
      contextLost = true;
      // A real driver reclaims every GL object when the context goes away.
      for (const id of [...textures.keys()]) textures.delete(id);
      canvas.listeners.get("webglcontextlost")?.(new Event("webglcontextlost", { cancelable: true }));
    },
    restoreContext: () => {
      contextLost = false;
      canvas.listeners.get("webglcontextrestored")?.(new Event("webglcontextrestored"));
    },
  };
  extensions.set("WEBGL_lose_context", lose);

  const canvas = makeCanvas();
  return {
    gl: gl as unknown as WebGLRenderingContext,
    uniforms: uniforms as Map<string, unknown>,
    calls,
    textures,
    extensions,
    canvas,
    lose,
  };
}

type Listener = (event: Event) => void;
type TestCanvas = CanvasLike & { listeners: Map<string, Listener> };

function makeCanvas(): TestCanvas {
  const listeners = new Map<string, Listener>();
  return {
    width: 300,
    height: 150,
    style: {} as CSSStyleDeclaration,
    className: "",
    addEventListener(type: "webglcontextlost" | "webglcontextrestored", listener: Listener) {
      listeners.set(type, listener);
    },
    removeEventListener() {},
    getContext: () => null,
    // Test access to the registered context-loss handlers.
    listeners,
  };
}

/** A minimal document: element factory plus a 2D canvas for colour parsing. */
function mockDoc() {
  const styleStore = new Map<string, string>();
  const element = (tag: string) => ({
    tagName: tag.toUpperCase(),
    className: "",
    style: {} as Record<string, string>,
    setAttribute() {},
    append() {},
    remove() {},
  });
  const doc = {
    createElement: (tag: string) => {
      if (tag === "canvas") {
        return {
          ...makeCanvas(),
          getContext: (kind: string) => {
            if (kind !== "2d") return null;
            return {
              fillStyle: "",
              fillRect: () => {},
              getImageData: () => ({ data: [251, 248, 241, 255] }),
            };
          },
        };
      }
      return element(tag);
    },
    defaultView: {
      devicePixelRatio: 1,
      getComputedStyle: () => ({
        getPropertyValue: (name: string) => styleStore.get(name) ?? "",
      }),
    },
  };
  return doc as unknown as Document;
}

/* ------------------------------------------------------------------ setup */

const shading: Shading = { shadow: 0.4, gutter: 0.5, lift: 20 };
const frame: SheetFrame = { spine: "left", width: 400, height: 600, progress: 0.4, grabY: 150, lift: 60 };
const front = (sheet: number): PageRef => ({ kind: "front", sheet });
const back = (sheet: number): PageRef => ({ kind: "back", sheet });
const key = (sheet: number) => `front:${sheet}`;

/** A deferred source whose settlement the test controls. */
function deferred(): {
  promise: Promise<TexImageSource>;
  resolve: (source: TexImageSource) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (source: TexImageSource) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<TexImageSource>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface Harness {
  sheet: ReturnType<typeof createCurlSheet>;
  gl: ReturnType<typeof mockGL>;
}

function makeSheet(texture: WebGLFoldOptions["texture"], cache = 12): Harness {
  const gl = mockGL();
  const sheet = createCurlSheet(mockDoc(), shading, { texture, cache }, gl.gl, gl.canvas);
  return { sheet, gl };
}

const flush = () => new Promise((resolve) => Promise.resolve().then(resolve));

/* ------------------------------------------------------------------- tests */

test("an asynchronous image that arrives after the page changed is discarded, not cached", async () => {
  // Both faces of the turning leaf ask for sheet 0's image; they share one
  // controllable promise so neither call is left hanging.
  const old = deferred();
  const { sheet, gl } = makeSheet((page) => {
    if (page.kind !== "cover" && page.sheet === 0) return old.promise;
    return fakeImage(page.kind === "cover" ? 0 : page.sheet);
  });

  sheet.setFaces(front(0), back(0), "left");
  assert.equal(sheet._cacheSnapshot().some((entry) => entry.key === key(0) && entry.pending), true);

  // Turn on before the first image resolves: page 0 leaves both faces.
  sheet.setFaces(front(1), back(1), "left");
  old.resolve(fakeImage(0));
  await flush();

  // Its late result must not have created a texture or taken a cache slot.
  const snapshot = sheet._cacheSnapshot();
  assert.equal(snapshot.some((entry) => entry.key === key(0)), false, "stale page left no cache entry");
  // The current turn's front and back are two distinct page keys, each uploaded once.
  assert.equal(gl.textures.size, 2, "only the two current faces hold textures");
  assert.deepEqual(
    [...gl.textures.values()].map((entry) => (entry.source as { sheet: number }).sheet).sort(),
    [1, 1],
  );

  sheet.destroy();
});

test("an asynchronous image for a still-current face is uploaded when it resolves", async () => {
  const pending = deferred();
  const { sheet, gl } = makeSheet(() => pending.promise);

  sheet.setFaces(front(2), back(2), "left");
  assert.equal(gl.textures.size, 0, "nothing uploaded before the promise settles");
  assert.equal(sheet._cacheSnapshot().every((entry) => entry.pending), true);

  pending.resolve(fakeImage(2));
  await flush();

  const entry = sheet._cacheSnapshot().find((item) => item.key === key(2));
  assert.ok(entry?.hasTexture, "the resolved image becomes a texture");
  assert.equal(entry?.pending, false);
  assert.equal(gl.textures.size, 2, "both faces uploaded");

  sheet.destroy();
});

test("eviction keeps the two current faces and deletes evicted textures", () => {
  const { sheet, gl } = makeSheet((page) => fakeImage((page as { sheet: number }).sheet), 3);

  // Move through the book, each turn carrying a distinct front and back face,
  // then settle on sheets 8 (resting) and 9 (turned).
  for (let sheetNumber = 1; sheetNumber <= 9; sheetNumber += 1) {
    sheet.setFaces(front(sheetNumber - 1), back(sheetNumber), "left");
  }

  const snapshot = sheet._cacheSnapshot();
  assert.equal(snapshot.length, 3, "the cache never grows past its limit");
  const current = snapshot.filter((entry) => entry.key === "front:8" || entry.key === "back:9");
  assert.equal(current.length, 2, "both current faces are retained");
  assert.ok(current.every((entry) => entry.hasTexture), "the retained faces keep their textures");

  const liveTextureIds = new Set([...gl.textures.keys()]);
  for (const entry of snapshot) {
    if (entry.hasTexture) assert.ok(liveTextureIds.has((entry.token as Handle).id), "no handle to a deleted texture");
  }
  // Exactly three textures remain on the context; every evicted one was deleted.
  assert.equal(gl.textures.size, 3);
  sheet.destroy();
  assert.equal(gl.textures.size, 0, "destroy frees every remaining texture");
});

test("a face that becomes current again after eviction is fetched afresh", () => {
  const { sheet, gl } = makeSheet((page) => fakeImage((page as { sheet: number }).sheet), 4);

  sheet.setFaces(front(0), back(0), "left");
  const first = sheet._cacheSnapshot().find((entry) => entry.key === key(0))!.token as Handle;
  assert.equal(first.deleted, false);

  // Distinct faces push sheet 0 out of a four-entry cache altogether.
  sheet.setFaces(front(1), back(2), "left");
  sheet.setFaces(front(3), back(4), "left");
  assert.equal(sheet._cacheSnapshot().some((entry) => entry.key === key(0)), false);
  assert.equal(first.deleted, true, "the evicted texture was deleted");

  sheet.setFaces(front(0), back(0), "left");
  const again = sheet._cacheSnapshot().find((entry) => entry.key === key(0))!.token as Handle;
  assert.notEqual(again.id, first.id, "a brand-new texture is uploaded");
  assert.equal(gl.textures.has(again.id), true);

  sheet.destroy();
});

test("after the context is lost and restored, the program and current faces are rebuilt", async () => {
  // Synchronous sources first: prove the steady-state cache, then the loss.
  const { sheet, gl } = makeSheet((page) => fakeImage((page as { sheet: number }).sheet));

  sheet.setFaces(front(4), back(4), "left");
  const before = sheet._cacheSnapshot();
  assert.equal(before.length, 2);
  const oldTextures = before.map((entry) => entry.token as Handle);
  assert.ok(oldTextures.every((handle) => !handle.deleted));

  gl.lose.loseContext();
  assert.equal(sheet._lost, true);
  assert.equal(sheet._cacheSnapshot().every((entry) => entry.pending), true, "entries wait for the restore");
  assert.ok(sheet._cacheSnapshot().every((entry) => entry.token === null), "dead handles are dropped");
  assert.equal(gl.textures.size, 0, "the context took its textures with it");

  gl.lose.restoreContext();
  assert.equal(sheet._lost, false);
  await flush();

  const after = sheet._cacheSnapshot();
  const keys = after.map((entry) => entry.key).sort();
  assert.deepEqual(keys, ["back:4", "front:4"], "the same two faces are requested again");
  assert.ok(after.every((entry) => entry.hasTexture), "both faces re-uploaded onto the new context");
  assert.equal(gl.textures.size, 2);
  const newTokens = after.map((entry) => entry.token as Handle);
  assert.ok(newTokens.every((handle) => !oldTextures.some((old) => old.id === handle.id)), "new texture handles");

  sheet.destroy();
});

test("an image resolving while the context is lost is dropped, then re-fetched on restore", async () => {
  const slow = deferred();
  const { sheet, gl } = makeSheet((page) =>
    page.kind === "front" && page.sheet === 6 ? slow.promise : fakeImage(6),
  );

  sheet.setFaces(front(6), back(6), "left");
  gl.lose.loseContext();

  // The in-flight image comes back while no context exists.
  slow.resolve(fakeImage(6));
  await flush();
  assert.equal(gl.textures.size, 0, "nothing is written onto a lost context");
  assert.equal(sheet._cacheSnapshot().every((entry) => entry.pending), true);

  gl.lose.restoreContext();
  await flush();
  const snapshot = sheet._cacheSnapshot();
  assert.deepEqual(snapshot.map((entry) => entry.key).sort(), ["back:6", "front:6"]);
  assert.ok(snapshot.every((entry) => entry.hasTexture), "the restore triggers fresh uploads");
  assert.equal(gl.textures.size, 2);

  sheet.destroy();
});

test("after destroy no late image is uploaded and nothing is drawn", async () => {
  const late = deferred();
  const { sheet, gl } = makeSheet(() => late.promise);

  sheet.setFaces(front(5), back(5), "left");
  sheet.place(0, 400, 600);
  sheet.draw(frame);
  const drawsBefore = gl.calls.filter((call) => call.name === "drawElements").length;
  assert.ok(drawsBefore > 0);

  sheet.destroy();
  assert.equal(sheet._destroyed, true);
  const drawsAtDestroy = gl.calls.filter((call) => call.name === "drawElements").length;

  late.resolve(fakeImage(5));
  await flush();
  assert.equal(gl.textures.size, 0, "a promise settling after destroy cannot upload");

  sheet.draw(frame);
  assert.equal(
    gl.calls.filter((call) => call.name === "drawElements").length,
    drawsAtDestroy,
    "draw after destroy issues no GL calls",
  );
  sheet.setFaces(front(6), back(6), "left");
  assert.equal(gl.textures.size, 0, "setFaces after destroy starts no loads");
});

test("clear releases every texture and the next faces load again", () => {
  const { sheet, gl } = makeSheet((page) => fakeImage((page as { sheet: number }).sheet), 4);
  sheet.setFaces(front(0), back(0), "left");
  sheet.setFaces(front(1), back(1), "left");
  assert.ok(gl.textures.size > 0);

  sheet.clear();
  assert.equal(sheet._cacheSnapshot().length, 0);
  assert.equal(gl.textures.size, 0, "all textures deleted by clear");

  sheet.setFaces(front(2), back(2), "left");
  assert.equal(gl.textures.size, 2, "the cache fills again from fresh loads");
  sheet.destroy();
});

test("a face without a ready texture is drawn as blank paper rather than erroring", async () => {
  const slow = deferred();
  const { sheet, gl } = makeSheet(
    (page) => (page.kind === "front" ? slow.promise : fakeImage(7)),
  );

  sheet.setFaces(front(7), back(7), "left");
  sheet.place(0, 400, 600);
  assert.doesNotThrow(() => sheet.draw(frame));
  assert.equal(gl.uniforms.get("uHasFront"), 0, "the missing front texture reads as blank paper");
  assert.equal(gl.uniforms.get("uHasBack"), 1, "the ready back texture is bound");

  slow.resolve(fakeImage(7));
  await flush();
  sheet.draw(frame);
  assert.equal(gl.uniforms.get("uHasFront"), 1, "once loaded, the front texture is used");

  sheet.destroy();
});

test("switching bindings keeps the orientation uniform consistent, including top-bound flipping", () => {
  const { sheet, gl } = makeSheet((page) => fakeImage((page as { sheet: number }).sheet));
  sheet.setFaces(front(0), back(0), "left");
  sheet.place(0, 400, 600);

  sheet.setBinding("left");
  sheet.draw(frame);
  assert.deepEqual([gl.uniforms.get("uOrient"), gl.uniforms.get("uTop")], [0, 0]);

  sheet.setBinding("right");
  sheet.draw(frame);
  assert.deepEqual([gl.uniforms.get("uOrient"), gl.uniforms.get("uTop")], [1, 0]);

  sheet.setBinding("top");
  sheet.draw(frame);
  assert.deepEqual([gl.uniforms.get("uOrient"), gl.uniforms.get("uTop")], [2, 1]);

  sheet.destroy();
});

test("a thrown or rejected texture source leaves a blank-paper slot, not a stuck pending load", async () => {
  const failing = deferred();
  const { sheet, gl } = makeSheet((page) => {
    if (page.kind !== "front") return fakeImage(9);
    return failing.promise;
  });

  sheet.setFaces(front(9), back(9), "left");
  failing.reject(new Error("boom"));
  await flush();

  const frontEntry = sheet._cacheSnapshot().find((entry) => entry.key === key(9));
  assert.equal(frontEntry?.pending, false, "the rejected load does not hang pending forever");
  assert.equal(frontEntry?.hasTexture, false);
  assert.doesNotThrow(() => sheet.draw(frame));
  assert.equal(gl.uniforms.get("uHasFront"), 0);

  sheet.destroy();
});

test("a texture callback that throws is swallowed and the face stays blank paper", () => {
  const { sheet, gl } = makeSheet((page) => {
    if (page.kind === "front") throw new Error("no renderer yet");
    return fakeImage(3);
  });

  assert.doesNotThrow(() => sheet.setFaces(front(3), back(3), "left"));
  const frontEntry = sheet._cacheSnapshot().find((entry) => entry.key === key(3));
  assert.equal(frontEntry?.pending, false);
  assert.equal(frontEntry?.hasTexture, false);

  sheet.place(0, 400, 600);
  assert.doesNotThrow(() => sheet.draw(frame));
  assert.equal(gl.uniforms.get("uHasFront"), 0, "the throwing face is blank paper");
  assert.equal(gl.uniforms.get("uHasBack"), 1, "the other face still drew");

  sheet.destroy();
});
