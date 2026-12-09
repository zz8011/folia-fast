import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ Lattice: vi.fn() }));

vi.mock('@/components/app/lattice/Lattice', () => ({ default: mocks.Lattice }));

// test/unit/app/lattice/latticeLoader.test.ts — Lattice chunk 的唯一入口：解析出那个模块的默认导出，之后拿到的还是同一份。

describe('loadLattice', () => {
    it('resolves to the Lattice chunk, its default export and all, and to the same module every time', async () => {
        const { loadLattice } = await import('@/components/app/lattice/latticeLoader');

        const first = await loadLattice();
        expect(first.default).toBe(mocks.Lattice);
        expect(await loadLattice()).toBe(first);
    });
});
