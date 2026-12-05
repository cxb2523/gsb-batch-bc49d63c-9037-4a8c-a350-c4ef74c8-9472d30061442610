import {
    IsometricCanvas,
    IsometricRectangle,
    IsometricPath,
    IsometricGroup,
    PlaneView,
    Axis
} from '../src';
import { Texture } from '../src/@types';

const PATH_COMMANDS = 'M1 1 0.5 L0 1 1 L0 0 1 L1 0 0.5';

describe('Test texture lifecycle', (): void => {

    const containerID = 'lifecycle-container';
    const containerSelector = `#${containerID}`;

    let container: HTMLDivElement;
    let isometric: IsometricCanvas;
    let isometricElement: SVGElement;

    const texture: Texture = {
        url: '/images/texture.png',
        height: 1,
        width: 1
    };

    beforeEach((): void => {

        container = document.createElement('div');
        container.id = containerID;
        document.body.appendChild(container);

        isometric = new IsometricCanvas({
            container: containerSelector,
            backgroundColor: '#CCC',
            scale: 120,
            width: 500,
            height: 320
        });

        isometricElement = isometric.getElement();

    });

    afterEach((): void => {
        if (container.parentNode && container.parentNode === document.body) {
            document.body.removeChild(container);
        }
    });

    it('Recomputes pattern sizes, image sizes and transforms when the canvas scale changes', () => {

        const path = new IsometricPath({ texture });

        path.draw(PATH_COMMANDS);

        isometric.addChild(path);

        const pattern = path.getPattern()!;
        const image = pattern.firstChild as SVGImageElement;

        expect(pattern.getAttribute('width')).toBe('120');
        expect(pattern.getAttribute('height')).toBe('120');
        expect(image.getAttribute('width')).toBe('120');
        expect(image.getAttribute('height')).toBe('120');
        expect(pattern.getAttribute('patternTransform')).toBe('translate(146.077 100)');

        isometric.scale = 60;

        // Pattern and image are recomputed with the new scale
        expect(pattern.getAttribute('width')).toBe('60');
        expect(pattern.getAttribute('height')).toBe('60');
        expect(image.getAttribute('width')).toBe('60');
        expect(image.getAttribute('height')).toBe('60');
        // Transform is recomputed as well (the corner is now expressed at scale 60)
        expect(pattern.getAttribute('patternTransform')).toBe('translate(198.0385 130)');

        isometric.scale = 240;

        expect(pattern.getAttribute('width')).toBe('240');
        expect(pattern.getAttribute('height')).toBe('240');
        expect(image.getAttribute('width')).toBe('240');
        expect(image.getAttribute('height')).toBe('240');
        expect(pattern.getAttribute('patternTransform')).toBe('translate(42.154 40)');

        // The pattern stays attached to the SVG document
        expect(isometricElement.contains(pattern)).toBeTruthy();

    });

    it('Recomputes a rectangle pattern (plane view matrix included) when the canvas scale changes', () => {

        const rectangle = new IsometricRectangle({
            planeView: PlaneView.TOP,
            height: 1,
            width: 1,
            texture: {
                ...texture,
                planeView: PlaneView.TOP
            }
        });

        isometric.addChild(rectangle);

        const pattern = rectangle.getPattern()!;
        const image = pattern.firstChild as SVGImageElement;

        expect(pattern.getAttribute('width')).toBe('120');
        expect(pattern.getAttribute('height')).toBe('120');
        expect(image.getAttribute('width')).toBe('120');

        isometric.scale = 60;

        expect(pattern.getAttribute('width')).toBe('60');
        expect(pattern.getAttribute('height')).toBe('60');
        expect(image.getAttribute('width')).toBe('60');
        expect(image.getAttribute('height')).toBe('60');
        expect(pattern.getAttribute('patternTransform')).toBe(
            'translate(198.0385 190) matrix(0.707107,-0.408248,0.707107,0.408248,0,0) scale(1.224745)'
        );

    });

    it('Syncs every pattern and image property when the texture is replaced', () => {

        const path = new IsometricPath({ texture });

        path.draw(PATH_COMMANDS);

        isometric.addChild(path);

        const pattern = path.getPattern()!;
        const image = pattern.firstChild as SVGImageElement;

        const newTexture: Texture = {
            url: '/images/new_texture.png',
            width: 2,
            height: 3,
            scale: 0.5,
            shift: { right: 1 },
            planeView: PlaneView.TOP,
            rotation: {
                axis: Axis.TOP,
                value: 45
            },
            pixelated: true
        };

        path.texture = newTexture;

        expect(path.texture).toStrictEqual(newTexture);

        // Same pattern node is reused and every property is synced
        expect(path.getPattern()).toBe(pattern);
        expect(image.getAttribute('href')).toBe('/images/new_texture.png');
        expect(pattern.getAttribute('width')).toBe('240');
        expect(pattern.getAttribute('height')).toBe('360');
        expect(image.getAttribute('width')).toBe('240');
        expect(image.getAttribute('height')).toBe('360');
        expect(image.style.imageRendering).toBe('pixelated');
        expect(pattern.getAttribute('patternTransform')).toBe(
            'translate(250 160) matrix(1.000001,0,0,0.57735,0,0) scale(0.612372)'
        );

        // Replacing again without pixelated removes the style attribute
        path.texture = {
            ...newTexture,
            pixelated: false
        };

        expect(image.style.imageRendering).toBe('');
        expect(image.getAttribute('href')).toBe('/images/new_texture.png');

    });

    it('Syncs every pattern and image property through updateTexture', () => {

        const path = new IsometricPath({ texture });

        path.draw(PATH_COMMANDS);

        isometric.addChild(path);

        const pattern = path.getPattern()!;
        const image = pattern.firstChild as SVGImageElement;

        path.updateTexture({
            url: '/images/updated_texture.png',
            width: 3,
            height: 2,
            planeView: PlaneView.TOP,
            shift: { left: 1 },
            rotation: {
                axis: Axis.LEFT,
                value: 30
            }
        });

        expect(image.getAttribute('href')).toBe('/images/updated_texture.png');
        expect(pattern.getAttribute('width')).toBe('360');
        expect(pattern.getAttribute('height')).toBe('240');
        expect(image.getAttribute('width')).toBe('360');
        expect(image.getAttribute('height')).toBe('240');
        expect(pattern.getAttribute('patternTransform')).toBe(
            'translate(42.154 160) matrix(0.707107,-0.408248,0.612372,0.761802,0,0) scale(1.224745)'
        );

        // A second partial update only touching the url must not reset the rest
        path.updateTexture({
            url: '/images/another_texture.png'
        });

        expect(image.getAttribute('href')).toBe('/images/another_texture.png');
        expect(pattern.getAttribute('width')).toBe('360');
        expect(pattern.getAttribute('height')).toBe('240');
        expect(pattern.getAttribute('patternTransform')).toBe(
            'translate(42.154 160) matrix(0.707107,-0.408248,0.612372,0.761802,0,0) scale(1.224745)'
        );

    });

    it('Removes the texture falling back to the plain fillColor and detaches the pattern node', () => {

        const path = new IsometricPath({
            texture: {
                ...texture,
                ...{ }
            },
            fillColor: '#EFEFEF'
        });

        path.draw(PATH_COMMANDS);

        isometric.addChild(path);

        const pathElement = path.getElement();
        const pattern = path.getPattern()!;

        expect(pathElement.getAttribute('fill')).toBe(`url(#${pattern.id}) #EFEFEF`);
        expect(isometricElement.contains(pattern)).toBeTruthy();

        path.removeTexture();

        // Fill falls back to the plain fillColor
        expect(pathElement.getAttribute('fill')).toBe('#EFEFEF');
        // The pattern is detached from the document and no longer exposed
        expect(isometricElement.contains(pattern)).toBeFalsy();
        expect(pattern.parentNode).toBeNull();
        expect(path.getPattern()).toBeUndefined();
        expect(path.texture).toBeUndefined();

        // Removing again is a no-op (it does not throw)
        expect((): IsometricPath => path.removeTexture()).not.toThrow();

    });

    it('Recreates a working texture after it was removed', () => {

        const path = new IsometricPath({ texture });

        path.draw(PATH_COMMANDS);

        isometric.addChild(path);

        path.removeTexture();

        expect(path.getPattern()).toBeUndefined();
        expect(path.getElement().getAttribute('fill')).toBe('white');

        const newTexture: Texture = {
            url: '/images/recreated_texture.png',
            width: 1,
            height: 1,
            shift: { top: 1 }
        };

        path.texture = newTexture;

        const pattern = path.getPattern()!;
        const image = pattern.firstChild as SVGImageElement;

        // A brand new pattern is created, attached and fully functional
        expect(isometricElement.contains(pattern)).toBeTruthy();
        expect(path.getElement().getAttribute('fill')).toBe(`url(#${pattern.id}) white`);
        expect(pattern.getAttribute('id')).toBe(`${path.id}__texture`);
        expect(pattern.getAttribute('width')).toBe('120');
        expect(pattern.getAttribute('height')).toBe('120');
        expect(image.getAttribute('href')).toBe('/images/recreated_texture.png');
        expect(image.getAttribute('width')).toBe('120');
        expect(image.getAttribute('height')).toBe('120');
        expect(pattern.getAttribute('patternTransform')).toBe('translate(146.077 -20)');
        expect(path.texture).toStrictEqual(newTexture);

        // It can be removed and recreated once more
        path.removeTexture();

        expect(path.getPattern()).toBeUndefined();
        expect(isometricElement.querySelectorAll('pattern').length).toBe(0);

        path.updateTexture({
            url: '/images/second_recreated_texture.png',
            width: 2,
            height: 2
        });

        const recreatedPattern = path.getPattern()!;

        expect(isometricElement.contains(recreatedPattern)).toBeTruthy();
        expect(recreatedPattern.getAttribute('width')).toBe('240');
        expect(recreatedPattern.getAttribute('height')).toBe('240');
        expect(
            (recreatedPattern.firstChild as SVGImageElement).getAttribute('href')
        ).toBe('/images/second_recreated_texture.png');
        expect(path.getElement().getAttribute('fill')).toBe(
            `url(#${recreatedPattern.id}) white`
        );

    });

    it('Attaches the pattern when a texture is set on an already attached graphic', () => {

        const path = new IsometricPath();

        path.draw(PATH_COMMANDS);

        isometric.addChild(path);

        expect(path.getPattern()).toBeUndefined();

        path.texture = texture;

        const pattern = path.getPattern()!;

        expect(isometricElement.contains(pattern)).toBeTruthy();
        expect(path.getElement().getAttribute('fill')).toBe(`url(#${pattern.id}) white`);
        expect(pattern.getAttribute('width')).toBe('120');
        expect(pattern.getAttribute('height')).toBe('120');

        // updateTexture on an attached graphic without texture behaves the same
        const rectangle = new IsometricRectangle({
            planeView: PlaneView.FRONT,
            height: 1,
            width: 1
        });

        isometric.addChild(rectangle);

        rectangle.updateTexture({
            url: '/images/rectangle_texture.png',
            width: 1,
            height: 1
        });

        const rectanglePattern = rectangle.getPattern()!;

        expect(isometricElement.contains(rectanglePattern)).toBeTruthy();
        expect(rectangle.getElement().getAttribute('fill')).toBe(
            `url(#${rectanglePattern.id}) white`
        );

    });

    it('Updates the pattern id and the fill reference when the graphic id changes', () => {

        const rectangle = new IsometricRectangle({
            id: 'rectangle',
            planeView: PlaneView.SIDE,
            height: 1,
            width: 1,
            texture
        });

        isometric.addChild(rectangle);

        const pattern = rectangle.getPattern()!;

        expect(pattern.getAttribute('id')).toBe('rectangle__texture');
        expect(rectangle.getElement().getAttribute('fill')).toBe(
            'url(#rectangle__texture) white'
        );

        rectangle.id = 'renamed-rectangle';

        expect(pattern.getAttribute('id')).toBe('renamed-rectangle__texture');
        expect(rectangle.getElement().getAttribute('fill')).toBe(
            'url(#renamed-rectangle__texture) white'
        );

        // Texture content is untouched
        const image = pattern.firstChild as SVGImageElement;

        expect(image.getAttribute('href')).toBe(texture.url);
        expect(pattern.getAttribute('width')).toBe('120');
        expect(pattern.getAttribute('height')).toBe('120');
        expect(pattern.getAttribute('patternTransform')).toBe(
            'translate(250 40) matrix(0.707107,0.408248,0,0.816496,0,0) scale(1.224745)'
        );
        expect(isometricElement.contains(pattern)).toBeTruthy();

    });

    it('Keeps textures of nested graphics consistent inside groups', () => {

        const group = new IsometricGroup();
        const rectangle = new IsometricRectangle({
            planeView: PlaneView.TOP,
            height: 1,
            width: 1,
            texture
        });

        group.addChild(rectangle);
        isometric.addChild(group);

        const pattern = rectangle.getPattern()!;

        expect(isometricElement.contains(pattern)).toBeTruthy();

        // Scale changes propagate through the group
        isometric.scale = 60;

        expect(pattern.getAttribute('width')).toBe('60');
        expect(pattern.getAttribute('height')).toBe('60');
        expect(
            (pattern.firstChild as SVGImageElement).getAttribute('width')
        ).toBe('60');

        // Removal falls back to the plain fill color and detaches the pattern
        rectangle.removeTexture();

        expect(rectangle.getPattern()).toBeUndefined();
        expect(isometricElement.contains(pattern)).toBeFalsy();
        expect(rectangle.getElement().getAttribute('fill')).toBe('white');

        // A texture set later on the nested graphic is recreated and attached
        rectangle.updateTexture({
            url: '/images/group_texture.png',
            width: 1,
            height: 1
        });

        const recreatedPattern = rectangle.getPattern()!;

        expect(isometricElement.contains(recreatedPattern)).toBeTruthy();
        expect(
            (recreatedPattern.firstChild as SVGImageElement).getAttribute('href')
        ).toBe('/images/group_texture.png');

        // Removing the whole group detaches the nested pattern as well
        isometric.removeChild(group);

        expect(recreatedPattern.parentNode).toBeNull();
        expect(isometricElement.contains(recreatedPattern)).toBeFalsy();

    });

    it('Clears every pattern when the container is cleared', () => {

        const rectangle = new IsometricRectangle({
            planeView: PlaneView.FRONT,
            height: 1,
            width: 1,
            texture
        });

        const path = new IsometricPath({ texture });

        path.draw(PATH_COMMANDS);

        isometric.addChildren(rectangle, path);

        const rectanglePattern = rectangle.getPattern()!;
        const pathPattern = path.getPattern()!;

        expect(isometricElement.contains(rectanglePattern)).toBeTruthy();
        expect(isometricElement.contains(pathPattern)).toBeTruthy();

        isometric.clear();

        expect(rectanglePattern.parentNode).toBeNull();
        expect(pathPattern.parentNode).toBeNull();
        expect(isometricElement.querySelectorAll('pattern').length).toBe(0);

    });

});
