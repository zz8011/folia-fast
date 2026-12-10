// render-host 的统一出口：能力协商、声明式效果、单帧时钟、三后端宿主与 Machi Tracer Bullet。
export { CAPS_FORMAT, RENDER_BACKENDS, RenderHostError, backendRank, isRenderBackendId, probeRenderCaps, validateCapsDescriptor } from './caps.ts';
export type { CapsDescriptor, ProbeCanvasLike, RenderBackendId, RenderHostErrorInit, RenderProbeEnv } from './caps.ts';
export { compileUniformLayout, createEffectRegistry } from './registry.ts';
export type { CompiledUniformParam, EffectDescriptor, EffectRegistry, RequiredCaps, UniformParamSpec, UniformSlab, UniformType } from './registry.ts';
export { createFrameClock, createFrameLoop } from './frameLoop.ts';
export type { FrameClock, FrameClockOptions, FrameLoop, FrameLoopOptions, FrameTelemetry } from './frameLoop.ts';
export { createCanvas2dFallbackBackend, createUnifiedRenderHost, createWebGl2Backend, createWebGpuBackend } from './backend.ts';
export type { Canvas2dBackendOptions, GpuDeviceLike, RenderBackend, RenderCanvasLike, RenderHostEnv, ResourceStats, UnifiedRenderHost, UnifiedRenderHostOptions, WebGl2BackendOptions, WebGpuBackendOptions } from './backend.ts';
export { MACHI_UNIFORMS, machiEffect } from './machiEffect.ts';
