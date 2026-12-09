// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { DualTheme, NowPlayingLyricPayload, NowPlayingTrackSnapshot } from '../../../src/types';
import { DAYLIGHT_THEME, DEFAULT_THEME } from '../../../src/services/baseThemes';
import { BASE_DUAL_THEME } from '../../../src/services/baseThemes';
import { FALLBACK_AI_DUAL_THEME } from '../../../src/services/themeSanitizer';
import { useDevDebugSnapshotParts } from '../../../src/components/app/presentation/useDevDebugSnapshotParts';
import { readSource } from '../helpers/sourceText';

// test/unit/app/devDebugSnapshotParts.test.ts
// 开发者浮层的快照里要算的两块（src/components/app/presentation/useDevDebugSnapshotParts.ts）：正在播这一页的调试块
// （不是这一页的源就是 null），和实际生效的双主题（自选、AI 各有各的回退）。

type Input = Parameters<typeof useDevDebugSnapshotParts>[0];
type Parts = ReturnType<typeof useDevDebugSnapshotParts>;

const debugInfo: Input['nowPlayingDebugInfo'] = {
    lastQuerySource: 'progress',
    lastQueryStatus: 'applied',
    lastResponseProgressMs: 41.9,
    lastResponseRttMs: 12,
    lastCandidateTimeSec: 41.9,
    lastDisplayTimeSec: 42,
    lastDriftSec: 0.1,
    lastError: null,
};
const track: NowPlayingTrackSnapshot = { id: 'np-1', title: 'Song', artist: '', album: '', coverUrl: null, durationMs: 200000 };
const lyricPayload: NowPlayingLyricPayload = {
    source: 'provider', title: 'Loved', artist: '', durationMs: 185000,
    hasLyric: true, hasTranslatedLyric: false, hasKaraokeLyric: false, lrc: null, translatedLyric: null, karaokeLyric: null,
};

const input = (overrides: Partial<Input> = {}): Input => ({
    stageSource: 'now-playing',
    nowPlayingConnectionStatus: 'connected',
    isNowPlayingStageActive: true,
    nowPlayingPaused: false,
    nowPlayingProgressMs: 42000,
    nowPlayingProgressQuality: 'precise',
    nowPlayingTrack: track,
    nowPlayingLyricPayload: null,
    nowPlayingDebugInfo: debugInfo,
    bgMode: 'default',
    customTheme: null,
    aiTheme: null,
    ...overrides,
} as unknown as Input);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;

/** 挂上 hook，交回一个换入参再渲染的函数；`read` 读到的是最新那一份。 */
const mount = (current: Input) => {
    let latest: Parts | null = null;
    function Probe({ value }: { value: Input }) {
        latest = useDevDebugSnapshotParts(value);
        return null;
    }
    root = createRoot(document.createElement('div'));
    act(() => root!.render(React.createElement(Probe, { value: current })));
    const read = () => latest!;
    const rerender = (next: Input) => act(() => root!.render(React.createElement(Probe, { value: next })));
    return { read, rerender };
};

afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
});

describe('useDevDebugSnapshotParts', () => {
    it('has no now-playing block while another source feeds the stage, or none at all', () => {
        const { read, rerender } = mount(input({ stageSource: 'stage-api' }));
        expect(read().nowPlayingDebugSnapshot).toBeNull();
        rerender(input({ stageSource: 'playercap' }));
        expect(read().nowPlayingDebugSnapshot).toBeNull();
        rerender(input({ stageSource: null }));
        expect(read().nowPlayingDebugSnapshot).toBeNull();
    });

    it('describes the now-playing page from the track that is on it, with the query log spread in', () => {
        const { read } = mount(input());
        expect(read().nowPlayingDebugSnapshot).toEqual({
            connectionStatus: 'connected',
            isActive: true,
            paused: false,
            progressMs: 42000,
            progressQuality: 'precise',
            trackTitle: 'Song',
            durationSec: 200,
            ...debugInfo,
        });
    });

    it('falls back to the lyric payload when there is no track, and to nothing when there is neither', () => {
        const { read, rerender } = mount(input({ nowPlayingTrack: null, nowPlayingLyricPayload: lyricPayload }));
        expect(read().nowPlayingDebugSnapshot).toMatchObject({ trackTitle: 'Loved', durationSec: 185 });

        rerender(input({ nowPlayingTrack: null, nowPlayingLyricPayload: null }));
        expect(read().nowPlayingDebugSnapshot).toMatchObject({ trackTitle: null, durationSec: 0 });
    });

    it('keeps the block the same object until something it shows changes', () => {
        const { read, rerender } = mount(input());
        const first = read().nowPlayingDebugSnapshot;
        rerender(input());
        expect(read().nowPlayingDebugSnapshot).toBe(first);

        // Another object for the same title and length: nothing the block shows has moved.
        rerender(input({ nowPlayingTrack: { ...track, artist: 'someone' } }));
        expect(read().nowPlayingDebugSnapshot).toBe(first);

        rerender(input({ nowPlayingProgressMs: 43000 }));
        const second = read().nowPlayingDebugSnapshot;
        expect(second).not.toBe(first);
        expect(second).toMatchObject({ progressMs: 43000 });

        // The query log goes in whole, so another object for it is another block.
        rerender(input({ nowPlayingProgressMs: 43000, nowPlayingDebugInfo: { ...debugInfo } }));
        expect(read().nowPlayingDebugSnapshot).not.toBe(second);
    });

    it('shows the theme the listener picked, and the built-in one whenever they did not', () => {
        const customTheme = { light: DAYLIGHT_THEME, dark: DEFAULT_THEME } as DualTheme;
        const { read, rerender } = mount(input({ bgMode: 'custom', customTheme }));
        expect(read().activeDualTheme).toBe(customTheme);

        // Picked, with nothing picked.
        rerender(input({ bgMode: 'custom', customTheme: null }));
        expect(read().activeDualTheme).toBe(BASE_DUAL_THEME);

        // Lying around, but not picked.
        rerender(input({ bgMode: 'default', customTheme }));
        expect(read().activeDualTheme).toBe(BASE_DUAL_THEME);
    });

    it('shows the AI theme while that mode is on, and its own stand-in until one arrives', () => {
        const aiTheme = { light: DAYLIGHT_THEME, dark: DEFAULT_THEME } as DualTheme;
        const { read, rerender } = mount(input({ bgMode: 'ai', aiTheme }));
        expect(read().activeDualTheme).toBe(aiTheme);

        rerender(input({ bgMode: 'ai', aiTheme: null }));
        expect(read().activeDualTheme).toBe(FALLBACK_AI_DUAL_THEME);
        expect(FALLBACK_AI_DUAL_THEME).not.toBe(BASE_DUAL_THEME);

        // An AI theme that is not on stays out of the picture.
        rerender(input({ bgMode: 'default', aiTheme }));
        expect(read().activeDualTheme).toBe(BASE_DUAL_THEME);
    });
});

describe('what App hands it', () => {
    const app = readSource('src/App.tsx');

    it('takes both parts from the hook, handing it the now-playing page and the themes', () => {
        expect(app).toMatch(/import \{ useDevDebugSnapshotParts \} from '\.\/components\/app\/presentation\/useDevDebugSnapshotParts';/);
        expect(app).toMatch(
            /const \{ nowPlayingDebugSnapshot, activeDualTheme \} = useDevDebugSnapshotParts\(\{\s*stageSource,\s*nowPlayingConnectionStatus,\s*isNowPlayingStageActive,\s*nowPlayingPaused,\s*nowPlayingProgressMs,\s*nowPlayingProgressQuality,\s*nowPlayingTrack,\s*nowPlayingLyricPayload,\s*nowPlayingDebugInfo,\s*bgMode,\s*customTheme,\s*aiTheme,\s*\}\);/,
        );
    });

    it('still builds the snapshot itself, out of the parts the hook derived', () => {
        // The overlay's builder takes both, and the memo that gates it lists both as reasons to rebuild.
        expect(app).toMatch(/nowPlayingDebug: nowPlayingDebugSnapshot,\s*themeMode: bgMode,\s*activeDualTheme,\s*foliaCore: foliaCoreRuntime\.getDebugSnapshot\(\),/);
        expect(app).toMatch(/isDevDebugOverlayVisible,\s*nowPlayingDebugSnapshot,\s*playerState,\s*lyrics,\s*visualizerMode,\s*bgMode,\s*activeDualTheme,\s*foliaCoreRuntime,\s*\]\);/);
    });
});
