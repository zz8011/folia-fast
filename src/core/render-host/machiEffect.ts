// Machi 效果的 Tracer Bullet：纯声明式描述符，WGSL / GLSL 300 es / Canvas2D 三后端共用一套参数。
import type { EffectDescriptor, UniformParamSpec } from './registry.ts';
export const MACHI_UNIFORMS: readonly UniformParamSpec[] = [
    { name: 'rms', type: 'f32', default: 0, min: 0, max: 1 },
    { name: 'spectralFlux', type: 'f32', default: 0, min: 0, max: 1 },
    { name: 'beatPhase', type: 'f32', default: 0, min: 0, max: 1 },
    { name: 'visualGain', type: 'f32', default: 1, min: 0, max: 4 },
    { name: 'lyricBreath', type: 'f32', default: 0, min: 0, max: 1 },
    { name: 'hueShift', type: 'f32', default: 210, min: 0, max: 360 },
    { name: 'ringCount', type: 'f32', default: 5, min: 1, max: 16 },
    { name: 'glowIntensity', type: 'f32', default: 0.6, min: 0, max: 2 },
];
const WGSL = `struct MachiUniforms { rms: f32, spectralFlux: f32, beatPhase: f32, visualGain: f32, lyricBreath: f32, hueShift: f32, ringCount: f32, glowIntensity: f32 };
@group(0) @binding(0) var<uniform> u: MachiUniforms;
struct VsOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = vec2f(f32((idx << 1u) & 2u), f32(idx & 2u));
  var out: VsOut;
  out.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = p;
  return out; }
fn hsl(h: f32, s: f32, l: f32) -> vec3f { let k = vec3f(0.0, 8.0, 4.0); let a = s * min(l, 1.0 - l);
  return l - a * clamp(abs(((h / 30.0 + k) % 12.0) - 6.0) - 3.0, vec3f(-1.0), vec3f(1.0)); }
@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let d = length(uv - vec2f(0.5)) * 2.0;
  let wave = 0.5 + 0.5 * sin(d * max(u.ringCount, 1.0) - u.beatPhase * 6.2831);
  let ring = smoothstep(0.92, 0.98, wave) * (1.0 - d) * u.visualGain;
  let glow = max(0.0, 1.0 - d) * u.glowIntensity * (0.4 + u.rms);
  return vec4f(hsl(u.hueShift + u.spectralFlux * 120.0, 0.8, 0.35 + u.lyricBreath * 0.3) * (ring + glow), 1.0); }`;
const VERT = `#version 300 es
out vec2 vUv;
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); vUv = p; gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;
const FRAG = `#version 300 es
precision highp float;
layout(std140) uniform MachiUniforms { float rms; float spectralFlux; float beatPhase; float visualGain; float lyricBreath; float hueShift; float ringCount; float glowIntensity; } u;
in vec2 vUv; out vec4 outColor;
vec3 hsl(float h, float s, float l) { vec3 k = vec3(0.0, 8.0, 4.0); float a = s * min(l, 1.0 - l);
  return l - a * clamp(abs(mod(h / 30.0 + k, 12.0) - 6.0) - 3.0, -1.0, 1.0); }
void main() { float d = length(vUv - vec2(0.5)) * 2.0; float wave = 0.5 + 0.5 * sin(d * max(u.ringCount, 1.0) - u.beatPhase * 6.2831);
  float ring = smoothstep(0.92, 0.98, wave) * (1.0 - d) * u.visualGain;
  float glow = max(0.0, 1.0 - d) * u.glowIntensity * (0.4 + u.rms);
  outColor = vec4(hsl(u.hueShift + u.spectralFlux * 120.0, 0.8, 0.35 + u.lyricBreath * 0.3) * (ring + glow), 1.0); }`;
type MachiCanvas2d = Pick<CanvasRenderingContext2D, 'save' | 'restore' | 'clearRect' | 'beginPath' | 'arc' | 'stroke' | 'fill' | 'createRadialGradient' | 'globalCompositeOperation' | 'strokeStyle' | 'lineWidth' | 'fillStyle'>;
function drawMachi(ctx: unknown, slab: Float32Array, width: number, height: number, timeSec: number): void {
    const c = ctx as MachiCanvas2d;
    const rms = slab[0], flux = slab[1], beat = slab[2], gain = slab[3], breath = slab[4], hue = slab[5], ringCount = slab[6], glow = slab[7];
    const cx = width / 2, cy = height / 2, base = Math.min(width, height) * 0.18, count = Math.max(1, Math.floor(ringCount));
    c.save();
    c.clearRect(0, 0, width, height);
    c.globalCompositeOperation = 'lighter';
    for (let i = 0; i < count; i += 1) {
        const phase = (timeSec * 0.35 + i / count) % 1;
        c.beginPath();
        c.arc(cx, cy, base * (1 + phase * 2.4) * (1 + rms * 0.35 * gain), 0, Math.PI * 2);
        c.strokeStyle = `hsla(${(hue + i * 24 + flux * 90) % 360} 80% ${55 + breath * 20}% / ${Math.max(0, 1 - phase) * (0.18 + beat * 0.35)})`;
        c.lineWidth = 1 + beat * 2 + glow * 2;
        c.stroke();
    }
    const glowRadius = base * (0.6 + rms * 0.9 + glow * 0.4), grad = c.createRadialGradient(cx, cy, 0, cx, cy, glowRadius);
    grad.addColorStop(0, `hsla(${(hue + flux * 60) % 360} 90% 65% / ${0.16 + beat * 0.3})`);
    grad.addColorStop(1, 'hsla(0 0% 0% / 0)');
    c.fillStyle = grad;
    c.beginPath();
    c.arc(cx, cy, glowRadius, 0, Math.PI * 2);
    c.fill();
    c.restore();
}
export const machiEffect: EffectDescriptor = {
    id: 'machi', version: 1, requiredBackend: 'canvas2d',
    wgslSource: WGSL, glslVertSource: VERT, glslFragSource: FRAG, uniforms: MACHI_UNIFORMS, renderCanvas2d: drawMachi,
};
