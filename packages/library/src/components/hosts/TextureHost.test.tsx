import { Scene as BabylonScene, StandardMaterial, Texture } from '@babylonjs/core';
import { render } from '@utils/TestUtils';
import jest from 'jest-mock';

const textureName = 'texture';

describe('Textures tests', () => {
    test('should create a new texture', async () => {
        const { scene } = render(<texture name={textureName} kind='diffuseTexture' url='abc' />);
        const texture = scene.getTextureByName(textureName) as Texture;
        expect(texture.name).toEqual(textureName);
    });

    test('should update the url of the texture', async () => {
        const { scene, rerender } = render(<texture name={textureName} kind='diffuseTexture' url='abc' />);
        const texture = scene.getTextureByName(textureName) as Texture;
        texture.updateURL = jest.fn();
        rerender(<texture name={textureName} kind='diffuseTexture' url='xyz' />);
        expect(texture.url).toEqual('xyz');
        expect(texture.updateURL).toHaveBeenCalled();
    });

    test('should dispose the texture', async () => {
        const { scene, unmount } = render(<texture name={textureName} kind='diffuseTexture' url='abc' />);
        unmount();
        const texture = scene.getTextureByName(textureName) as Texture;
        expect(texture).toBeNull();
    });

    test('should not dispose a texture still referenced by another material', async () => {
        const boxName = 'box';
        const material1Name = 'material-1';
        const material2Name = 'material-2';
        const textureName = 'shared-texture';
        const { scene, rerender } = render(
            <>
                <box name={boxName}>
                    <standardMaterial name={material1Name}>
                        <texture name={textureName} kind='diffuseTexture' url='abc' />
                    </standardMaterial>
                </box>
            </>,
        );
        const texture = scene.getTextureByName(textureName) as Texture;
        // a second material (e.g. created procedurally by the consumer) reuses the same texture
        const secondMaterial = new StandardMaterial(material2Name, scene);
        secondMaterial.diffuseTexture = texture;

        // remove the first subtree only: the engine/scene (and the second material) stay alive
        rerender(<></>);

        // the first material is gone but the shared texture must keep working for the other material
        expect(scene.getMaterialById(material1Name)).toBeNull();
        const sharedTexture = scene.getTextureByName(textureName) as Texture;
        expect(sharedTexture).toBeTruthy();
        expect(sharedTexture).toBe(texture);
        expect(secondMaterial.diffuseTexture).toBe(texture);

        // releasing the last referencing material finally disposes the texture
        secondMaterial.dispose(false, false);
        sharedTexture.dispose();
        expect(scene.getTextureByName(textureName)).toBeNull();
    });

    test('should not dispose a texture still referenced by a material of another scene sharing the engine', async () => {
        const boxName = 'box';
        const materialName = 'material';
        const textureName = 'cross-scene-texture';
        const { scene, rerender } = render(
            <box name={boxName}>
                <standardMaterial name={materialName}>
                    <texture name={textureName} kind='diffuseTexture' url='abc' />
                </standardMaterial>
            </box>,
        );
        const engine = scene.getEngine();
        const texture = scene.getTextureByName(textureName) as Texture;

        // another scene on the same engine holds the same texture
        const otherScene = new BabylonScene(engine);
        const otherMaterial = new StandardMaterial('other-material', otherScene);
        otherMaterial.diffuseTexture = texture;
        expect(engine.scenes).toContain(otherScene);

        // unmount only the React subtree of the first scene (simulates switching scenes on a shared engine)
        rerender(<></>);

        expect(scene.getMeshById(boxName)).toBeNull();
        expect(scene.getMaterialById(materialName)).toBeNull();
        // the texture survives because the other scene's material still uses it
        expect(scene.getTextureByName(textureName)).toBe(texture);
        expect(otherMaterial.diffuseTexture).toBe(texture);

        otherMaterial.dispose(false, false);
        otherScene.dispose();
    });
});
