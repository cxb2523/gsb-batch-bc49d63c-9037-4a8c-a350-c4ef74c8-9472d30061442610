export interface AABB {
  min: Float32Array; // vec3
  max: Float32Array; // vec3
}

export interface BVHNode {
  boundingBox: AABB;
  leftChild: number;
  rightChild: number;
  isLeaf: boolean;
  splatIndex: number;
}

export interface BVHOptions {
  debug?: boolean;
}

export interface BVHBuildResult {
  /** GPU buffer holding the internal BVH nodes (size `(numSplats - 1) * 32` bytes). */
  treeBuffer: GPUBuffer;
  /**
   * GPU buffer holding the permutation produced by the Morton-order sort:
   * `sortedIndices[orderedPosition] = originalSplatIndex`.
   * Owned by the caller and not destroyed by the builder.
   */
  sortedIndicesBuffer: GPUBuffer;
  /** Number of splats encoded in the hierarchy. */
  numSplats: number;
}
