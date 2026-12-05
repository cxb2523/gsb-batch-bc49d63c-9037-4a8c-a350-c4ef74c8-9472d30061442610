import { describe, it, expect, vi } from 'vitest';
import { BVHBuilder } from '../src/core/BVHBuilder';

// Mock WebGPU globals in Node
(globalThis as any).GPUBufferUsage = {
  STORAGE: 128,
  COPY_SRC: 4,
  COPY_DST: 8,
  UNIFORM: 64
};

const mockPipeline = {
  getBindGroupLayout: vi.fn().mockReturnValue({})
};

const mockBuffer = {
  destroy: vi.fn()
};

const mockPass = {
  setPipeline: vi.fn(),
  setBindGroup: vi.fn(),
  dispatchWorkgroups: vi.fn(),
  end: vi.fn()
};

const mockEncoder = {
  beginComputePass: vi.fn().mockReturnValue(mockPass),
  finish: vi.fn().mockReturnValue({})
};

const mockDevice = {
  createShaderModule: vi.fn().mockReturnValue({}),
  createComputePipeline: vi.fn().mockReturnValue(mockPipeline),
  createBuffer: vi.fn().mockReturnValue(mockBuffer),
  createBindGroup: vi.fn().mockReturnValue({}),
  createCommandEncoder: vi.fn().mockReturnValue(mockEncoder),
  queue: {
    writeBuffer: vi.fn(),
    submit: vi.fn(),
    onSubmittedWorkDone: vi.fn().mockResolvedValue(undefined)
  }
} as unknown as GPUDevice;

/**
 * Builds an isolated mock device whose `createBuffer` hands out a fresh,
 * individually tracked mock buffer for every allocation so that the build
 * pipeline's buffer lifecycle can be asserted precisely.
 */
function createTrackingMockDevice() {
  const events: string[] = [];
  const created: Array<{ name: string; destroy: ReturnType<typeof vi.fn> }> = [];

  const device: any = {
    createShaderModule: vi.fn().mockReturnValue({}),
    createComputePipeline: vi.fn().mockReturnValue({
      getBindGroupLayout: vi.fn().mockReturnValue({})
    }),
    createBindGroup: vi.fn().mockReturnValue({}),
    createCommandEncoder: vi.fn().mockReturnValue({
      beginComputePass: vi.fn().mockReturnValue({
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        dispatchWorkgroups: vi.fn(),
        end: vi.fn()
      }),
      finish: vi.fn().mockReturnValue({})
    }),
    createBuffer: vi.fn((descriptor: { size: number; usage: number }) => {
      const buffer = {
        name: `buffer-${created.length}`,
        size: descriptor.size,
        destroy: vi.fn(() => events.push(`destroy:${buffer.name}`))
      };
      created.push(buffer);
      return buffer;
    }),
    queue: {
      writeBuffer: vi.fn(),
      submit: vi.fn(() => events.push('submit')),
      onSubmittedWorkDone: vi.fn(() => {
        events.push('workdone');
        return Promise.resolve(undefined);
      })
    }
  };

  return { device, events, created };
}

describe('BVHBuilder', () => {
  it('should initialize compute pipelines correctly', () => {
    const builder = new BVHBuilder(mockDevice);
    expect(builder).toBeDefined();
    expect(mockDevice.createComputePipeline).toHaveBeenCalledTimes(3);
  });

  it('should build hierarchy and dispatch parallel sorting network', async () => {
    const builder = new BVHBuilder(mockDevice);
    const splats = {
      centerBuffer: mockBuffer as unknown as GPUBuffer,
      count: 1024,
      boundsBuffer: mockBuffer as unknown as GPUBuffer
    };

    const result = await builder.build(splats);
    expect(result).toBeDefined();
    expect(mockEncoder.beginComputePass).toHaveBeenCalled();
    // The build result must carry the tree, the sorted index permutation and
    // the splat count instead of returning a bare buffer.
    expect(result.treeBuffer).toBeDefined();
    expect(result.sortedIndicesBuffer).toBeDefined();
    expect(result.numSplats).toBe(1024);
  });

  it('performs real raycast query against splat bounding volumes', async () => {
    const builder = new BVHBuilder(mockDevice);
    const ray = {
      origin: new Float32Array([0, 0, -5]),
      direction: new Float32Array([0, 0, 1])
    };
    const splatPositions = new Float32Array([0, 0, 0, 10, 10, 10]);

    const hit = await builder.query(ray, splatPositions);
    expect(hit).toBeDefined();
    expect(hit?.splatIndex).toBe(0);
    expect(hit?.distance).toBeCloseTo(4.5);
  });

  it('maps shuffled traversal hits back to original splat indices', async () => {
    const builder = new BVHBuilder(mockDevice);
    const ray = {
      origin: new Float32Array([0, 0, -5]),
      direction: new Float32Array([0, 0, 1])
    };

    // Original splat order (original index -> position):
    //   0 -> (10, 10, 10)   never hit
    //   1 -> (0, 0, 0)      hit first (closest)
    //   2 -> (2, 0, 0)      hit second
    //   3 -> (0, 0, -2000)  never hit
    // After Morton sorting the traversal positions are [1, 2, 0, 3], so the
    // positions handed to the query are in sorted order and the permutation
    // restores each traversal position to its original index.
    const sortedPositions = new Float32Array([
      0, 0, 0,        // traversal position 0 -> original splat 1
      2, 0, 0,        // traversal position 1 -> original splat 2
      10, 10, 10,     // traversal position 2 -> original splat 0
      0, 0, -2000     // traversal position 3 -> original splat 3
    ]);
    const sortedIndices = new Uint32Array([1, 2, 0, 3]);

    const hit = await builder.query(ray, sortedPositions, sortedIndices);
    expect(hit).not.toBeNull();
    expect(hit?.splatIndex).toBe(1);
    expect(hit?.distance).toBeCloseTo(4.5);
  });

  it('keeps the legacy positional hit index when no mapping is provided', async () => {
    const builder = new BVHBuilder(mockDevice);
    const ray = {
      origin: new Float32Array([0, 0, -5]),
      direction: new Float32Array([0, 0, 1])
    };
    const sortedPositions = new Float32Array([
      0, 0, 0,
      2, 0, 0,
      10, 10, 10
    ]);

    const hitWithoutMapping = await builder.query(ray, sortedPositions);
    expect(hitWithoutMapping?.splatIndex).toBe(0);

    // With an identity mapping the result must match the legacy behavior.
    const identityMapping = new Uint32Array([0, 1, 2]);
    const hitWithIdentity = await builder.query(ray, sortedPositions, identityMapping);
    expect(hitWithIdentity?.splatIndex).toBe(0);
  });

  it('retains the returned sorted-index buffer and destroys only scratch buffers', async () => {
    const { device, events, created } = createTrackingMockDevice();
    const builder = new BVHBuilder(device);
    const count = 8;
    const centerBuffer = { destroy: vi.fn() } as unknown as GPUBuffer;
    const boundsBuffer = { destroy: vi.fn() } as unknown as GPUBuffer;

    // Allocation order inside buildHierarchy():
    // 0 morton, 1 indices, 2 mortonOut, 3 indicesOut, 4 bvhNodes,
    // 5 stepUniforms (created later, but still after the five above)
    const result = await builder.buildHierarchy(centerBuffer, count, boundsBuffer);

    const morton = created[0];
    const indices = created[1];
    const mortonOut = created[2];
    const indicesOut = created[3];
    const bvhNodes = created[4];
    const stepUniforms = created[5];

    // The returned buffers are exactly the BVH nodes and whichever index
    // buffer currently holds the final sorted permutation.
    expect(result.treeBuffer).toBe(bvhNodes);
    expect(
      result.sortedIndicesBuffer === indices || result.sortedIndicesBuffer === indicesOut
    ).toBe(true);
    expect(result.numSplats).toBe(count);

    // Neither returned buffer may have been destroyed.
    expect(bvhNodes.destroy).not.toHaveBeenCalled();
    expect(result.sortedIndicesBuffer.destroy).not.toHaveBeenCalled();

    // Every scratch buffer must have been destroyed exactly once.
    const scratchMorton = result.sortedIndicesBuffer === indices ? mortonOut : morton;
    const scratchIndices = result.sortedIndicesBuffer === indices ? indicesOut : indices;
    expect(scratchMorton.destroy).toHaveBeenCalledTimes(1);
    expect(scratchIndices.destroy).toHaveBeenCalledTimes(1);
    expect(stepUniforms.destroy).toHaveBeenCalledTimes(1);

    // Cleanup is only allowed after submission and GPU completion.
    expect(events.indexOf('submit')).toBeLessThan(events.indexOf('workdone'));
    const firstDestroy = events.findIndex((event) => event.startsWith('destroy:'));
    expect(firstDestroy).toBeGreaterThan(events.indexOf('workdone'));
  });

  it('throws RangeError for invalid splat counts', async () => {
    const builder = new BVHBuilder(mockDevice);
    await expect(builder.buildHierarchy(mockBuffer as any, 0, mockBuffer as any)).rejects.toThrow(RangeError);
    await expect(builder.buildHierarchy(mockBuffer as any, -10, mockBuffer as any)).rejects.toThrow(RangeError);
    await expect(builder.buildHierarchy(mockBuffer as any, 10.5, mockBuffer as any)).rejects.toThrow(RangeError);
  });

  it('safely handles destroy() without throwing', () => {
    const builder = new BVHBuilder(mockDevice);
    expect(() => builder.destroy()).not.toThrow();
  });
});
