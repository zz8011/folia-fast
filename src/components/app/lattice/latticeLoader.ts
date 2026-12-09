import type LatticeComponent from './Lattice';

// src/components/app/lattice/latticeLoader.ts — Lattice 的 chunk 只在这一处 import：墙层用它建 lazy 组件，翻牌交接的 hook 用它在空闲时预取。

export const loadLattice = (): Promise<{ default: typeof LatticeComponent }> => import('./Lattice');
