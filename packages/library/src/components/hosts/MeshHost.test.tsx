import { ActionManager, Color3, HighlightLayer, Mesh, StandardMaterial, Texture, Vector3 } from '@babylonjs/core';
import type { MeshProps } from '@props';
import type { BabylonEntity } from '@types';
import { render } from '@utils/TestUtils';
import { disposeEntity } from '@utils/DisposeUtils';
import jest from 'jest-mock';

const boxName = 'box';

describe('Meshes tests', () => {
    test('should create a new box', async () => {
        const { scene } = render(<box name={boxName} position={new Vector3(1, 0, 0)} />);
        const box = scene.getMeshById(boxName) as Mesh;
        expect(box.name).toEqual(boxName);
    });

    test('should update the position of the box', async () => {
        const { scene, rerender } = render(<box name={boxName} position={new Vector3(0, 0, 0)} />);
        const box = scene.getMeshById(boxName) as Mesh;
        rerender(<box name={boxName} position={new Vector3(1, 1, 0)} />);
        expect(box.position.equals(new Vector3(1, 1, 0))).toBeTruthy();
    });

    test('should dispose the box', async () => {
        const { scene, unmount } = render(<box name={boxName} position={new Vector3(0, 0, 0)} />);
        unmount();
        const box = scene.getMeshById(boxName) as Mesh;
        expect(box).toBeNull();
    });

    test('should click on the box', async () => {
        const handleClick = jest.fn();
        const { scene } = render(<box name={boxName} onPick={handleClick} />);
        const box = scene.getMeshById(boxName) as Mesh;
        box.actionManager!.processTrigger(ActionManager.OnPickTrigger);
        expect(handleClick).toHaveBeenCalledTimes(1);
    });

    test('should clone a box', async () => {
        const clonedBoxName = `cloned-${boxName}`;
        const { scene } = render(
            <>
                <box name={boxName} position={new Vector3(1, 0, 0)} />
                <box name={clonedBoxName} cloneFrom={boxName} />
            </>,
        );
        const box = scene.getMeshById(boxName) as Mesh;
        const clonedBox = scene.getMeshByName(clonedBoxName) as Mesh;
        expect(clonedBox.position.equals(box.position)).toBeTruthy();
    });

    test('should create an instance of a box', async () => {
        const instanceBoxName = `instance-${boxName}`;
        const { scene } = render(
            <>
                <box name={boxName} position={new Vector3(1, 0, 0)} />
                <box name={instanceBoxName} instanceFrom={boxName} />
            </>,
        );
        const box = scene.getMeshById(boxName) as Mesh;
        const instanceBox = scene.getMeshByName(instanceBoxName) as Mesh;
        expect(instanceBox.position.equals(box.position)).toBeTruthy();
    });

    test('should create an highlight layer and add a mesh to it', async () => {
        const highlightLayerName = 'hl';
        const boxName = 'box';
        const { scene } = render(
            <>
                <highlightLayer name={highlightLayerName}>
                    <box name={boxName} highlightLayer={{ color: Color3.Yellow() }} />
                </highlightLayer>
            </>,
        );
        const highlightLayer = scene.getHighlightLayerByName(highlightLayerName) as HighlightLayer;
        const box = scene.getMeshById(boxName) as BabylonEntity<MeshProps & Mesh>;
        expect(box.parent).toBeNull();
        expect(box.highlightLayerParent).toBeTruthy();
        expect(highlightLayer.hasMesh(box)).toBeTruthy();
    });

    test('should remove the mesh from the highlight layer when it leaves the layer', async () => {
        const highlightLayerName = 'hl';
        const boxName = 'box';
        const { scene, rerender } = render(
            <highlightLayer name={highlightLayerName}>
                <box name={boxName} highlightLayer={{ color: Color3.Yellow() }} />
            </highlightLayer>,
        );
        const highlightLayer = scene.getHighlightLayerByName(highlightLayerName) as HighlightLayer;
        const box = scene.getMeshById(boxName) as BabylonEntity<MeshProps & Mesh>;
        expect(highlightLayer.hasMesh(box)).toBeTruthy();

        // the mesh leaves the highlight layer but stays in the scene
        rerender(
            <>
                <highlightLayer name={highlightLayerName} />
                <box name={boxName} />
            </>,
        );

        const sameBox = scene.getMeshById(boxName) as BabylonEntity<MeshProps & Mesh>;
        expect(sameBox).toBeTruthy();
        expect(highlightLayer.hasMesh(sameBox)).toBeFalsy();
        expect(sameBox.highlightLayerParent).toBeFalsy();
        // the layer itself stays alive, only the mesh left it
        expect(scene.getHighlightLayerByName(highlightLayerName)).toBe(highlightLayer);
        // no dangling observer on the removed mesh
        expect(sameBox.onBeforeBindObservable.hasObservers()).toBeFalsy();
        expect(sameBox.onAfterRenderObservable.hasObservers()).toBeFalsy();
    });

    test('should remove the mesh from the highlight layer on unmount', async () => {
        const highlightLayerName = 'hl';
        const boxName = 'box';
        const { scene, unmount } = render(
            <highlightLayer name={highlightLayerName}>
                <box name={boxName} highlightLayer={{ color: Color3.Yellow() }} />
            </highlightLayer>,
        );
        const highlightLayer = scene.getHighlightLayerByName(highlightLayerName) as HighlightLayer;
        const box = scene.getMeshById(boxName) as BabylonEntity<MeshProps & Mesh>;
        expect(highlightLayer.hasMesh(box)).toBeTruthy();

        unmount();

        expect(scene.getMeshById(boxName)).toBeNull();
        expect(highlightLayer.hasMesh(box)).toBeFalsy();
        // no highlight layer reference survives the scene/engine teardown
        expect(scene.getHighlightLayerByName(highlightLayerName)).toBeNull();
    });

    test('should dispose the highlight layer and its callbacks while keeping the scene alive', async () => {
        const highlightLayerName = 'hl';
        const boxName = 'box';
        const sphereName = 'sphere';
        const { scene, rerender } = render(
            <>
                <highlightLayer name={highlightLayerName}>
                    <box name={boxName} highlightLayer={{ color: Color3.Yellow() }} />
                </highlightLayer>
                <sphere name={sphereName} />
            </>,
        );
        const box = scene.getMeshById(boxName) as BabylonEntity<MeshProps & Mesh>;
        expect(box.onBeforeBindObservable.hasObservers()).toBeTruthy();
        expect(box.onAfterRenderObservable.hasObservers()).toBeTruthy();

        // remove only the highlight layer subtree (the scene/engine and every other entity stay alive)
        rerender(<sphere name={sphereName} />);

        const sphere = scene.getMeshById(sphereName) as Mesh;
        expect(sphere).toBeTruthy();
        // the layer is fully released and leaves no reference inside the surviving scene
        expect(scene.getHighlightLayerByName(highlightLayerName)).toBeNull();
        expect(scene.effectLayers).toEqual([]);
        // the removed layer leaves no dangling reference or callback behind
        const maybeBox = scene.getMeshById(boxName) as BabylonEntity<MeshProps & Mesh> | null;
        if (maybeBox) {
            expect(maybeBox.highlightLayerParent).toBeFalsy();
            expect(maybeBox.onBeforeBindObservable.hasObservers()).toBeFalsy();
            expect(maybeBox.onAfterRenderObservable.hasObservers()).toBeFalsy();
        }
    });

    test('should dispose an exclusive material and its texture together with the mesh', async () => {
        const boxName = 'box';
        const materialName = 'material';
        const textureName = 'texture';
        const { scene, unmount } = render(
            <box name={boxName}>
                <standardMaterial name={materialName}>
                    <texture name={textureName} kind='diffuseTexture' url='abc' />
                </standardMaterial>
            </box>,
        );
        const material = scene.getMaterialById(materialName) as StandardMaterial;
        const texture = scene.getTextureByName(textureName) as Texture;
        expect(material).toBeTruthy();
        expect(texture).toBeTruthy();

        unmount();

        expect(scene.getMeshById(boxName)).toBeNull();
        expect(scene.getMaterialById(materialName)).toBeNull();
        expect(scene.getTextureByName(textureName)).toBeNull();
    });

    test('should be safe to release the same mesh twice without side effects', async () => {
        const boxName = 'box';
        const materialName = 'material';
        const textureName = 'texture';
        const { scene, unmount } = render(
            <box name={boxName}>
                <standardMaterial name={materialName}>
                    <texture name={textureName} kind='diffuseTexture' url='abc' />
                </standardMaterial>
            </box>,
        );
        const box = scene.getMeshById(boxName) as Mesh;
        const material = scene.getMaterialById(materialName) as StandardMaterial;
        const texture = scene.getTextureByName(textureName) as Texture;

        // first release (as the reconciler does) plus a duplicate release of every resource
        expect(() => {
            disposeEntity(box);
            disposeEntity(box);
            disposeEntity(material);
            disposeEntity(texture);
        }).not.toThrow();

        expect(scene.getMeshById(boxName)).toBeNull();
        expect(scene.getMaterialById(materialName)).toBeNull();
        expect(scene.getTextureByName(textureName)).toBeNull();

        // the React tree unmounting afterwards must stay harmless
        expect(() => unmount()).not.toThrow();
    });
});
