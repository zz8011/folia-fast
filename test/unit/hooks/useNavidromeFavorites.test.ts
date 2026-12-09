// @vitest-environment jsdom
import React, { act } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSource } from '../helpers/sourceText';

// test/unit/hooks/useNavidromeFavorites.test.ts
// Navidrome 的红心歌（src/hooks/useNavidromeFavorites.ts）：挂载时、服务器开关切换时、它的设置弹窗每次关上时，
// 把服务器上的收藏重新对一遍；服务器关着就清空，连服务都不加载；拉不到就留着原来那份并说一声。

const service = vi.hoisted(() => ({
    getNavidromeConfig: vi.fn<() => { id: string } | null>(),
    getStarred2: vi.fn<(config: { id: string }) => Promise<Array<{ id: string }> | null>>(),
}));

vi.mock('@/services/navidromeService', () => ({
    getNavidromeConfig: service.getNavidromeConfig,
    navidromeApi: { getStarred2: service.getStarred2 },
}));

const { useNavidromeFavorites } = await import('@/hooks/useNavidromeFavorites');

type Input = Parameters<typeof useNavidromeFavorites>[0];
type SetStarred = Dispatch<SetStateAction<Set<string>>>;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;

/** 挂上 hook，交回一个换入参再渲染的函数。 */
const mount = (input: Input) => {
    function Probe({ current }: { current: Input }) {
        useNavidromeFavorites(current);
        return null;
    }
    root = createRoot(document.createElement('div'));
    act(() => root!.render(React.createElement(Probe, { current: input })));
    return (next: Input) => act(() => root!.render(React.createElement(Probe, { current: next })));
};

/** 等上一次渲染发起的加载跑完：动态 import 与请求都不在那一次渲染里。 */
const settle = async () => {
    for (let turn = 0; turn < 3; turn += 1) {
        await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
    }
};

/** 交给 setter 的每一个集合，按先后。 */
const starredSets = (setStarred: SetStarred) => (
    vi.mocked(setStarred).mock.calls.map(([next]) => next as Set<string>)
);

const config = { id: 'server' };

/** 服务器开着、设置弹窗没开的一份入参，带上这一次要换的东西。 */
const input = (overrides: Partial<Input> = {}): Input => ({
    navidromeEnabled: true,
    settingsModalOpen: false,
    setStarredNavidromeSongIds: vi.fn<SetStarred>(),
    ...overrides,
});

beforeEach(() => {
    service.getNavidromeConfig.mockReset();
    service.getStarred2.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    vi.restoreAllMocks();
});

describe('useNavidromeFavorites', () => {
    it('loads the starred songs when mounted with the server on, and keeps their ids as a set', async () => {
        service.getNavidromeConfig.mockReturnValue(config);
        service.getStarred2.mockResolvedValue([{ id: 'a' }, { id: 'b' }, { id: 'a' }]);
        const setStarred = vi.fn<SetStarred>();
        mount(input({ setStarredNavidromeSongIds: setStarred }));
        await settle();

        expect(service.getStarred2).toHaveBeenCalledOnce();
        expect(service.getStarred2).toHaveBeenCalledWith(config);
        expect(starredSets(setStarred)).toEqual([new Set(['a', 'b'])]);
    });

    it('clears the starred set with the server off, and asks the server for nothing', async () => {
        const setStarred = vi.fn<SetStarred>();
        mount(input({ navidromeEnabled: false, setStarredNavidromeSongIds: setStarred }));
        await settle();

        expect(starredSets(setStarred)).toEqual([new Set()]);
        expect(service.getNavidromeConfig).not.toHaveBeenCalled();
        expect(service.getStarred2).not.toHaveBeenCalled();
    });

    it('keeps what it was given when the server is on but not configured', async () => {
        service.getNavidromeConfig.mockReturnValue(null);
        const setStarred = vi.fn<SetStarred>();
        mount(input({ setStarredNavidromeSongIds: setStarred }));
        await settle();

        expect(service.getNavidromeConfig).toHaveBeenCalledOnce();
        expect(service.getStarred2).not.toHaveBeenCalled();
        expect(setStarred).not.toHaveBeenCalled();
    });

    it('reads an empty answer as no favorites', async () => {
        service.getNavidromeConfig.mockReturnValue(config);
        service.getStarred2.mockResolvedValue(null);
        const setStarred = vi.fn<SetStarred>();
        mount(input({ setStarredNavidromeSongIds: setStarred }));
        await settle();

        expect(starredSets(setStarred)).toEqual([new Set()]);
    });

    it('keeps the last set and says so in the console when the server cannot be reached', async () => {
        const failure = new Error('offline');
        service.getNavidromeConfig.mockReturnValue(config);
        service.getStarred2.mockRejectedValue(failure);
        const setStarred = vi.fn<SetStarred>();
        mount(input({ setStarredNavidromeSongIds: setStarred }));
        await settle();

        expect(setStarred).not.toHaveBeenCalled();
        expect(console.warn).toHaveBeenCalledOnce();
        expect(vi.mocked(console.warn).mock.calls[0]).toEqual(['[App] Failed to load Navidrome favorites:', failure]);
    });

    it('loads again each time the settings dialog closes, and only then', async () => {
        service.getNavidromeConfig.mockReturnValue(config);
        service.getStarred2.mockResolvedValue([]);
        const rerender = mount(input());
        await settle();
        expect(service.getStarred2).toHaveBeenCalledTimes(1);

        // Opening it is not a change to pick up.
        rerender(input({ settingsModalOpen: true }));
        await settle();
        expect(service.getStarred2).toHaveBeenCalledTimes(1);

        rerender(input());
        await settle();
        expect(service.getStarred2).toHaveBeenCalledTimes(2);

        // Still closed: the close that was just answered is not a new one.
        rerender(input());
        await settle();
        expect(service.getStarred2).toHaveBeenCalledTimes(2);

        // Once more around, so that "closed" and "just closed" do not read the same.
        rerender(input({ settingsModalOpen: true }));
        await settle();
        rerender(input());
        await settle();
        expect(service.getStarred2).toHaveBeenCalledTimes(3);
    });

    it('reloads on the first close of a dialog that was already open when the hook mounted', async () => {
        service.getNavidromeConfig.mockReturnValue(config);
        service.getStarred2.mockResolvedValue([]);
        const rerender = mount(input({ settingsModalOpen: true }));
        await settle();
        expect(service.getStarred2).toHaveBeenCalledTimes(1);

        rerender(input());
        await settle();
        expect(service.getStarred2).toHaveBeenCalledTimes(2);
    });

    it('does not reload on close while the server is off', async () => {
        service.getNavidromeConfig.mockReturnValue(config);
        service.getStarred2.mockResolvedValue([{ id: 'a' }]);
        const setStarred = vi.fn<SetStarred>();
        const open = { settingsModalOpen: true, setStarredNavidromeSongIds: setStarred };
        const rerender = mount(input(open));
        await settle();

        rerender(input({ ...open, navidromeEnabled: false }));
        await settle();
        expect(starredSets(setStarred)).toEqual([new Set(['a']), new Set()]);

        rerender(input({ setStarredNavidromeSongIds: setStarred, navidromeEnabled: false }));
        await settle();
        // Closing it picks up nothing while the server is off: not even the empty set again.
        expect(starredSets(setStarred)).toEqual([new Set(['a']), new Set()]);
        expect(service.getStarred2).toHaveBeenCalledTimes(1);
    });

    it('clears when the server is switched off, and loads afresh when it is switched back on', async () => {
        service.getNavidromeConfig.mockReturnValue(config);
        service.getStarred2.mockResolvedValue([{ id: 'a' }]);
        const setStarred = vi.fn<SetStarred>();
        const rerender = mount(input({ setStarredNavidromeSongIds: setStarred }));
        await settle();

        rerender(input({ navidromeEnabled: false, setStarredNavidromeSongIds: setStarred }));
        await settle();
        expect(starredSets(setStarred)).toEqual([new Set(['a']), new Set()]);

        service.getStarred2.mockResolvedValue([{ id: 'a' }, { id: 'c' }]);
        rerender(input({ setStarredNavidromeSongIds: setStarred }));
        await settle();
        expect(service.getStarred2).toHaveBeenCalledTimes(2);
        expect(starredSets(setStarred)).toEqual([new Set(['a']), new Set(), new Set(['a', 'c'])]);
    });
});

describe('what App hands it', () => {
    const app = readSource('src/App.tsx');

    it('mounts the hook with the server switch, its settings dialog and the setter of the starred set', () => {
        expect(app).toMatch(/import \{ useNavidromeFavorites \} from '\.\/hooks\/useNavidromeFavorites';/);
        expect(app).toMatch(/useNavidromeFavorites\(\{\s*navidromeEnabled,\s*settingsModalOpen: settingsModalState\.isOpen,\s*setStarredNavidromeSongIds,\s*\}\);/);
    });

    it('no longer keeps the starred set in step itself', () => {
        expect(app).not.toMatch(/loadNavidromeFavorites/);
        expect(app).not.toMatch(/getStarred2\(/);
    });
});
