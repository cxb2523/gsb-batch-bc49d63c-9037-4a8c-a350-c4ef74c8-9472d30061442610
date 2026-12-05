import { describe, it, expect } from 'vitest';
import { BVHBuilder } from '../src/core/BVHBuilder';

describe('Frustum Culling', () => {
  const mockDevice: any = {
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createShaderModule: () => ({}),
    queue: {}
  };

  const builder = new BVHBuilder(mockDevice);

  // Identity view matrix: [row-major: index 14 is translation z]
  const camera = {
    projectionMatrix: new Float32Array(16),
    viewMatrix: new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1
    ])
  };

  it('returns empty array when splatPositions is undefined or empty', async () => {
    const res1 = await builder.frustumCull(camera, undefined);
    expect(res1.length).toBe(0);
    const res2 = await builder.frustumCull(camera, new Float32Array(0));
    expect(res2.length).toBe(0);
  });

  it('correctly filters splats based on view-space depth planes', async () => {
    // 3 splats:
    // splat 0: z = -5.0 (visible, in range (-1000, 0.1))
    // splat 1: z = 10.0 (culled, vz >= 0.1)
    // splat 2: z = -2000.0 (culled, vz <= -1000.0)
    const positions = new Float32Array([
      0, 0, -5,
      0, 0, 10,
      0, 0, -2000
    ]);

    const visibleIndices = await builder.frustumCull(camera, positions);
    expect(visibleIndices.length).toBe(1);
    expect(visibleIndices[0]).toBe(0);
  });

  it('returns original splat indices when a sorted-index mapping is provided', async () => {
    // Traversal (sorted) order holds the splats in a different sequence than
    // the original data:
    //   traversal 0 -> original splat 2 (z = -2000, culled)
    //   traversal 1 -> original splat 0 (z = -5, visible)
    //   traversal 2 -> original splat 3 (z = -50, visible)
    //   traversal 3 -> original splat 1 (z = 10, culled)
    const sortedPositions = new Float32Array([
      0, 0, -2000,
      0, 0, -5,
      0, 0, -50,
      0, 0, 10
    ]);
    const sortedIndices = new Uint32Array([2, 0, 3, 1]);

    const visibleIndices = await builder.frustumCull(camera, sortedPositions, sortedIndices);
    expect(Array.from(visibleIndices)).toEqual([0, 3]);
  });

  it('keeps returning traversal positions when the mapping is omitted', async () => {
    // Same ordered positions as the previous test, but without a mapping the
    // legacy behavior reports the positions of the traversal directly.
    const sortedPositions = new Float32Array([
      0, 0, -2000,
      0, 0, -5,
      0, 0, -50,
      0, 0, 10
    ]);

    const visibleIndices = await builder.frustumCull(camera, sortedPositions);
    expect(Array.from(visibleIndices)).toEqual([1, 2]);
  });
});
