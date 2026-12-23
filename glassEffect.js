import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

const UNIFORM_DECLS = `
uniform float u_w;
uniform float u_h;
uniform float u_r_top;
uniform float u_r_bottom;
uniform float u_mode;
uniform float u_shape;
uniform float u_phase;
uniform float u_motion;
uniform float u_px;
uniform float u_py;
uniform float u_pactive;

float linotchSdf(vec2 p, vec2 size, float rTop, float rBottom, float shape) {
    float halfW = size.x * 0.5;
    float px = abs(p.x - halfW);
    float py = p.y;

    if (shape >= 0.5) {
        // Floating pill / rounded rectangle (independent top & bottom corner radii)
        float rB = clamp(rBottom, 0.0, min(halfW, size.y));
        float rT = clamp(rTop, 0.0, min(halfW, size.y - rB));

        if (rT > 0.0 && py < rT && px > halfW - rT) {
            return length(vec2(px - (halfW - rT), py - rT)) - rT;
        }
        if (rB > 0.0 && py > size.y - rB && px > halfW - rB) {
            return length(vec2(px - (halfW - rB), py - (size.y - rB))) - rB;
        }
        return max(px - halfW, max(-py, py - size.y));
    }

    float halfBody = max(1.0, halfW - rTop);
    float rB = max(0.0, rBottom);

    if (rTop > 0.0 && py < rTop) {
        float dConcave = rTop - length(vec2(px - halfW, py - rTop));
        return max(dConcave, py - size.y);
    }

    if (rB > 0.0 && py > size.y - rB && px > halfBody - rB) {
        return length(vec2(px - (halfBody - rB), py - (size.y - rB))) - rB;
    }

    return max(px - halfBody, py - size.y);
}

float linotchHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
`;

function buildFragmentBody(samplerName) {
    return `
    vec2 size = max(vec2(u_w, u_h), vec2(2.0, 2.0));
    vec2 uv = cogl_tex_coord_in[0].st;
    vec2 p = uv * size;

    float d = linotchSdf(p, size, u_r_top, u_r_bottom, u_shape);
    float alpha = 1.0 - smoothstep(-0.85, 0.85, d);

    if (alpha <= 0.001) {
        cogl_color_out = vec4(0.0, 0.0, 0.0, 0.0);
    } else {
        float topFade = u_shape >= 0.5 ? 1.0 : smoothstep(0.0, 7.0, p.y);
        float bottomMask = u_r_bottom > 0.5 ? 1.0 : (1.0 - smoothstep(size.y - 3.0, size.y, p.y));
        float edgeHighlight = smoothstep(-2.4, -0.3, d) * (1.0 - smoothstep(-0.3, 0.65, d)) * topFade * bottomMask;

        if (u_mode < 1.5) {
            // Frosted Glass: smooth blurred live backdrop with dark obsidian frost tint + micro-grain
            vec3 bg = texture2D(${samplerName}, clamp(uv, vec2(0.002), vec2(0.998))).rgb;
            float grain = (linotchHash(floor(p) + vec2(3.7, 1.3)) - 0.5) * 0.032;

            // Slight top-to-bottom subtle dark glass depth gradient
            float depthGrad = mix(0.68, 0.58, uv.y);
            vec3 frostBase = vec3(0.032, 0.036, 0.046);
            vec3 col = mix(bg * 0.88, frostBase, depthGrad) + vec3(grain);

            // Soft inner frost bevel along curved notch rim
            col += vec3(0.22, 0.24, 0.28) * edgeHighlight;
            // Very subtle top surface reflection
            col += vec3(0.045, 0.05, 0.06) * (1.0 - smoothstep(0.0, size.y * 0.45, p.y));

            col = clamp(col, 0.0, 1.0);
            cogl_color_out = vec4(col * alpha, alpha);
        } else {
            // Liquid Glass: real refractive curved lens + chromatic dispersion + motion/pointer fluid morphing
            float eps = 1.0;
            float dx = linotchSdf(p + vec2(eps, 0.0), size, u_r_top, u_r_bottom, u_shape)
                     - linotchSdf(p - vec2(eps, 0.0), size, u_r_top, u_r_bottom, u_shape);
            float dy = linotchSdf(p + vec2(0.0, eps), size, u_r_top, u_r_bottom, u_shape)
                     - linotchSdf(p - vec2(0.0, eps), size, u_r_top, u_r_bottom, u_shape);
            vec2 grad = vec2(dx, dy);
            float gradLen = length(grad);
            vec2 normal = gradLen > 0.0001 ? grad / gradLen : vec2(0.0, 1.0);

            float inset = max(0.0, -d);
            float rimW = clamp(min(size.x, size.y) * 0.30, 12.0, 30.0);
            float rimCurve = pow(clamp(1.0 - inset / rimW, 0.0, 1.0), 1.9);

            // Smooth organic liquid distortion wave amplified while notch expands/moves
            float motionBoost = 1.0 + u_motion * 2.4;
            vec2 wave = vec2(
                sin(p.y * 0.065 + u_phase * 2.2 + p.x * 0.018),
                cos(p.x * 0.050 - u_phase * 1.9 + p.y * 0.024)
            );
            vec2 wave2 = vec2(
                cos(p.x * 0.032 + p.y * 0.042 + u_phase * 1.4),
                sin(p.y * 0.038 - p.x * 0.026 - u_phase * 1.7)
            );

            // Subtle interactive liquid lens under pointer when hovering
            vec2 pVec = p - vec2(u_px, u_py);
            float pDist = length(pVec);
            float pLens = exp(-pDist * 0.024) * u_pactive;
            vec2 pDir = pDist > 0.5 ? pVec / pDist : vec2(0.0);

            // Combine convex rim refraction + interior fluid ripple + pointer bulge
            vec2 edgeRefract = -normal * rimCurve * (16.0 + 10.0 * u_motion) * topFade;
            vec2 fluidRefract = (wave * 2.8 + wave2 * 1.8) * motionBoost * (0.45 + 0.55 * rimCurve);
            vec2 pointerRefract = pDir * pLens * 9.0;
            vec2 totalRefractPx = edgeRefract + fluidRefract + pointerRefract;

            // Chromatic dispersion: bend R, G, B at slightly different refractive indices
            vec2 dispScale = totalRefractPx / size;
            vec2 uvR = clamp(uv + dispScale * 1.24, vec2(0.002), vec2(0.998));
            vec2 uvG = clamp(uv + dispScale * 1.00, vec2(0.002), vec2(0.998));
            vec2 uvB = clamp(uv + dispScale * 0.76, vec2(0.002), vec2(0.998));

            vec3 refracted = vec3(
                texture2D(${samplerName}, uvR).r,
                texture2D(${samplerName}, uvG).g,
                texture2D(${samplerName}, uvB).b
            );

            // Gently boost chroma of refracted light so colors behind dark liquid glass stay vivid
            float luma = dot(refracted, vec3(0.299, 0.587, 0.114));
            vec3 vividBg = mix(vec3(luma), refracted, 1.32);

            // Deep dark liquid glass absorption tint (keeps text crisp while letting morphing light glow through)
            vec3 darkGlassTint = vec3(0.016, 0.020, 0.030);
            float tintMix = mix(0.58, 0.42, rimCurve);
            vec3 col = mix(vividBg * 0.96, darkGlassTint, tintMix);

            // Internal luminous caustic band along curved edges picking up refracted light colors
            float causticBand = (1.0 - smoothstep(2.2, 10.0, inset)) * smoothstep(0.0, 2.4, inset) * topFade * bottomMask;
            col += (vividBg * 0.38 + vec3(0.08, 0.10, 0.14)) * causticBand;

            // Moving diagonal specular sheen sweeping smoothly as the notch morphs
            float sheenCoord = uv.x * 1.15 + uv.y * 0.65 - 0.55 - sin(u_phase * 1.35) * 0.25;
            float sheen = exp(-sheenCoord * sheenCoord * 18.0) * (0.065 + 0.085 * u_motion) * topFade;
            col += vec3(0.75, 0.85, 1.0) * sheen;

            // Pointer liquid specular glint
            col += vec3(0.18, 0.22, 0.28) * pLens;

            // Crisp Fresnel glass rim highlight weighted by directional specular angle
            float directionalRim = 0.55 + 0.45 * clamp(dot(normal, normalize(vec2(-0.45, 0.89))), 0.0, 1.0);
            col += (vec3(0.38, 0.44, 0.54) + vividBg * 0.25) * edgeHighlight * directionalRim;

            col = clamp(col, 0.0, 1.0);
            cogl_color_out = vec4(col * alpha, alpha);
        }
    }
`;
}

let _NotchGlslEffectClass = null;
let _NotchShaderEffectClass = null;

function getGlslEffectClass() {
    if (_NotchGlslEffectClass)
        return _NotchGlslEffectClass;

    if (typeof Shell.GLSLEffect !== 'function')
        return null;

    _NotchGlslEffectClass = GObject.registerClass(
        class LinotchGlslGlassEffect extends Shell.GLSLEffect {
            _init() {
                super._init();
                this._locs = {
                    u_w: this.get_uniform_location('u_w'),
                    u_h: this.get_uniform_location('u_h'),
                    u_r_top: this.get_uniform_location('u_r_top'),
                    u_r_bottom: this.get_uniform_location('u_r_bottom'),
                    u_mode: this.get_uniform_location('u_mode'),
                    u_shape: this.get_uniform_location('u_shape'),
                    u_phase: this.get_uniform_location('u_phase'),
                    u_motion: this.get_uniform_location('u_motion'),
                    u_px: this.get_uniform_location('u_px'),
                    u_py: this.get_uniform_location('u_py'),
                    u_pactive: this.get_uniform_location('u_pactive'),
                };
            }

            vfunc_build_pipeline() {
                const hook =
                    Shell.SnippetHook !== undefined
                        ? Shell.SnippetHook.FRAGMENT
                        : Cogl.SnippetHook.FRAGMENT;
                this.add_glsl_snippet(
                    hook,
                    UNIFORM_DECLS,
                    buildFragmentBody('cogl_sampler0'),
                    false
                );
            }

            setParams(params) {
                for (const [name, val] of Object.entries(params)) {
                    const loc = this._locs[name];
                    if (loc !== undefined && loc >= 0)
                        this.set_uniform_float(loc, 1, [val]);
                }
                this.queue_repaint();
            }
        }
    );

    return _NotchGlslEffectClass;
}

function getShaderEffectClass() {
    if (_NotchShaderEffectClass)
        return _NotchShaderEffectClass;

    const fullSource = `
uniform sampler2D tex;
${UNIFORM_DECLS}
void main() {
${buildFragmentBody('tex')}
}
`;

    _NotchShaderEffectClass = GObject.registerClass(
        class LinotchShaderGlassEffect extends Clutter.ShaderEffect {
            _init() {
                super._init({shader_type: Clutter.ShaderType.FRAGMENT_SHADER});
                this.set_shader_source(fullSource);
                this._floatVal = new GObject.Value();
                this._floatVal.init(GObject.TYPE_FLOAT);
            }

            setParams(params) {
                for (const [name, val] of Object.entries(params)) {
                    this._floatVal.set_float(val);
                    this.set_uniform_value(name, this._floatVal);
                }
                this.queue_repaint();
            }
        }
    );

    return _NotchShaderEffectClass;
}

export function createGlassEffect() {
    const GlslClass = getGlslEffectClass();
    if (GlslClass) {
        try {
            return new GlslClass();
        } catch (_e) {
            // Fall through to Clutter.ShaderEffect
        }
    }

    try {
        const ShaderClass = getShaderEffectClass();
        return new ShaderClass();
    } catch (_e) {
        return null;
    }
}

export function createBackdropBlur(radiusPx) {
    try {
        const blur = new Shell.BlurEffect({
            mode: Shell.BlurMode.ACTOR,
            brightness: 1.0,
        });
        if ('radius' in blur)
            blur.radius = radiusPx;
        else if ('sigma' in blur)
            blur.sigma = Math.max(1, Math.round(radiusPx / 2));
        return blur;
    } catch (_e) {
        return null;
    }
}

export function setBlurRadius(blur, radiusPx) {
    if (!blur)
        return;
    try {
        if ('radius' in blur)
            blur.radius = radiusPx;
        else if ('sigma' in blur)
            blur.sigma = Math.max(1, Math.round(radiusPx / 2));
    } catch (_e) {
        // Ignore
    }
}
