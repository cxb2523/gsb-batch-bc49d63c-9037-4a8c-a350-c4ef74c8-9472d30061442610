import {
    Colors,
    LineCap,
    LineJoin,
    DECIMALS,
    SVG_NAMESPACE,
    SVG_ELEMENTS
} from '@constants';
import {
    IsometricPoint,
    IsometricPlaneView,
    StrokeLinecap,
    StrokeLinejoin,
    SVGAnimation,
    SVGAnimationObject,
    Texture
} from '@types';
import {
    addSVGProperties,
    getSVGProperty,
    getPatternTransform,
    isSVGProperty,
    getAnimationProperties
} from '@utils/svg';
import { uuid, round, getPointFromIsometricPoint } from '@utils/math';
import { IsometricElementAbstract } from '../IsometricElementAbstract';
import { IsometricGraphicProps } from './types';

const defaultObjectProps: IsometricGraphicProps = {
    fillColor: Colors.white,
    fillOpacity: 1,
    strokeColor: Colors.black,
    strokeDashArray: [],
    strokeLinecap: LineCap.butt,
    strokeLinejoin: LineJoin.round,
    strokeOpacity: 1,
    strokeWidth: 1
};

export abstract class IsometricGraphicAbstract extends IsometricElementAbstract {

    // Exclude the next constructor from the coverage reports
    // Check https://github.com/microsoft/TypeScript/issues/13029
    /* istanbul ignore next */
    public constructor(props: IsometricGraphicProps, svgElement: SVG_ELEMENTS) {

        super(
            props.id || uuid(),
            svgElement
        );

        this.props = {
            ...defaultObjectProps,
            ...props
        };
        this.animations = [];

        if (this.props.texture) {
            this.createTexture(this.props.texture);
        }

        addSVGProperties(this.element, {
            'fill': this.props.texture
                ? `url(#${this.patternId}) ${this.fillColor}`
                : this.fillColor,
            'fill-opacity': `${this.fillOpacity}`,
            'stroke': this.strokeColor,
            'stroke-dasharray': this.strokeDashArray.join(' '),
            'stroke-linecap': this.strokeLinecap,
            'stroke-linejoin': this.strokeLinejoin,
            'stroke-opacity': `${this.strokeOpacity}`,
            'stroke-width': `${this.strokeWidth}`,
            ...(
                this.props.className && {
                    class: this.props.className
                }
            )
        });

    }

    protected createTexture(texture: Texture) {

        this.patternId = `${this.id}__texture`;

        this.pattern = document.createElementNS(SVG_NAMESPACE, SVG_ELEMENTS.pattern);

        addSVGProperties(this.pattern, {
            'id': this.patternId,
            'preserveAspectRatio': 'none',
            'patternUnits': 'userSpaceOnUse'
        });

        const image = document.createElementNS(SVG_NAMESPACE, SVG_ELEMENTS.image);

        addSVGProperties(image, {
            'href': texture.url,
            'x': '0',
            'y': '0',
            'preserveAspectRatio': 'none'
        });

        if (texture.pixelated) {
            addSVGProperties(image, {
                'style': 'image-rendering: pixelated'
            });
        }
        this.pattern.appendChild(image);
    }

    private _updateTexture() {
        const texture = this.props.texture!;
        const image = this.pattern!.firstChild as SVGImageElement;
        addSVGProperties(image, {
            'href': texture.url
        });
        if (texture.pixelated) {
            addSVGProperties(image, {
                'style': 'image-rendering: pixelated'
            });
        } else {
            image.removeAttribute('style');
        }
        this.update();
    }

    private _removeTexture() {
        if (this.pattern) {
            if (this.pattern.parentNode) {
                this.pattern.parentNode.removeChild(this.pattern);
            }
            this.pattern = undefined;
            this.patternId = undefined;
        }
        this.props.texture = undefined;
        addSVGProperties(this.element, {
            'fill': this.fillColor
        });
    }

    protected props: IsometricGraphicProps;

    protected patternId?: string;
    protected pattern?: SVGPatternElement;
    protected animations!: SVGAnimationObject[];
    protected abstract updateSubClassAnimations(): void;

    protected addAnimationBasicProperties(attributeName: string, animation: SVGAnimationObject): void {
        addSVGProperties(animation.element!, {
            repeatCount: `${animation.repeat || 'indefinite'}`,
            attributeName,
            dur: `${animation.duration || 1}s`
        });
    }

    protected updateAnimations(): void {

        this.animations.forEach((animation: SVGAnimationObject): void => {

            const isNativeSVGProperty = isSVGProperty(animation.property);

            if (isNativeSVGProperty) {

                const property = getSVGProperty(animation.property);

                animation.element = document.createElementNS(SVG_NAMESPACE, SVG_ELEMENTS.animate) as SVGAnimateElement;

                this.element.appendChild(animation.element);

                this.addAnimationBasicProperties(property, animation);

                const properties = getAnimationProperties(
                    (value: string | number) => `${value}`,
                    animation
                );

                addSVGProperties(
                    animation.element,
                    properties
                );

            }
        });

        this.updateSubClassAnimations();

    }

    protected updatePatternTransform(
        corner: IsometricPoint,
        planeView: IsometricPlaneView | undefined
    ) {
        if (this.props.texture && this.pattern) {
            const texture = this.props.texture;
            const height = texture.height
                ? `${texture.height * this.data.scale}`
                : '100%';
            const width = texture.width
                ? `${texture.width * this.data.scale}`
                : '100%';
            const shift = getPointFromIsometricPoint(
                0,
                0,
                {
                    r: texture.shift?.right || 0,
                    l: texture.shift?.left || 0,
                    t: texture.shift?.top || 0
                },
                this.data.scale
            );
            const transform = getPatternTransform(
                {
                    x: round(corner.x + shift.x, DECIMALS),
                    y: round(corner.y + shift.y, DECIMALS)
                },
                texture.planeView ?? planeView,
                texture.scale,
                texture.rotation
            );
            addSVGProperties(
                this.pattern,
                {
                    'patternTransform': transform,
                    'height': height,
                    'width': width
                }
            );
            addSVGProperties(
                this.pattern.firstChild as SVGImageElement,
                {
                    'height': height,
                    'width': width
                }
            );
        }
    }

    // id
    public get id(): string {
        return this._id;
    }

    public set id(value: string) {
        this.setId(value);
        if (this.pattern) {
            this.patternId = `${this.id}__texture`;
            addSVGProperties(this.pattern, {
                'id': this.patternId
            });
            addSVGProperties(this.element, {
                'fill': `url(#${this.patternId}) ${this.fillColor}`
            });
        }
    }

    // fillColor
    public get fillColor(): string {
        return this.props.fillColor!;
    }

    public set fillColor(value: string) {
        this.props.fillColor = value;
        addSVGProperties(this.element, {
            'fill': this.props.texture
                ? `url(#${this.patternId}) ${this.fillColor}`
                : this.fillColor
        });
    }

    // fillOpacity
    public get fillOpacity(): number {
        return this.props.fillOpacity!;
    }

    public set fillOpacity(value: number) {
        this.props.fillOpacity = value;
        addSVGProperties(this.element, { 'fill-opacity': `${this.fillOpacity}` });
    }

    // texture
    public set texture(value: Texture) {
        if (this.props.texture) {
            this.props.texture = value;
            this._updateTexture();
        } else {
            this.props.texture = value;
            this.createTexture(this.props.texture);
            addSVGProperties(this.element, {
                'fill': `url(#${this.patternId}) ${this.fillColor}`
            });
            this.attachPattern();
            this.update();
        }
    }

    public get texture(): Texture | undefined {
        return this.props.texture;
    }

    // strokeColor
    public get strokeColor(): string {
        return this.props.strokeColor!;
    }

    public set strokeColor(value: string) {
        this.props.strokeColor = value;
        addSVGProperties(this.element, { 'stroke': this.strokeColor });
    }

    // strokeDashArray
    public get strokeDashArray(): number[] {
        return this.props.strokeDashArray!;
    }

    public set strokeDashArray(value: number[]) {
        this.props.strokeDashArray = value;
        addSVGProperties(this.element, { 'stroke-dasharray': this.strokeDashArray.join(' ') });
    }

    // strokeLinecap
    public get strokeLinecap(): StrokeLinecap {
        return this.props.strokeLinecap!;
    }

    public set strokeLinecap(value: StrokeLinecap) {
        this.props.strokeLinecap = LineCap[value];
        addSVGProperties(this.element, { 'stroke-linecap': this.strokeLinecap });
    }

    // strokeLinejoin
    public get strokeLinejoin(): StrokeLinejoin {
        return this.props.strokeLinejoin!;
    }

    public set strokeLinejoin(value: StrokeLinejoin) {
        this.props.strokeLinejoin = LineJoin[value];
        addSVGProperties(this.element, { 'stroke-linejoin': this.strokeLinejoin });
    }

    // strokeOpacity
    public get strokeOpacity(): number {
        return this.props.strokeOpacity!;
    }

    public set strokeOpacity(value: number) {
        this.props.strokeOpacity = value;
        addSVGProperties(this.element, { 'stroke-opacity': `${this.strokeOpacity}` });
    }

    // strokeWidth
    public get strokeWidth(): number {
        return this.props.strokeWidth!;
    }

    public set strokeWidth(value: number) {
        this.props.strokeWidth = value;
        addSVGProperties(this.element, { 'stroke-width': `${this.strokeWidth}` });
    }

    // className
    public get className(): string {
        return this.props.className ?? '';
    }

    public set className(value: string) {
        this.props.className = value;
        addSVGProperties(this.element, {
            'class': this.props.className
        });
    }

    public getPattern(): SVGPatternElement | undefined {
        return this.pattern;
    }

    // Inserts the pattern into the nearest SVG ancestor (the container
    // holding the graphic element) when the graphic is already attached
    protected attachPattern(): void {
        if (this.pattern && !this.pattern.parentNode) {
            let parent: Node | null = this.element.parentNode;
            while (parent && parent.constructor.name !== 'SVGSVGElement') {
                parent = parent.parentNode;
            }
            if (parent) {
                parent.insertBefore(this.pattern, parent.firstChild);
            }
        }
    }

    public removeTexture(): this {
        if (this.props.texture) {
            this._removeTexture();
            this.update();
        }
        return this;
    }

    public updateTexture(value: Partial<Texture>): this {
        const hasTexture = !!this.props.texture;
        if (hasTexture || value.url) {
            const { shift, rotation, ...newProps } = value;
            this.props.texture = hasTexture
                ? {
                    ...this.props.texture!,
                    ...newProps
                }
                : { ...newProps } as Texture;
            if (shift) {
                this.props.texture.shift = {
                    ...(this.props.texture.shift || {}),
                    ...shift
                };
            }
            if (rotation) {
                this.props.texture.rotation = rotation;
            }
            if (hasTexture) {
                this._updateTexture();
            } else {
                this.createTexture(this.props.texture);
                addSVGProperties(this.element, {
                    'fill': `url(#${this.patternId}) ${this.fillColor}`
                });
                this.attachPattern();
                this.update();
            }
        }
        return this;
    }

    public addAnimation(animation: SVGAnimation): this {
        this.animations.push({ ...animation });
        this.update();
        return this;
    }

    public removeAnimationByIndex(index: number): this {

        if (index >= 0 && index < this.animations.length) {

            const animation = this.animations.splice(index, 1)[0];

            if (animation.element && animation.element.parentNode) {
                animation.element.parentNode.removeChild(animation.element);
            }

        }

        return this;

    }

    public removeAnimations(): this {

        const animations = this.animations.splice(0);

        animations.forEach((animation: SVGAnimationObject): void => {
            if (animation.element && animation.element.parentNode) {
                animation.element.parentNode.removeChild(animation.element);
            }
        });

        return this;
    }

}