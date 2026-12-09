// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNavidromeFavorites, type NavidromeFavoritesDeps } from '@/components/app/favorites/useNavidromeFavorites';
import { mountHook } from '../helpers/probe';

// test/unit/app/favorites/useNavidromeFavorites.test.ts — Navidrome 收藏名单的取数：启用时拉一次、设置弹窗关掉时再拉一次，没配置或服务器出错时名单不动。

const mocks = vi.hoisted(() => ({ getNavidromeConfig: vi.fn(), getStarred2: vi.fn() }));

vi.mock('@/services/navidromeService', () => ({
    getNavidromeConfig: mocks.getNavidromeConfig,
    navidromeApi: { getStarred2: mocks.getStarred2 },
}));

const config = { serverUrl: 'https://example.test', username: 'listener', password: 'secret' };

beforeEach(() => {
    mocks.getNavidromeConfig.mockReturnValue(config);
    mocks.getStarred2.mockResolvedValue([{ id: 'a' }, { id: 'b' }, { id: 'a' }]);
});

afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
});

describe('useNavidromeFavorites', () => {
    it('while Navidrome is off the list is emptied and the server is never asked', () => {
        const set = vi.fn();
        mountHook(() => useNavidromeFavorites({ navidromeEnabled: false, settingsModalOpen: false, setStarredNavidromeSongIds: set }));

        expect(set).toHaveBeenCalledOnce();
        expect(set).toHaveBeenCalledWith(new Set());
        expect(mocks.getNavidromeConfig).not.toHaveBeenCalled();
    });

    it('asks for the starred songs with the saved config and keeps their ids, once each', async () => {
        const set = vi.fn();
        mountHook(() => useNavidromeFavorites({ navidromeEnabled: true, settingsModalOpen: false, setStarredNavidromeSongIds: set }));

        await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());
        expect(mocks.getStarred2).toHaveBeenCalledWith(config);
        expect(set).toHaveBeenCalledWith(new Set(['a', 'b']));
    });

    it('an empty answer is an empty list', async () => {
        mocks.getStarred2.mockResolvedValue([]);
        const set = vi.fn();
        mountHook(() => useNavidromeFavorites({ navidromeEnabled: true, settingsModalOpen: false, setStarredNavidromeSongIds: set }));

        await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());
        expect(set).toHaveBeenCalledWith(new Set());
    });

    it('a server that answers nothing is an empty list too, and nothing is logged about it', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mocks.getStarred2.mockResolvedValue(null);
        const set = vi.fn();
        mountHook(() => useNavidromeFavorites({ navidromeEnabled: true, settingsModalOpen: false, setStarredNavidromeSongIds: set }));

        await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());
        expect(set).toHaveBeenCalledWith(new Set());
        expect(warn).not.toHaveBeenCalled();
    });

    it('with nothing configured the list is left alone', async () => {
        mocks.getNavidromeConfig.mockReturnValue(null);
        const set = vi.fn();
        mountHook(() => useNavidromeFavorites({ navidromeEnabled: true, settingsModalOpen: false, setStarredNavidromeSongIds: set }));

        await vi.waitFor(() => expect(mocks.getNavidromeConfig).toHaveBeenCalledOnce());
        expect(set).not.toHaveBeenCalled();
    });

    it('a failing server is logged and the list is left alone', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mocks.getStarred2.mockRejectedValue(new Error('down'));
        const set = vi.fn();
        mountHook(() => useNavidromeFavorites({ navidromeEnabled: true, settingsModalOpen: false, setStarredNavidromeSongIds: set }));

        await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
        expect(warn).toHaveBeenCalledWith('[App] Failed to load Navidrome favorites:', expect.any(Error));
        expect(set).not.toHaveBeenCalled();
    });

    it('closing the settings window asks again, because favorites may have changed there; opening it does not', async () => {
        let deps: NavidromeFavoritesDeps = { navidromeEnabled: true, settingsModalOpen: false, setStarredNavidromeSongIds: vi.fn() };
        const probe = mountHook(() => useNavidromeFavorites(deps));
        await vi.waitFor(() => expect(mocks.getStarred2).toHaveBeenCalledOnce());

        deps = { ...deps, settingsModalOpen: true };
        probe.rerender();
        await Promise.resolve();
        expect(mocks.getStarred2).toHaveBeenCalledOnce();

        deps = { ...deps, settingsModalOpen: false };
        probe.rerender();
        await vi.waitFor(() => expect(mocks.getStarred2).toHaveBeenCalledTimes(2));
    });

    it('closing it while Navidrome is off asks neither the server nor the list; switching Navidrome on asks at once', async () => {
        const set = vi.fn();
        let deps: NavidromeFavoritesDeps = { navidromeEnabled: false, settingsModalOpen: true, setStarredNavidromeSongIds: set };
        const probe = mountHook(() => useNavidromeFavorites(deps));
        expect(set).toHaveBeenCalledOnce();

        deps = { ...deps, settingsModalOpen: false };
        probe.rerender();
        await Promise.resolve();
        expect(mocks.getNavidromeConfig).not.toHaveBeenCalled();
        expect(set).toHaveBeenCalledOnce();

        deps = { ...deps, navidromeEnabled: true };
        probe.rerender();
        await vi.waitFor(() => expect(mocks.getStarred2).toHaveBeenCalledOnce());
    });

    it('a window already open on the first render counts as open, so closing it asks again', async () => {
        let deps: NavidromeFavoritesDeps = { navidromeEnabled: true, settingsModalOpen: true, setStarredNavidromeSongIds: vi.fn() };
        const probe = mountHook(() => useNavidromeFavorites(deps));
        await vi.waitFor(() => expect(mocks.getStarred2).toHaveBeenCalledOnce());

        deps = { ...deps, settingsModalOpen: false };
        probe.rerender();
        await vi.waitFor(() => expect(mocks.getStarred2).toHaveBeenCalledTimes(2));
    });
});
