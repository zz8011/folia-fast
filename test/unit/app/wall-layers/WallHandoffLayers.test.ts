// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlayerState, type SongResult } from '@/types';
import WallHandoffLayers, { type WallHandoffLayersProps } from '@/components/app/wall-layers/WallHandoffLayers';
import { mountView, type View } from '../helpers/probe';

// test/unit/app/wall-layers/WallHandoffLayers.test.ts — 首页层与 Lattice 两面墙的挂载点：留不留、露不露、接不接指针，以及 Lattice 的播放控制怎么接到应用上。

const stubs = vi.hoisted(() => ({ Home: vi.fn(), Lattice: vi.fn(), Dock: vi.fn() }));

vi.mock('@/components/app/Home', () => ({ default: stubs.Home }));
vi.mock('@/components/app/lattice/Lattice', () => ({ default: stubs.Lattice }));
vi.mock('@/components/wall/WallToolsDock', () => ({ default: stubs.Dock }));

interface LatticeStubProps {
    controls: {
        loopMode: string;
        invokeCommandById: unknown;
        canInvokeCommandById: unknown;
        isStageActive: boolean;
        disabled: boolean;
        fmDislike: () => void;
    };
    lyrics: unknown;
    lyricSource: unknown;
    lyricKeywordColoringEnabled: boolean;
    currentSong: SongResult | null;
    exploreAccountId: string;
    exploreProviderId: string;
    onPlaySong: (song: SongResult, queue: SongResult[], asFm?: boolean) => void;
    onOpenCollection: (collection: unknown) => void;
}
interface HomeStubProps {
    isInteractive: boolean;
    isHomeFullyHidden: boolean;
}

const song: SongResult = {
    id: 1, name: 'Track', artists: [], album: { id: 1, name: 'Album' }, durationMs: 1000,
} as SongResult;
const invokeCommandById = vi.fn();
const canInvokeCommandById = vi.fn(() => true);
const onFmTrash = vi.fn();
const playSong = vi.fn();
const onOpenCollection = vi.fn();
const lyricSource = { name: 'lyrics' };
const rendererModel = { visualizerTunings: { monet: { keywordColoringEnabled: true } } };
const homeModel = { surfaceProps: { user: { id: 7 } } };
const noHandoff = { keepsHome: false, keepsLattice: false, active: false, keepsVisualizer: false, latticeOpacity: null, fadeSeconds: 0 };

const props = (patch: Record<string, unknown> = {}): WallHandoffLayersProps => ({
    host: {},
    wallHandoff: noHandoff,
    currentView: 'home',
    isHomeFullyHidden: false,
    shouldShowHomeSurface: true,
    isHomeSurfaceRevealed: true,
    holdsHomeForFlight: false,
    hasWallLeft: true,
    homeModel,
    commandPaletteContext: { playback: { invokeCommandById, canInvokeCommandById }, shared: { lyrics: lyricSource } },
    commandPalette: { invokeCommandById, canInvokeCommandById },
    effectiveLoopMode: 'off',
    onFmTrash,
    isStageActive: false,
    stageControlDisabled: false,
    visualizerRendererModel: rendererModel,
    currentSong: song,
    playerState: PlayerState.PLAYING,
    playbackDuration: 180,
    canTogglePlayback: true,
    queue: [song],
    isDaylight: false,
    reduceLatticeMotion: false,
    exploreProviderId: 'tidal',
    onBack: vi.fn(),
    onGoHome: vi.fn(),
    onOpenPlayer: vi.fn(),
    playSong,
    onTogglePlayback: vi.fn(),
    onSeek: vi.fn(),
    onOpenCollection,
    ...patch,
}) as unknown as WallHandoffLayersProps;

const layer = (container: HTMLElement, name: 'home' | 'lattice') => container.querySelector<HTMLElement>(`[data-wall-handoff-layer="${name}"]`);
const styleOf = (element: HTMLElement | null) => ({
    pointerEvents: element?.style.pointerEvents,
    visibility: element?.style.visibility,
    display: element?.style.display,
});
const latticeProps = (): LatticeStubProps => stubs.Lattice.mock.calls.at(-1)?.[0] as LatticeStubProps;
const homeProps = (): HomeStubProps => stubs.Home.mock.calls.at(-1)?.[0] as HomeStubProps;

let view: View;

beforeEach(() => {
    stubs.Home.mockImplementation((props: HomeStubProps) => createElement('div', {
        'data-stub': 'Home',
        'data-interactive': String(props.isInteractive),
        'data-hidden': String(props.isHomeFullyHidden),
    }));
    stubs.Lattice.mockImplementation(() => createElement('div', { 'data-stub': 'Lattice' }));
    stubs.Dock.mockImplementation((props: { children?: ReactNode }) => createElement('div', { 'data-stub': 'Dock' }, props.children));
    view = mountView();
});

afterEach(async () => {
    await view.unmount();
    vi.clearAllMocks();
});

describe('WallHandoffLayers', () => {
    it('the home layer takes the pointer only while the home surface is interactive and no handoff is running', async () => {
        await view.render(createElement(WallHandoffLayers, props()));
        expect(stubs.Dock).toHaveBeenCalledOnce();
        expect(styleOf(layer(view.container, 'home'))).toEqual({ pointerEvents: 'auto', visibility: 'visible', display: 'block' });
        expect(homeProps()).toEqual({ model: homeModel, isInteractive: true, isHomeFullyHidden: false });
        expect(view.container.querySelector('[data-stub="Home"]')?.getAttribute('data-interactive')).toBe('true');

        // 设置弹窗盖着首页：墙在遮罩下面看得见，只是不接输入。
        await view.render(createElement(WallHandoffLayers, props({ shouldShowHomeSurface: false })));
        expect(styleOf(layer(view.container, 'home'))).toEqual({ pointerEvents: 'none', visibility: 'visible', display: 'block' });
        expect(homeProps().isInteractive).toBe(false);

        // 交接期间两面都不接指针。
        await view.render(createElement(WallHandoffLayers, props({ wallHandoff: { ...noHandoff, active: true } })));
        expect(layer(view.container, 'home')?.style.pointerEvents).toBe('none');
    });

    it('under Lattice the home layer is not displayed and Home is not mounted, unless a handoff or a flight back needs it', async () => {
        const underWall = { currentView: 'lattice', isHomeFullyHidden: true, isHomeSurfaceRevealed: false, shouldShowHomeSurface: false };
        await view.render(createElement(WallHandoffLayers, props(underWall)));
        expect(styleOf(layer(view.container, 'home'))).toEqual({ pointerEvents: 'none', visibility: 'hidden', display: 'none' });
        expect(stubs.Home).not.toHaveBeenCalled();

        await view.render(createElement(WallHandoffLayers, props({ ...underWall, wallHandoff: { ...noHandoff, keepsHome: true } })));
        expect(layer(view.container, 'home')?.style.display).toBe('block');
        expect(homeProps()).toEqual({ model: homeModel, isInteractive: false, isHomeFullyHidden: false });

        // 集合页飞回它的卡片：首页层照样托在墙下面，直到飞完。
        await view.render(createElement(WallHandoffLayers, props({ ...underWall, holdsHomeForFlight: true, isHomeFullyHidden: false })));
        expect(layer(view.container, 'home')?.style.display).toBe('block');
        expect(homeProps()).toEqual({ model: homeModel, isInteractive: false, isHomeFullyHidden: false });
    });

    it('Lattice is mounted for its own view, with its playback controls and the wall tools wired to the app', async () => {
        await view.render(createElement(WallHandoffLayers, props({ currentView: 'lattice' })));
        expect(layer(view.container, 'lattice')?.className).toContain('pointer-events-auto');
        expect(view.container.querySelector('[data-stub="Dock"] [data-stub="Lattice"]')).not.toBeNull();
        const lattice = latticeProps();
        expect(lattice.controls).toMatchObject({
            loopMode: 'off', invokeCommandById, canInvokeCommandById, isStageActive: false, disabled: false,
        });
        expect(lattice.lyrics).toBe(lyricSource);
        expect(lattice.lyricSource).toBe(rendererModel);
        expect(lattice.lyricKeywordColoringEnabled).toBe(true);
        expect(lattice.currentSong).toBe(song);
        expect(lattice.exploreAccountId).toBe('7');
        expect(lattice.exploreProviderId).toBe('tidal');

        lattice.controls.fmDislike();
        expect(onFmTrash).toHaveBeenCalledOnce();
        // 从墙上点歌不跳去播放页。
        lattice.onPlaySong(song, [song], true);
        expect(playSong).toHaveBeenCalledWith(song, [song], true, { shouldNavigateToPlayer: false });
        // 从 explore 页打开的墙交回来的是在线集合：按它的提供方转成资料库能打开的描述。
        lattice.onOpenCollection({ id: 'playlist-9', name: 'Mix', creator: null });
        expect(onOpenCollection).toHaveBeenCalledWith(expect.objectContaining({ source: 'online', providerId: 'tidal', id: 'playlist-9' }));
    });

    it('Lattice stays mounted through a handoff back to the wall, with both layers refusing the pointer meanwhile', async () => {
        await view.render(createElement(WallHandoffLayers, props({ currentView: 'lattice' })));
        vi.mocked(stubs.Lattice).mockClear();

        await view.render(createElement(WallHandoffLayers, props({ currentView: 'home', wallHandoff: { ...noHandoff, active: true, keepsLattice: true } })));
        expect(stubs.Lattice).toHaveBeenCalledOnce();
        expect(layer(view.container, 'lattice')?.className).toContain('pointer-events-none');
        expect(layer(view.container, 'home')?.style.pointerEvents).toBe('none');
    });

    it('with neither its own view nor a handoff, Lattice is not mounted at all', async () => {
        await view.render(createElement(WallHandoffLayers, props({ currentView: 'home' })));
        expect(layer(view.container, 'lattice')).toBeNull();
        expect(stubs.Lattice).not.toHaveBeenCalled();
    });

    it('a handoff into Lattice shows the home wall whole and uncovered under it, and starts the wall transparent for the cross-fade', async () => {
        const handoff = {
            keepsHome: true, keepsLattice: false, active: true, keepsVisualizer: true,
            latticeOpacity: { initial: 0, animate: 0 }, fadeSeconds: 0.3,
        };
        // 首页已经被离屏盖住（isHomeFullyHidden）且露面标志已放下：交接期间照样整面留着。
        await view.render(createElement(WallHandoffLayers, props({
            currentView: 'lattice', isHomeFullyHidden: true, shouldShowHomeSurface: false, wallHandoff: handoff,
        })));

        expect(styleOf(layer(view.container, 'home'))).toEqual({ pointerEvents: 'none', visibility: 'visible', display: 'block' });
        expect(homeProps().isHomeFullyHidden).toBe(false);
        expect(layer(view.container, 'lattice')?.style.opacity).toBe('0');

        // 没有交接时露面标志决定可见性。
        await view.render(createElement(WallHandoffLayers, props({ currentView: 'player', isHomeSurfaceRevealed: false })));
        expect(styleOf(layer(view.container, 'home'))).toEqual({ pointerEvents: 'auto', visibility: 'hidden', display: 'block' });
    });
});
