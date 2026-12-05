import type { AbstractMesh, BaseTexture, Material, Mesh, MultiMaterial, Scene } from '@babylonjs/core';
import { isInstanceOf } from '@dvmstudios/reactylon-common';

/**
 * Entities that have actually been released.
 *
 * React (and our own recursive `removeChild`) can ask to dispose the same entity more than once,
 * so a second release must be a no-op. Entities whose release is *skipped* because they are still
 * referenced (shared materials/textures) are not recorded here: they must remain releasable once
 * their last reference goes away, potentially during a later scene unmount.
 */
const releasedEntities = new WeakSet<object>();

/**
 * A material can be shared across meshes, even across scenes sharing the same engine.
 * The decision must be based on the actual mesh references (`meshMap`), never on the mesh
 * being removed alone.
 */
export function isMaterialStillInUse(material: Material, currentMesh?: AbstractMesh): boolean {
    const referencedMeshes = Object.values(material.meshMap ?? {}).filter(Boolean) as Array<AbstractMesh>;
    return referencedMeshes.some(mesh => mesh !== currentMesh);
}

/**
 * A texture can be referenced by several materials, including materials living in another scene
 * sharing the same engine. The decision must be based on the actual material references, not only
 * on the material currently being disposed.
 */
export function isTextureStillInUse(texture: BaseTexture, currentMaterial?: Material): boolean {
    const scenes = collectScenes(texture);
    for (const scene of scenes) {
        for (const material of scene.materials) {
            if (material === currentMaterial) {
                continue;
            }
            if (material.hasTexture?.(texture)) {
                return true;
            }
        }
    }
    return false;
}

function collectScenes(texture: BaseTexture): Array<Scene> {
    const scene = texture.getScene?.();
    if (scene) {
        // engine.scenes contains the owning scene plus every other scene sharing the same engine
        const engine = scene.getEngine();
        return engine.scenes && engine.scenes.length > 0 ? engine.scenes : [scene];
    }
    return [];
}

function disposeMaterial(material: Material): void {
    // MultiMaterial.dispose only releases its sub-materials when forceDisposeChildren is set:
    // release them explicitly through the reference-aware path (a sub-material shared with another
    // mesh survives because its meshMap still references it; the WeakSet keeps this idempotent)
    let subMaterials: Array<Material> = [];
    if (isInstanceOf(material, 'MultiMaterial')) {
        subMaterials = [...(material as MultiMaterial).subMaterials].filter(Boolean) as Array<Material>;
    }
    // never let Babylon cascade into textures: each texture is disposed on its own,
    // once its actual material references are all gone
    material.dispose(false, false);
    for (const subMaterial of subMaterials) {
        disposeEntity(subMaterial);
    }
    const textures = material.getActiveTextures?.() ?? [];
    for (const texture of textures) {
        if (!isTextureStillInUse(texture, material)) {
            disposeEntity(texture);
        }
    }
}

function disposeMesh(mesh: AbstractMesh): void {
    // resolve the (potentially shared) material before disposing the mesh, because disposal
    // removes the mesh from the material's meshMap
    const material = mesh.material;
    // do not let Babylon cascade into materials/textures: sharing is handled explicitly below
    mesh.dispose(false, false);
    if (material) {
        // disposeEntity keeps the material alive on its own while another mesh still references it
        disposeEntity(material);
    }
}

/**
 * Reference-aware disposal entry point used by the reconciler when an entity leaves the tree.
 *
 * - meshes: the material is disposed only when no other mesh (of any scene sharing the engine)
 *   references it anymore
 * - materials: their textures are disposed one by one only when no other material references them
 * - other entities (lights, cameras, transform nodes, ...): plain disposal
 *
 * Repeated calls for an already released entity are safe and have no side effects. Entities whose
 * release is skipped because they are still referenced are not marked as released, so the same call
 * performed later (e.g. when another scene unmounts) can still free them.
 */
export function disposeEntity(entity: unknown): void {
    if (!entity || typeof (entity as { dispose?: unknown }).dispose !== 'function') {
        return;
    }
    if (releasedEntities.has(entity as object)) {
        return;
    }
    // reference checks run before marking the entity as released: a skipped entity must remain
    // releasable once its last external reference (possibly in another scene) goes away
    if (isInstanceOf(entity, 'Material') && isMaterialStillInUse(entity as Material)) {
        return;
    }
    if (isInstanceOf(entity, 'BaseTexture') && isTextureStillInUse(entity as BaseTexture)) {
        return;
    }
    releasedEntities.add(entity as object);

    if (isInstanceOf(entity, 'AbstractMesh')) {
        disposeMesh(entity as Mesh);
    } else if (isInstanceOf(entity, 'Material')) {
        disposeMaterial(entity as Material);
    } else if (isInstanceOf(entity, 'BaseTexture')) {
        (entity as BaseTexture).dispose();
    } else {
        (entity as { dispose: () => void }).dispose();
    }
}
