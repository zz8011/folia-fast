// src/core/runtime/index.ts
// 核心运行时统一出口：一体化运行时与快照/事件契约。
export { createFoliaCoreRuntime } from './foliaCoreRuntime.ts';
export type {
    ControlSnapshot,
    FoliaCoreRuntime,
    FoliaCoreRuntimeOptions,
    UserEventSignal,
} from './foliaCoreRuntime.ts';
