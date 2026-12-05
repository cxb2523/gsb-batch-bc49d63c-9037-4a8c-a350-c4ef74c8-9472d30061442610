import { Color3, MultiMaterial, StandardMaterial, Texture } from '@babylonjs/core';
import { render } from '@utils/TestUtils';

const materialName = 'material';

describe('Materials tests', () => {
    test('should create a new material', async () => {
        const { scene } = render(<standardMaterial name={materialName} />);
        const material = scene.getMaterialById(materialName) as StandardMaterial;
        expect(material.name).toEqual(materialName);
    });

    test('should update the color of the material', async () => {
        const { scene, rerender } = render(<standardMaterial name={materialName} diffuseColor={Color3.Red()} />);
        const material = scene.getMaterialById(materialName) as StandardMaterial;
        rerender(<standardMaterial name={materialName} diffuseColor={Color3.Yellow()} />);
        expect(material.diffuseColor.equals(Color3.Yellow())).toBeTruthy();
    });

    test('should dispose the material', async () => {
        const { scene, unmount } = render(<standardMaterial name={materialName} />);
        unmount();
        const material = scene.getMaterialById(materialName) as StandardMaterial;
        expect(material).toBeNull();
    });

    test('should clone a material', async () => {
        const clonedMaterialName = `cloned-${materialName}`;
        const { scene } = render(
            <>
                <standardMaterial name={materialName} emissiveColor={Color3.Blue()} />
                <standardMaterial name={clonedMaterialName} cloneFrom={materialName} />
            </>,
        );
        const material = scene.getMaterialById(materialName) as StandardMaterial;
        const clonedMaterial = scene.getMaterialByName(clonedMaterialName) as StandardMaterial;
        expect(clonedMaterial.emissiveColor.equals(material.emissiveColor)).toBeTruthy();
    });

    test('should set multiple materials in the parent instance', async () => {
        const boxName = 'box';
        const multiMaterialName = 'multi-material';
        const material1Name = 'material-1';
        const material2Name = 'material-2';
        const { scene } = render(
            <box name={boxName}>
                <multiMaterial name={multiMaterialName}>
                    <standardMaterial name={material1Name} />
                    <standardMaterial name={material2Name} />
                </multiMaterial>
            </box>,
        );
        const multiMaterial = scene.getMeshById(boxName)?.material as MultiMaterial;
        const material1 = scene.getMaterialById(material1Name) as StandardMaterial;
        const material2 = scene.getMaterialById(material2Name) as StandardMaterial;
        expect(multiMaterial.subMaterials).toContain(material1);
        expect(multiMaterial.subMaterials).toContain(material2);
    });

    test('should dispose a multi material together with its sub materials', async () => {
        const boxName = 'box';
        const multiMaterialName = 'multi-material';
        const material1Name = 'material-1';
        const material2Name = 'material-2';
        const { scene, rerender } = render(
            <box name={boxName}>
                <multiMaterial name={multiMaterialName}>
                    <standardMaterial name={material1Name} />
                    <standardMaterial name={material2Name} />
                </multiMaterial>
            </box>,
        );
        expect(scene.multiMaterials.some(material => material.name === multiMaterialName)).toBeTruthy();
        expect(scene.getMaterialById(material1Name)).toBeTruthy();
        expect(scene.getMaterialById(material2Name)).toBeTruthy();

        // remove only the box subtree: the multi material and every sub material must be released
        rerender(<></>);

        expect(scene.multiMaterials.some(material => material.name === multiMaterialName)).toBeFalsy();
        expect(scene.getMaterialById(material1Name)).toBeNull();
        expect(scene.getMaterialById(material2Name)).toBeNull();
    });

    test('should not dispose a shared material when one of its meshes is removed', async () => {
        const boxName = 'box';
        const sphereName = 'sphere';
        const materialName = 'material';
        const { scene, rerender } = render(
            <>
                <box name={boxName} />
                <sphere name={sphereName} />
                <standardMaterial name={materialName} assignTo={[boxName, sphereName]} />
            </>,
        );
        const material = scene.getMaterialById(materialName) as StandardMaterial;
        expect(material).toBeTruthy();

        // remove only the box: the sphere still references the same material
        rerender(
            <>
                <sphere name={sphereName} />
                <standardMaterial name={materialName} assignTo={[sphereName]} />
            </>,
        );

        expect(scene.getMeshById(boxName)).toBeNull();
        expect(scene.getMeshById(sphereName)).toBeTruthy();
        const sharedMaterial = scene.getMaterialById(materialName) as StandardMaterial;
        expect(sharedMaterial).toBeTruthy();
        expect(scene.getMeshById(sphereName)?.material).toBe(sharedMaterial);
    });

    test('should not dispose the texture of a shared material when one of its meshes is removed', async () => {
        const boxName = 'box';
        const sphereName = 'sphere';
        const materialName = 'material';
        const textureName = 'texture';
        const { scene, rerender, unmount } = render(
            <>
                <box name={boxName} />
                <sphere name={sphereName} />
                <standardMaterial name={materialName} assignTo={[boxName, sphereName]}>
                    <texture name={textureName} kind='diffuseTexture' url='abc' />
                </standardMaterial>
            </>,
        );
        const material = scene.getMaterialById(materialName) as StandardMaterial;
        const texture = scene.getTextureByName(textureName) as Texture;
        expect(material).toBeTruthy();
        expect(texture).toBeTruthy();

        // remove only the box: material and texture must survive with the sphere
        rerender(
            <>
                <sphere name={sphereName} />
                <standardMaterial name={materialName} assignTo={[sphereName]}>
                    <texture name={textureName} kind='diffuseTexture' url='abc' />
                </standardMaterial>
            </>,
        );

        expect(scene.getMaterialById(materialName)).toBeTruthy();
        expect(scene.getTextureByName(textureName)).toBeTruthy();

        // once every referencing mesh goes away, material and texture are released too
        unmount();
        expect(scene.getMaterialById(materialName)).toBeNull();
        expect(scene.getTextureByName(textureName)).toBeNull();
    });
});
