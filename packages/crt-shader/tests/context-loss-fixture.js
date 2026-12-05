import {CRTRenderer} from '../renderer.js';
import {createRuntime} from '../runtime.js';
import {PRESETS} from '../presets.js';

// Acceptance for the lose -> restore chain: caches drain on loss, render rejects,
// the runtime rebuilds the renderer, and the same sourceVersion is uploaded again
// without the first post-rebuild render counting as a cache hit.
window.verifyContextLoss = async () => {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const source = document.createElement('canvas'); source.width = 32; source.height = 24;
  const ctx = source.getContext('2d');
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 32, 24);
  ctx.fillStyle = '#fff'; ctx.fillRect(1, 1, 1, 20);
  ctx.fillStyle = '#fc3017'; ctx.fillRect(3, 3, 9, 6);
  ctx.fillStyle = '#00e893'; ctx.fillRect(18, 15, 12, 8);
  ctx.fillStyle = '#1234fd'; ctx.fillRect(18, 4, 2, 3);
  const state = {...PRESETS.reference};
  const pixels = canvas => [...canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data];

  // A renderer disposes itself on context loss and stays disposed after restoration.
  const renderer = new CRTRenderer();
  const output = document.createElement('canvas');
  renderer.render(source, output, state, {width: 160, height: 120, sourceVersion: 1});
  const before = renderer.stats;
  assert(before.renders === 1 && before.cacheHits === 0 && before.sourceUploads === 1, 'baseline render stats');
  assert(before.cacheBytes > 0 && before.targetBytes > 0 && before.sourceBytes > 0, 'caches hold the frame, targets and source');
  const loss = renderer.gl.getExtension('WEBGL_lose_context');
  assert(loss, 'WEBGL_lose_context is available');
  const lost = new Promise(resolve => renderer.canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); resolve(); }, {once: true}));
  loss.loseContext(); await lost;
  assert(renderer.disposed, 'context loss disposes the renderer');
  const cleared = renderer.stats;
  assert(cleared.cacheBytes === 0 && cleared.targetBytes === 0 && cleared.sourceBytes === 0, 'loss empties the frame, target and source caches');
  let rejected = false;
  try { renderer.render(source, output, state, {width: 160, height: 120, sourceVersion: 1}); }
  catch (error) { rejected = /disposed|lost/.test(error.message); }
  assert(rejected, 'render after loss rejects instead of serving a cached frame');
  renderer.dispose(); renderer.dispose();
  // Chromium only allows restoration once the loss has been processed in a later task.
  await new Promise(requestAnimationFrame);
  const restored = new Promise(resolve => renderer.canvas.addEventListener('webglcontextrestored', resolve, {once: true}));
  loss.restoreContext(); await restored;
  let revived = true;
  try { renderer.render(source, output, state, {width: 160, height: 120, sourceVersion: 1}); } catch { revived = false; }
  assert(!revived, 'restoration does not revive a disposed renderer');

  // The runtime replaces the lost renderer and re-uploads the same sourceVersion.
  const runtime = createRuntime();
  const runtimeOutput = document.createElement('canvas');
  const request = {source, output: runtimeOutput, width: 160, height: 120, sourceVersion: 1};
  const getContext = HTMLCanvasElement.prototype.getContext;
  let runtimeGL;
  HTMLCanvasElement.prototype.getContext = function (type, ...options) {
    const context = getContext.call(this, type, ...options);
    if (type === 'webgl2') runtimeGL = context;
    return context;
  };
  try { await runtime.render(request); } finally { HTMLCanvasElement.prototype.getContext = getContext; }
  const runtimeBefore = runtime.stats;
  assert(runtimeBefore.contexts === 1 && runtimeBefore.renders === 1 && runtimeBefore.cacheHits === 0 && runtimeBefore.sourceUploads === 1, 'runtime baseline stats');
  assert(runtimeOutput.width === 160 && runtimeOutput.height === 120, 'runtime output size');
  const frame = pixels(runtimeOutput);
  const runtimeLoss = runtimeGL.getExtension('WEBGL_lose_context');
  const runtimeLost = new Promise(resolve => runtimeGL.canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); resolve(); }, {once: true}));
  runtimeLoss.loseContext(); await runtimeLost;
  const drained = runtime.stats;
  assert(drained.contexts === 0, 'lost runtime reports no live context');
  assert(drained.cacheBytes === 0 && drained.targetBytes === 0 && drained.sourceBytes === 0, 'lost runtime caches are empty');
  await new Promise(requestAnimationFrame);
  const runtimeRestored = new Promise(resolve => runtimeGL.canvas.addEventListener('webglcontextrestored', resolve, {once: true}));
  runtimeLoss.restoreContext(); await runtimeRestored;
  await runtime.render(request);
  const runtimeAfter = runtime.stats;
  assert(runtimeAfter.contexts === 1, 'runtime holds a live context again');
  assert(runtimeAfter.renders === 1, 'rebuilt renderer rendered exactly once');
  assert(runtimeAfter.sourceUploads === 1, 'the same sourceVersion is uploaded again after rebuild');
  assert(runtimeAfter.cacheHits === 0, 'the first render after rebuild is not counted as a cache hit');
  assert(runtimeOutput.width === 160 && runtimeOutput.height === 120, 'recovered output keeps its size');
  const recovered = pixels(runtimeOutput);
  assert(recovered.length === frame.length && recovered.every((value, index) => value === frame[index]), 'recovered frame matches the pre-loss pixels');
  runtime.dispose(); runtime.dispose();
  return {before, cleared, runtimeBefore, drained, runtimeAfter};
};
