// @vitest-environment jsdom
import { act, createElement, Suspense } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SongResult } from '@/types';
import AppHostLayers, { type AppHostLayersProps } from '@/components/app/hosts/AppHostLayers';
import { mountView } from '../helpers/probe';

// test/unit/app/hosts/AppHostLayers.test.ts — 应用最外层那排宿主与弹窗：先后顺序、各自拿到什么，以及播放页面板、命令面板、速记簿把手、曲末倒计时这几处的开关。

const h = vi.hoisted(() => {
    const all: Record<string, ReturnType<typeof vi.fn>> = {};
    const make = (name: string) => {
        const component = vi.fn();
        all[name] = component;
        return component;
    };
    // 懒加载的那一块要到首次 import 才求值 mock 工厂：组件得先建好，不然工厂到时建出来的是个没挂实现的。
    const animation = make('AutomixTransitionAnimation');
    return { all, make, animation, loaded: [] as string[] };
});

vi.mock('@/components/app/overlays/AutomixTransitionAnimation', () => {
    h.loaded.push('AutomixTransitionAnimation');
    return { default: h.animation };
});
vi.mock('@/components/modal/LegacyModelsPrompt', () => ({ default: h.make('LegacyModelsPrompt') }));
vi.mock('@/components/ponder/PonderHost', () => ({ default: h.make('PonderHost') }));
vi.mock('@/components/app/PlayerPanel', () => ({ default: h.make('PlayerPanel') }));
vi.mock('@/components/panelTab/ThemeQuickEditor', () => ({ default: h.make('ThemeQuickEditorHost') }));
vi.mock('@/components/app/AddToPlaylistHost', () => ({ default: h.make('AddToPlaylistHost') }));
vi.mock('@/components/app/scratchpad/ScratchpadHost', () => ({ default: h.make('ScratchpadHost') }));
vi.mock('@/components/song-notes/SongNoteProgress', () => ({ SongNotePinHost: h.make('SongNotePinHost') }));
vi.mock('@/components/command-palette/CommandPalette', () => ({ default: h.make('CommandPalette') }));
vi.mock('@/components/app/dialogs/AppDialogs', () => ({ default: h.make('AppDialogs') }));
vi.mock('@/components/login/LoginHost', () => ({ default: h.make('LoginHost') }));
vi.mock('@/components/modal/UserGuideModal', () => ({ UserGuideModal: h.make('UserGuideModal') }));
vi.mock('@/components/modal/ReleaseNotesDialog', () => ({ default: h.make('ReleaseNotesDialog') }));
vi.mock('@/components/modal/playback-entry-view/PlaybackEntryViewPrompt', () => ({ PlaybackEntryViewPrompt: h.make('PlaybackEntryViewPrompt') }));
vi.mock('@/components/local-folder-access/LocalFolderAccessPrompt', () => ({ LocalFolderAccessPrompt: h.make('LocalFolderAccessPrompt') }));
vi.mock('@/components/qishui-retired/QishuiRetiredPrompt', () => ({ QishuiRetiredPrompt: h.make('QishuiRetiredPrompt') }));
vi.mock('@/components/app/playback/AutoLyricSegmentationHost', () => ({ AutoLyricSegmentationHost: h.make('AutoLyricSegmentationHost') }));
vi.mock('@/components/app/overlays/now-playing-toast/TrackEndCountdownHost', () => ({ TrackEndCountdownHost: h.make('TrackEndCountdownHost') }));

const SIGN_OUT = 'signOutDialog';
const song: SongResult = {
    id: 1, name: 'Track', artists: [], album: { id: 1, name: 'Album' }, durationMs: 1000,
} as SongResult;
const localSong = Object.assign({}, song, { isLocal: true, localRef: { songId: 'local-1' } });
const theme = { name: 'theme' };
const playerPanelModel = { name: 'playerPanelModel' };
const commandPaletteContext = { name: 'commandPaletteContext' };
const fn = () => vi.fn();
const palette = {
    activeIndex: 2, activePreview: { preview: true }, activeCommand: { command: true }, availableCommands: [{ id: 'a' }],
    isComposing: false, isExecuting: false, isOpen: true, matches: [{ id: 'm' }], pinnedCommands: [{ id: 'p' }], query: 'qu',
    setActiveCommand: fn(), setActiveIndex: fn(), close: fn(), setIsComposing: fn(), commitQuery: fn(),
    executeActive: fn(), executeMatch: fn(), executePinnedCommand: fn(), setQuery: fn(),
};
const startupExperience = { isReleaseNotesOpen: false, closeReleaseNotes: fn() };
const saveEditedAiDualTheme = fn();
const saveCustomDualTheme = fn();
const addPickedSongsToOnlinePlaylist = fn();
const createOnlinePlaylistWithSongs = fn();
const addPickedSongsToNavidromePlaylist = fn();
const createNavidromePlaylistWithSongs = fn();
const isFoliaSongLiked = fn();
const scratchpadPlayback = { name: 'scratchpadPlayback' };
const scratchpadQueue = { name: 'scratchpadQueue' };
const appDialogsModel = { name: 'appDialogsModel' };
const accountController = { name: 'accountController' };
const lyricSegmentationActions = { save: fn() };

const props = (patch: Record<string, unknown> = {}): AppHostLayersProps => ({
    theme,
    isDaylight: true,
    currentView: 'player',
    transitionAnimation: false,
    transitionMode: 'crossfade',
    isLyricMatchOpen: false,
    currentSong: null,
    playerPanelModel,
    saveEditedAiDualTheme,
    saveCustomDualTheme,
    addPickedSongsToOnlinePlaylist,
    createOnlinePlaylistWithSongs,
    addPickedSongsToNavidromePlaylist,
    createNavidromePlaylistWithSongs,
    isFoliaSongLiked,
    scratchpadPlayback,
    scratchpadQueue,
    isPlayerChromeHidden: false,
    commandPalette: palette,
    commandPaletteContext,
    appDialogsModel,
    accountController,
    signOutDialog: SIGN_OUT,
    startupExperience,
    visualizerMode: 'off',
    isLyricsLoading: false,
    lyricSegmentationActions,
    stageTrackPillOnScreen: false,
    nextUpTrack: null,
    displayDuration: 180,
    ...patch,
}) as unknown as AppHostLayersProps;

type Tree = { props: { children: unknown[] } };
const childrenOf = (tree: Tree): unknown[] => tree.props.children;

/** 渲染树里的一个子节点叫什么：桩元素报它的名字，其余原样。 */
const nameOf = (child: unknown): string => {
    if (child === null || child === undefined || typeof child === 'boolean') return '';
    if (typeof child !== 'object' || !('type' in child)) return String(child);
    const type = (child as { type: unknown }).type;
    if (type === Suspense) return 'AutomixTransitionAnimation';
    return Object.entries(h.all).find(([, component]) => component === type)?.[0] ?? `unknown:${String(type)}`;
};
const order = (tree: Tree) => childrenOf(tree).map(nameOf).filter(Boolean);
type SuspenseElement = { props: { fallback: unknown; children: { props: unknown } } };
const suspenseOf = (tree: Tree) => childrenOf(tree).find(node => nameOf(node) === 'AutomixTransitionAnimation') as SuspenseElement;
const propsOf = (tree: Tree, name: string) => {
    const child = childrenOf(tree).find(node => nameOf(node) === name);
    expect(child, `no ${name} in the tree`).toBeDefined();
    return (child as { props: Record<string, unknown> }).props;
};

const ORDER = [
    'LegacyModelsPrompt', 'PonderHost', 'PlayerPanel', 'ThemeQuickEditorHost', 'AddToPlaylistHost', 'ScratchpadHost', 'SongNotePinHost',
    'CommandPalette', 'AppDialogs', 'LoginHost', SIGN_OUT, 'ReleaseNotesDialog', 'UserGuideModal', 'PlaybackEntryViewPrompt',
    'LocalFolderAccessPrompt', 'QishuiRetiredPrompt', 'AutoLyricSegmentationHost', 'TrackEndCountdownHost',
];
const ANIMATION = ['AutomixTransitionAnimation', ...ORDER];

afterEach(() => {
    vi.clearAllMocks();
});

describe('AppHostLayers', () => {
    it('mounts the outermost hosts and dialogs in one fixed order, the switchable animation ahead of them', () => {
        expect(order(AppHostLayers(props()))).toEqual(ORDER);
        expect(order(AppHostLayers(props({ transitionAnimation: true, transitionMode: 'automix' })))).toEqual(ANIMATION);
        expect(order(AppHostLayers(props({ transitionAnimation: true, transitionMode: 'crossfade' })))).toEqual(ORDER);
        expect(order(AppHostLayers(props({ transitionAnimation: false, transitionMode: 'automix' })))).toEqual(ORDER);
    });

    it('the animation hangs on an empty fallback and is asked for with the theme and the daylight flag, nothing else', () => {
        const suspense = suspenseOf(AppHostLayers(props({ transitionAnimation: true, transitionMode: 'automix' })));
        expect(suspense.props.fallback).toBeNull();
        expect(suspense.props.children.props).toEqual({ theme, isDaylight: true });
    });

    it('the player panel is up on the player page, unless the lyric match of a local song covers it', () => {
        expect(propsOf(AppHostLayers(props()), 'PlayerPanel')).toEqual({ model: playerPanelModel });
        expect(order(AppHostLayers(props({ currentView: 'home' })))).not.toContain('PlayerPanel');
        expect(order(AppHostLayers(props({ isLyricMatchOpen: true })))).toContain('PlayerPanel');
        expect(order(AppHostLayers(props({ isLyricMatchOpen: true, currentSong: localSong })))).not.toContain('PlayerPanel');
    });

    it('the command palette is wired to its controller, the end of a composition committing the typed query', () => {
        const wired = propsOf(AppHostLayers(props()), 'CommandPalette');
        expect(wired).toMatchObject({
            activeIndex: 2, activePreview: { preview: true }, activeCommand: { command: true }, availableCommands: [{ id: 'a' }],
            isComposing: false, isExecuting: false, isOpen: true, matches: [{ id: 'm' }], pinnedCommands: [{ id: 'p' }], query: 'qu',
            context: commandPaletteContext, isDaylight: true, theme,
        });
        expect(wired).toMatchObject({
            onActiveCommandChange: palette.setActiveCommand, onActiveIndexChange: palette.setActiveIndex, onClose: palette.close,
            onExecuteActive: palette.executeActive, onExecuteMatch: palette.executeMatch, onExecutePinnedCommand: palette.executePinnedCommand,
            onQueryChange: palette.setQuery, onQueryCommit: palette.commitQuery,
        });

        (wired.onCompositionStart as () => void)();
        expect(palette.setIsComposing).toHaveBeenLastCalledWith(true);
        (wired.onCompositionEnd as (value: string) => void)('query');
        expect(palette.setIsComposing).toHaveBeenLastCalledWith(false);
        expect(palette.commitQuery).toHaveBeenCalledWith('query');
    });

    it('the scratchpad handle hides with the player chrome, on the player page only', () => {
        const scratchpad = (patch: Record<string, unknown>) => propsOf(AppHostLayers(props(patch)), 'ScratchpadHost');
        expect(scratchpad({})).toEqual({ isDaylight: true, playback: scratchpadPlayback, queue: scratchpadQueue, isHandleHidden: false });
        expect(scratchpad({ isPlayerChromeHidden: true })).toMatchObject({ isHandleHidden: true });
        expect(scratchpad({ isPlayerChromeHidden: true, currentView: 'home' })).toMatchObject({ isHandleHidden: false });
    });

    it('the release notes, the AI split host and the track-end countdown read exactly what they are given', () => {
        const tree = AppHostLayers(props());
        expect(propsOf(tree, 'ReleaseNotesDialog')).toEqual({ isOpen: false, isDaylight: true, onClose: startupExperience.closeReleaseNotes });
        const notesOpen = { isReleaseNotesOpen: true, closeReleaseNotes: startupExperience.closeReleaseNotes };
        expect(propsOf(AppHostLayers(props({ startupExperience: notesOpen })), 'ReleaseNotesDialog')).toEqual({
            isOpen: true, isDaylight: true, onClose: startupExperience.closeReleaseNotes,
        });
        expect(propsOf(tree, 'AutoLyricSegmentationHost')).toEqual({
            visualizerMode: 'off', isLyricsLoading: false, save: lyricSegmentationActions.save,
        });
        expect(propsOf(tree, 'TrackEndCountdownHost')).toEqual({ enabled: false, duration: 180 });

        const live = AppHostLayers(props({ stageTrackPillOnScreen: true, nextUpTrack: song, displayDuration: 12 }));
        expect(propsOf(live, 'TrackEndCountdownHost')).toEqual({ enabled: true, duration: 12 });
        expect(propsOf(AppHostLayers(props({ stageTrackPillOnScreen: true })), 'TrackEndCountdownHost')).toEqual({ enabled: false, duration: 180 });
    });

    it('the pickers, the dialogs, the login window and the prompts are handed their models and actions', () => {
        const tree = AppHostLayers(props());
        expect(propsOf(tree, 'ThemeQuickEditorHost')).toEqual({ onSaveAiTheme: saveEditedAiDualTheme, onSaveCustomTheme: saveCustomDualTheme });
        expect(propsOf(tree, 'AddToPlaylistHost')).toEqual({
            isDaylight: true,
            onAddSongsToOnlinePlaylist: addPickedSongsToOnlinePlaylist,
            onCreateOnlinePlaylistWithSongs: createOnlinePlaylistWithSongs,
            onAddSongsToNavidromePlaylist: addPickedSongsToNavidromePlaylist,
            onCreateNavidromePlaylistWithSongs: createNavidromePlaylistWithSongs,
            isFoliaSongLiked,
        });
        expect(propsOf(tree, 'AppDialogs')).toEqual({ model: appDialogsModel });
        expect(propsOf(tree, 'LoginHost')).toEqual({ account: accountController });
        expect(propsOf(tree, 'PonderHost')).toEqual({ theme, isDaylight: true });
        expect(propsOf(tree, 'LegacyModelsPrompt')).toEqual({ isDaylight: true });
        for (const name of ['UserGuideModal', 'PlaybackEntryViewPrompt', 'LocalFolderAccessPrompt']) {
            expect(propsOf(tree, name), name).toEqual({ theme });
        }
        expect(propsOf(tree, 'QishuiRetiredPrompt')).toEqual({});
        expect(propsOf(tree, 'SongNotePinHost')).toEqual({});
    });

    it('renders with every host mounted in that order, and asks for the animation chunk only while its two switches are on', async () => {
        for (const [name, component] of Object.entries(h.all)) {
            component.mockImplementation(() => createElement('div', { 'data-stub': name }));
        }
        const chunksBefore = h.loaded.length;
        const mounted = (container: HTMLElement) => [...container.querySelectorAll('[data-stub]')].map(node => node.getAttribute('data-stub'));
        const view = mountView();

        await view.render(createElement(AppHostLayers, props({
            transitionMode: 'automix',
            signOutDialog: createElement('div', { 'data-stub': SIGN_OUT }),
        })));
        expect(mounted(view.container)).toEqual(ORDER);
        expect(h.loaded).toHaveLength(chunksBefore);

        const switchedOn = createElement(AppHostLayers, props({
            transitionAnimation: true,
            transitionMode: 'automix',
            signOutDialog: createElement('div', { 'data-stub': SIGN_OUT }),
        }));
        await view.render(switchedOn);
        // 懒加载的分块什么时候到不由这里定：等它到了，再渲染一次把它挂上。
        await act(async () => {
            await vi.waitFor(() => { expect(h.loaded).toHaveLength(chunksBefore + 1); });
        });
        await view.render(switchedOn);
        expect(mounted(view.container)).toEqual(ANIMATION);
        await view.unmount();
    });
});
