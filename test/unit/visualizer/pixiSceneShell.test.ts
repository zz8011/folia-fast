// @vitest-environment jsdom
import { act, createElement, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { motionValue } from 'framer-motion';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LUMIERE_TUNING } from '@/types';
import type { AudioBands, Line, Theme } from '@/types';
import type { VisualizerSharedProps } from '@/components/visualizer/definition';
import type { VisualizerPixiHostOptions } from '@/components/visualizer/pixi/pixiRuntimeHost';
import type { PixiSceneSong } from '@/components/visualizer/pixi/pixiSceneRuntime';
import { HANABI_FALLBACK_ICON } from '@/components/visualizer/hanabi/collage/collagePlan';
import { compileHanabiProgram, type HanabiProgram } from '@/components/visualizer/hanabi/hanabiProgram';
import type { HanabiPixiRuntime } from '@/components/visualizer/hanabi/createHanabiPixiRuntime';
import VisualizerHanabi from '@/components/visualizer/hanabi/VisualizerHanabi';
import type { HanabiTuning } from '@/components/visualizer/hanabi/types';
import { compileLumiereProgram, type LumiereProgram } from '@/components/visualizer/lumiere/lumiereProgram';
import { resolveLumiereCompileOptions } from '@/components/visualizer/lumiere/lumiereRuntimeTuning';
import type { LumierePixiRuntime } from '@/components/visualizer/lumiere/createLumierePixiRuntime';
import VisualizerLumiere from '@/components/visualizer/lumiere/VisualizerLumiere';

// test/unit/visualizer/pixiSceneShell.test.ts
// 花火、绘光共用的 React 外壳（usePixiSceneShell）：交给运行时宿主的重建键与歌、建运行时那一刻转发的输入、
// 建好之后按最新值补的那一遍、运行时在位后各输入各推各的、换歌先加载图标、运行时建不出来时的文字兜底。
// 运行时宿主与按需加载的运行时换成替身，只看外壳递出去的是什么。

type HanabiHostOptions = VisualizerPixiHostOptions<HanabiPixiRuntime, PixiSceneSong<HanabiProgram>>;
type LumiereHostOptions = VisualizerPixiHostOptions<LumierePixiRuntime, PixiSceneSong<LumiereProgram>>;
type CommitInput = { seed: string | number | undefined; lines: Line[]; readyGraceMs?: number };

const stubs = vi.hoisted(() => ({
    hostOptions: null as unknown,
    runtimeRef: { current: null as unknown },
    hanabiCreate: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    lumiereCreate: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    icons: vi.fn(async () => undefined),
    commit: null as CommitInput | null,
    /** isInstrumental 由用例说：纯音乐时兜底不显示文字。 */
    instrumental: false,
    qualityOverrides: [] as unknown[],
    view: { activeLine: null as Line | null, recentCompletedLine: null as Line | null, nextLines: [] as Line[] },
}));

vi.mock('@/components/visualizer/pixi/pixiRuntimeHost', () => ({
    useVisualizerPixiHost: (options: unknown) => {
        stubs.hostOptions = options;
        return stubs.runtimeRef;
    },
}));
vi.mock('@/components/visualizer/hanabi/createHanabiPixiRuntime', () => ({ HanabiPixiRuntime: { create: stubs.hanabiCreate } }));
vi.mock('@/components/visualizer/lumiere/createLumierePixiRuntime', () => ({ LumierePixiRuntime: { create: stubs.lumiereCreate } }));
vi.mock('@/services/lucideIconResolver', async (importOriginal) => ({
    ...await importOriginal<Record<string, unknown>>(),
    loadLucideIcons: stubs.icons,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => `t:${key}` }) }));
vi.mock('@/components/visualizer/VisualizerShell', () => ({
    default: ({ sharedProps, children }: { sharedProps: VisualizerSharedProps; children?: ReactNode }) =>
        createElement('shell', { 'data-paused': String(sharedProps.paused) }, children),
}));
vi.mock('@/components/visualizer/VisualizerSubtitleOverlay', () => ({
    default: (props: { showText?: boolean; activeLine: Line | null; recentCompletedLine: Line | null }) => createElement('subtitles', {
        'data-show-text': String(props.showText),
        'data-active': props.activeLine?.fullText ?? '',
        'data-recent': props.recentCompletedLine?.fullText ?? '',
    }),
}));
vi.mock('@/components/visualizer/renderQuality/useLyricRenderQuality', () => ({
    useLyricRenderQuality: (override: unknown) => {
        stubs.qualityOverrides.push(override);
        return { scale: 2, antialias: 'on' };
    },
}));
vi.mock('@/components/visualizer/songHandover', () => {
    // 正在交接中的歌：歌词还没提交（空，引用每次渲染都一样，真的 hook 也是），是不是纯音乐由用例说。
    const waitingLines: Line[] = [];
    return {
        useVisualizerSongCommit: (options: CommitInput) => {
            stubs.commit = options;
            return { seed: options.seed, lines: waitingLines, isInstrumental: stubs.instrumental };
        },
    };
});
vi.mock('@/components/visualizer/runtime', () => ({
    useVisualizerRuntime: () => stubs.view,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const required = <T>(value: T | null | undefined): T => {
    if (value === null || value === undefined) throw new Error('缺了应有的值');
    return value;
};

const theme = {
    name: 'test',
    backgroundColor: '#000000',
    primaryColor: '#ffffff',
    secondaryColor: '#888888',
    accentColor: '#ff0000',
    fontStyle: 'sans',
    lyricsIcons: ['Cat'],
} as unknown as Theme;
const line = (fullText: string): Line => ({ fullText, startTime: 0, endTime: 5 }) as unknown as Line;

const bands = (level: number): AudioBands => ({
    bass: motionValue(level),
    lowMid: motionValue(0),
    mid: motionValue(0),
    vocal: motionValue(0),
    treble: motionValue(0),
});

const props = (overrides: Partial<VisualizerSharedProps> = {}): VisualizerSharedProps => ({
    currentTime: motionValue(0),
    currentLineIndex: -1,
    lines: [],
    theme,
    audioPower: motionValue(0),
    audioBands: bands(0),
    ...overrides,
});

/** 运行时替身：每个入口都是一个记调用的 spy，另按先后记一份名单。 */
const makeRuntime = (withAudio: boolean) => {
    const order: string[] = [];
    const entry = (name: string) => vi.fn(() => {
        order.push(name);
    });
    const runtime = {
        setTuning: entry('setTuning'),
        setRenderScale: entry('setRenderScale'),
        setShowText: entry('setShowText'),
        setStaticMode: entry('setStaticMode'),
        setSongMetadata: entry('setSongMetadata'),
        setPaused: entry('setPaused'),
        renderOnce: entry('renderOnce'),
        destroy: entry('destroy'),
        swapSong: vi.fn(async () => undefined),
        ...(withAudio ? { setAudioSources: entry('setAudioSources') } : {}),
    };
    return { runtime, order };
};

const hostOptions = <TOptions>(): TOptions => {
    if (stubs.hostOptions === null) throw new Error('外壳还没把运行时宿主的选项交出来');
    return stubs.hostOptions as TOptions;
};

let root: Root | null = null;
let container: HTMLElement | null = null;
const inDocument = () => required(container);
const render = async (element: ReactElement) => {
    await act(async () => {
        required(root).render(element);
    });
};
const mount = async (element: ReactElement) => {
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    await render(element);
};
/** 运行时建不出来时顶上去的那块文字；没顶上去时是 null。 */
const fallbackText = () => inDocument().querySelector<HTMLElement>('.transition-opacity');

afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container = null;
    stubs.hostOptions = null;
    stubs.runtimeRef.current = null;
    stubs.commit = null;
    stubs.instrumental = false;
    stubs.qualityOverrides.length = 0;
    stubs.view = { activeLine: null, recentCompletedLine: null, nextLines: [] };
    document.body.replaceChildren();
    vi.resetAllMocks();
});

describe('花火的 React 外壳', () => {
    const tuning = { seed: 'fireworks' } as unknown as HanabiTuning;

    it('运行时宿主：名字、缺省的 seed、重建键只有 currentTime 与抗锯齿；预览保持原来的密度、不开 MSAA', async () => {
        const currentTime = motionValue(0);

        await mount(createElement(VisualizerHanabi, { ...props({ currentTime, isPreviewMode: true }), hanabiTuning: tuning }));

        const options = hostOptions<HanabiHostOptions>();
        expect(options.label).toBe('Hanabi');
        expect(options.rebuildKey).toEqual([currentTime, false]);
        expect(options.song).toEqual({ seed: 'hanabi', program: compileHanabiProgram([], 'hanabi'), theme });
        expect(stubs.commit).toMatchObject({ seed: 'hanabi', lines: [], readyGraceMs: 3000 });
        // 画质档取的是花火自己 tuning 里的覆盖。
        expect(stubs.qualityOverrides).toEqual([tuning.render]);
        expect(inDocument().querySelector('[aria-hidden="true"]')).toBe(required(options.hostRef.current));
        expect(fallbackText()).toBeNull();
        expect(stubs.icons).not.toHaveBeenCalled();
    });

    it('建运行时：先等主题图标（外加花）加载好，再按建好那一刻最新的输入建，建好后按序补一遍', async () => {
        const currentTime = motionValue(0);
        await mount(createElement(VisualizerHanabi, { ...props({ currentTime, isPreviewMode: true }), hanabiTuning: tuning }));
        const options = hostOptions<HanabiHostOptions>();
        const fake = makeRuntime(false);
        stubs.hanabiCreate.mockResolvedValue(fake.runtime);
        // 图标还在加载的时候输入已经变了：建好以后按最新的值补，create 递出去的也是最新的值。
        const releases: (() => void)[] = [];
        stubs.icons.mockImplementationOnce(async () => {
            await new Promise<void>((resolve) => {
                releases.push(resolve);
            });
        });
        const host = document.createElement('div');
        const signal = new AbortController().signal;
        const pending = options.create(host, options.song, signal);
        expect(stubs.hanabiCreate).not.toHaveBeenCalled();
        const later = { seed: 'bloom' } as unknown as HanabiTuning;
        await render(createElement(VisualizerHanabi, {
            ...props({ currentTime, isPreviewMode: true, paused: true, showText: false, staticMode: true, songTitle: '夜曲' }),
            hanabiTuning: later,
        }));
        required(releases.at(0))();

        const created = await pending;

        expect(created).toBe(fake.runtime);
        expect(stubs.icons).toHaveBeenCalledWith(['Cat', HANABI_FALLBACK_ICON]);
        expect(stubs.hanabiCreate).toHaveBeenCalledWith({
            host,
            song: options.song,
            tuning: later,
            currentTime,
            staticMode: true,
            showText: false,
            paused: true,
            metadata: { title: '夜曲', artist: undefined, album: undefined },
            renderScale: 1,
            antialias: false,
            signal,
        });
        expect(fake.order).toEqual(['setSongMetadata', 'setTuning', 'setRenderScale', 'setShowText', 'setStaticMode', 'setPaused']);
        expect(fake.runtime.setSongMetadata).toHaveBeenCalledWith({ title: '夜曲', artist: undefined, album: undefined });
        expect(fake.runtime.setTuning).toHaveBeenCalledWith(later);
        expect(fake.runtime.setRenderScale).toHaveBeenCalledWith(1);
        expect(fake.runtime.setShowText).toHaveBeenCalledWith(false);
        expect(fake.runtime.setStaticMode).toHaveBeenCalledWith(true);
        expect(fake.runtime.setPaused).toHaveBeenCalledWith(true);
    });

    it('运行时在位后各输入各推各的：tuning、文字、静态模式、片尾信息、暂停；拖动进度时暂停才补一帧', async () => {
        const currentTime = motionValue(0);
        const tuningBefore = { seed: 'first' } as unknown as HanabiTuning;
        const tuningAfter = { seed: 'second' } as unknown as HanabiTuning;
        await mount(createElement(VisualizerHanabi, { ...props({ currentTime }), hanabiTuning: tuningBefore }));
        const songBefore = hostOptions<HanabiHostOptions>().song;
        const fake = makeRuntime(false);
        stubs.runtimeRef.current = fake.runtime;

        await render(createElement(VisualizerHanabi, {
            ...props({ currentTime, paused: true, showText: false, staticMode: true, songTitle: '夜曲', songArtist: '某人' }),
            hanabiTuning: tuningAfter,
        }));

        expect(fake.runtime.setTuning).toHaveBeenCalledTimes(1);
        expect(fake.runtime.setTuning).toHaveBeenCalledWith(tuningAfter);
        expect(fake.runtime.setShowText).toHaveBeenCalledWith(false);
        expect(fake.runtime.setStaticMode).toHaveBeenCalledWith(true);
        expect(fake.runtime.setSongMetadata).toHaveBeenCalledWith({ title: '夜曲', artist: '某人', album: undefined });
        expect(fake.runtime.setPaused).toHaveBeenCalledWith(true);
        expect(fake.runtime.setRenderScale).not.toHaveBeenCalled();
        // tuning、暂停都不换歌。
        expect(hostOptions<HanabiHostOptions>().song).toBe(songBefore);

        act(() => {
            currentTime.set(5);
        });
        expect(fake.runtime.renderOnce).toHaveBeenCalledTimes(1);

        await render(createElement(VisualizerHanabi, { ...props({ currentTime }), hanabiTuning: tuningAfter }));
        act(() => {
            currentTime.set(6);
        });
        expect(fake.runtime.renderOnce).toHaveBeenCalledTimes(1);
    });

    it('换歌：先把这首歌的主题图标加载好，再交给运行时就地交接', async () => {
        await mount(createElement(VisualizerHanabi, { ...props(), hanabiTuning: tuning }));
        const options = hostOptions<HanabiHostOptions>();
        const fake = makeRuntime(false);
        const song: PixiSceneSong<HanabiProgram> = {
            seed: 'next',
            program: compileHanabiProgram([], 'next'),
            theme: { ...theme, lyricsIcons: ['Dog'] } as Theme,
        };
        const signal = new AbortController().signal;

        await options.swap(fake.runtime as unknown as HanabiPixiRuntime, song, signal);

        expect(stubs.icons).toHaveBeenCalledWith(['Dog', HANABI_FALLBACK_ICON]);
        expect(fake.runtime.swapSong).toHaveBeenCalledWith(song, signal);
        options.destroy(fake.runtime as unknown as HanabiPixiRuntime);
        expect(fake.runtime.destroy).toHaveBeenCalledTimes(1);
    });

    it('运行时建不出来：兜底写当前句，还没唱到第一句时写「等待音乐」，700 字重；关掉文字或纯音乐时不写', async () => {
        await mount(createElement(VisualizerHanabi, { ...props({ lyricsFontScale: 2 }), hanabiTuning: tuning }));
        act(() => {
            hostOptions<HanabiHostOptions>().onFailedChange?.(true);
        });
        expect(required(fallbackText()).textContent).toBe('t:ui.waitingForMusic');
        expect(required(fallbackText()).style.fontWeight).toBe('700');
        expect(required(fallbackText()).style.fontSize).toBe('clamp(2rem, 10.8vw, 5.6rem)');

        stubs.view.activeLine = line('第一句');
        await render(createElement(VisualizerHanabi, { ...props({ lyricsFontScale: 2 }), hanabiTuning: tuning }));
        expect(required(fallbackText()).textContent).toBe('第一句');

        await render(createElement(VisualizerHanabi, { ...props({ lyricsFontScale: 2, showText: false }), hanabiTuning: tuning }));
        expect(required(fallbackText()).textContent).toBe('');

        stubs.instrumental = true;
        await render(createElement(VisualizerHanabi, { ...props({ lyricsFontScale: 2 }), hanabiTuning: tuning }));
        expect(required(fallbackText()).textContent).toBe('');

        // 建得出来的时候兜底收走。
        act(() => {
            hostOptions<HanabiHostOptions>().onFailedChange?.(false);
        });
        expect(fallbackText()).toBeNull();
    });

    it('字幕层：片尾卡出来以后不再重复最后一句，之前刚唱完的那句照给', async () => {
        const lines = [line('第一句'), line('最后一句')];
        await mount(createElement(VisualizerHanabi, { ...props({ lines, showText: false }), hanabiTuning: tuning }));
        const subtitles = () => required(inDocument().querySelector<HTMLElement>('subtitles'));

        stubs.view.recentCompletedLine = lines[0] ?? null;
        await render(createElement(VisualizerHanabi, { ...props({ lines, showText: false }), hanabiTuning: tuning }));
        expect(subtitles().dataset.recent).toBe('第一句');
        expect(subtitles().dataset.showText).toBe('false');

        stubs.view.recentCompletedLine = lines[1] ?? null;
        await render(createElement(VisualizerHanabi, { ...props({ lines, showText: false }), hanabiTuning: tuning }));
        expect(subtitles().dataset.recent).toBe('');
    });
});

describe('绘光的 React 外壳', () => {
    const lumiereProgram = (seed: string, seamlessTransitions: boolean) =>
        compileLumiereProgram([], seed, {}, resolveLumiereCompileOptions({ seamlessTransitions }));

    it('非预览：分辨率倍数与抗锯齿跟随画质档；建运行时多带音频源，建好后先接上音频源再说暂停', async () => {
        const currentTime = motionValue(0);
        const audioPower = motionValue(0.5);
        const audioBands = bands(0.25);
        await mount(createElement(VisualizerLumiere, props({ currentTime, audioPower, audioBands, songAlbum: '专辑' })));
        const options = hostOptions<LumiereHostOptions>();

        expect(options.label).toBe('Lumiere');
        expect(options.rebuildKey).toEqual([currentTime, true]);
        expect(options.song).toEqual({
            seed: 'lumiere',
            program: lumiereProgram('lumiere', DEFAULT_LUMIERE_TUNING.seamlessTransitions),
            theme,
        });
        expect(stubs.qualityOverrides).toEqual([DEFAULT_LUMIERE_TUNING.render]);

        const fake = makeRuntime(true);
        stubs.lumiereCreate.mockResolvedValue(fake.runtime);
        const host = document.createElement('div');
        const signal = new AbortController().signal;
        const created = await options.create(host, options.song, signal);

        expect(stubs.icons).toHaveBeenCalledWith(['Cat']);
        expect(created).toBe(fake.runtime);
        expect(stubs.lumiereCreate).toHaveBeenCalledWith({
            host,
            song: options.song,
            tuning: DEFAULT_LUMIERE_TUNING,
            currentTime,
            audioPower,
            audioBands,
            staticMode: false,
            showText: true,
            paused: false,
            metadata: { title: undefined, artist: undefined, album: '专辑' },
            renderScale: 2,
            antialias: true,
            signal,
        });
        expect(fake.order).toEqual(['setSongMetadata', 'setTuning', 'setRenderScale', 'setShowText', 'setStaticMode', 'setAudioSources', 'setPaused']);
        expect(fake.runtime.setAudioSources).toHaveBeenCalledWith(audioPower, audioBands);
        expect(fake.runtime.setSongMetadata).toHaveBeenCalledWith({ title: undefined, artist: undefined, album: '专辑' });
        expect(fake.runtime.setRenderScale).toHaveBeenCalledWith(2);
    });

    it('音频源换了就换上', async () => {
        const currentTime = motionValue(0);
        await mount(createElement(VisualizerLumiere, props({ currentTime })));
        const fake = makeRuntime(true);
        stubs.runtimeRef.current = fake.runtime;
        const audioPower = motionValue(0.75);
        const audioBands = bands(0.5);

        await render(createElement(VisualizerLumiere, props({ currentTime, audioPower, audioBands })));

        expect(fake.runtime.setAudioSources).toHaveBeenCalledTimes(1);
        expect(fake.runtime.setAudioSources).toHaveBeenCalledWith(audioPower, audioBands);
    });

    it('换歌：先加载这首歌的主题图标，再交给运行时就地交接', async () => {
        await mount(createElement(VisualizerLumiere, props()));
        const options = hostOptions<LumiereHostOptions>();
        const fake = makeRuntime(true);
        const song: PixiSceneSong<LumiereProgram> = {
            seed: 'next',
            program: lumiereProgram('next', false),
            theme: { ...theme, lyricsIcons: ['Dog'] } as Theme,
        };
        const signal = new AbortController().signal;

        await options.swap(fake.runtime as unknown as LumierePixiRuntime, song, signal);

        // 绘光不补花：只要这首歌自己的图标。
        expect(stubs.icons).toHaveBeenCalledWith(['Dog']);
        expect(fake.runtime.swapSong).toHaveBeenCalledWith(song, signal);
    });

    it('轨迹过渡的开关变了才重新编译（新程序走同曲替换）；别的输入变了程序不动', async () => {
        const currentTime = motionValue(0);
        const seamless = DEFAULT_LUMIERE_TUNING.seamlessTransitions;
        await mount(createElement(VisualizerLumiere, props({ currentTime })));
        const first = hostOptions<LumiereHostOptions>().song;

        await render(createElement(VisualizerLumiere, props({ currentTime, paused: true })));
        expect(hostOptions<LumiereHostOptions>().song).toBe(first);

        const flipped = { ...DEFAULT_LUMIERE_TUNING, seamlessTransitions: !seamless };
        await render(createElement(VisualizerLumiere, props({ currentTime, lumiereTuning: flipped })));
        const second = hostOptions<LumiereHostOptions>().song;
        expect(second).not.toBe(first);
        expect(second.program).toEqual(lumiereProgram('lumiere', !seamless));
        expect(stubs.qualityOverrides.at(-1)).toBe(flipped.render);

        // tuning 换了个对象、过渡开关没变：程序不重编译，歌也就不动。
        await render(createElement(VisualizerLumiere, props({ currentTime, lumiereTuning: { ...flipped } })));
        expect(hostOptions<LumiereHostOptions>().song).toBe(second);
    });

    it('运行时建不出来：兜底写当前句，500 字重', async () => {
        stubs.view.activeLine = line('绘光的一句');
        await mount(createElement(VisualizerLumiere, props()));

        act(() => {
            hostOptions<LumiereHostOptions>().onFailedChange?.(true);
        });

        expect(required(fallbackText()).textContent).toBe('绘光的一句');
        expect(required(fallbackText()).style.fontWeight).toBe('500');
    });
});
