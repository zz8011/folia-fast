// src/core/math-state/index.ts
// Wave 1B 顶级数学引擎统一导出：零分配 DSP / CTMC-HMM / 临界阻尼动力学 / 扁平状态观测引擎。
export { Float32Ring, createInPlaceFft, computeRms, computeSpectralFlux, circularMeanConfidence } from './ring.ts';
export type { InPlaceFft } from './ring.ts';
export { STATE_COUNT, OBS_DIM, STATE_NAMES, STATE_MEANS, STATE_SIGMAS, createCtmcHmm } from './hmm.ts';
export type { CtmcHmm } from './hmm.ts';
export { CONTROL_CHANNELS, CONTROL_NAMES, clampSpringDt, advanceSpring } from './spring.ts';
export { STATE_LAYOUT, createMathStateEngine } from './observer.ts';
export type { MathStateConfig, MathStateEngine } from './observer.ts';
