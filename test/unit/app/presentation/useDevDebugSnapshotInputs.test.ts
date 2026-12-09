// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { NowPlayingLyricPayload, NowPlayingTrackSnapshot } from '@/types';
import { BASE_DUAL_THEME } from '@/services/baseThemes';
import { FALLBACK_AI_DUAL_THEME } from '@/services/themeSanitizer';
import { useDevDebugSnapshotInputs, type DevDebugSnapshotInputsDeps } from '@/components/app/presentation/useDevDebugSnapshotInputs';
import { mountHook } from '../helpers/probe';

// test/unit/app/presentation/useDevDebugSnapshotInputs.test.ts — 开发者调试浮层的两份输入：舞台「正在播放」的那一段（不在那个源上就是空），和此刻生效的那套双色主题。

const track = (patch: Partial<NowPlayingTrackSnapshot> = {}): NowPlayingTrackSnapshot => ({
    id: '1', title: 'Title', artist: 'Artist', album: 'Album', coverUrl: null, durationMs: 240000, ...patch,
});
const lyricPayload = (patch: Partial<NowPlayingLyricPayload> = {}): NowPlayingLyricPayload => ({
    source: null, title: 'Lyric title', artist: 'Lyric artist', durationMs: 180000,
    hasLyric: true, hasTranslatedLyric: false, hasKaraokeLyric: false,
    lrc: null, translatedLyric: null, karaokeLyric: null, ...patch,
});
const customTheme = { ...BASE_DUAL_THEME };
const aiTheme = { ...FALLBACK_AI_DUAL_THEME };

const makeDeps = (patch: Partial<DevDebugSnapshotInputsDeps> = {}): DevDebugSnapshotInputsDeps => ({
    stageSource: 'now-playing',
    nowPlayingConnectionStatus: 'connected',
    isNowPlayingStageActive: true,
    nowPlayingPaused: false,
    nowPlayingProgressMs: 30000,
    nowPlayingProgressQuality: 'precise',
    nowPlayingTrack: track(),
    nowPlayingLyricPayload: lyricPayload(),
    nowPlayingDebugInfo: {
        lastQuerySource: 'poll',
        lastQueryStatus: 'applied',
        lastResponseProgressMs: 1,
        lastResponseRttMs: 2,
        lastCandidateTimeSec: 3,
        lastDisplayTimeSec: 4,
        lastDriftSec: 5,
        lastError: null,
    },
    bgMode: 'ai',
    customTheme: null,
    aiTheme: null,
    ...patch,
});

describe('useDevDebugSnapshotInputs', () => {
    it('off the now-playing source the stage part of the snapshot is simply absent', () => {
        let deps = makeDeps({ stageSource: 'playercap' });
        const probe = mountHook(() => useDevDebugSnapshotInputs(deps));
        expect(probe.last().nowPlayingDebugSnapshot).toBeNull();

        deps = makeDeps({ stageSource: null });
        probe.rerender();
        expect(probe.last().nowPlayingDebugSnapshot).toBeNull();
    });

    it('the stage part reports the track on stage in seconds, with the clock own account beside it', () => {
        const deps = makeDeps({ nowPlayingTrack: track({ title: 'Stage title', durationMs: 250500 }) });
        const snapshot = mountHook(() => useDevDebugSnapshotInputs(deps)).last().nowPlayingDebugSnapshot;

        expect(snapshot).toEqual({
            connectionStatus: 'connected',
            isActive: true,
            paused: false,
            progressMs: 30000,
            progressQuality: 'precise',
            trackTitle: 'Stage title',
            durationSec: 250.5,
            ...deps.nowPlayingDebugInfo,
        });
    });

    it('with no track on stage the title and the length come from the lyric payload, and with neither they are empty', () => {
        let deps = makeDeps({ nowPlayingTrack: null });
        const probe = mountHook(() => useDevDebugSnapshotInputs(deps));
        expect(probe.last().nowPlayingDebugSnapshot).toMatchObject({ trackTitle: 'Lyric title', durationSec: 180 });

        deps = makeDeps({ nowPlayingTrack: null, nowPlayingLyricPayload: null });
        probe.rerender();
        expect(probe.last().nowPlayingDebugSnapshot).toMatchObject({ trackTitle: null, durationSec: 0 });
    });

    it('a track with no length of its own borrows the length the lyric payload names', () => {
        const deps = makeDeps({ nowPlayingTrack: track({ durationMs: null }), nowPlayingLyricPayload: lyricPayload({ durationMs: 90000 }) });
        const snapshot = mountHook(() => useDevDebugSnapshotInputs(deps)).last().nowPlayingDebugSnapshot;

        expect(snapshot).toMatchObject({ trackTitle: 'Title', durationSec: 90 });
    });

    it('the theme in effect: the saved one when custom is chosen, the AI one with its fallback, and otherwise the base theme', () => {
        const themeOf = (patch: Partial<DevDebugSnapshotInputsDeps>) => mountHook(() => useDevDebugSnapshotInputs(makeDeps(patch))).last().activeDualTheme;

        expect(themeOf({ bgMode: 'custom', customTheme })).toBe(customTheme);
        expect(themeOf({ bgMode: 'custom', customTheme: null })).toBe(BASE_DUAL_THEME);
        expect(themeOf({ bgMode: 'ai', aiTheme })).toBe(aiTheme);
        expect(themeOf({ bgMode: 'ai', aiTheme: null })).toBe(FALLBACK_AI_DUAL_THEME);
        expect(themeOf({ bgMode: 'default', customTheme, aiTheme })).toBe(BASE_DUAL_THEME);
    });

    it('neither value is rebuilt while what it reads stays the same, and each ignores the other changes', () => {
        let deps = makeDeps({ bgMode: 'custom', customTheme });
        const probe = mountHook(() => useDevDebugSnapshotInputs(deps));
        const first = probe.last();

        probe.rerender();
        expect(probe.last().nowPlayingDebugSnapshot).toBe(first.nowPlayingDebugSnapshot);
        expect(probe.last().activeDualTheme).toBe(first.activeDualTheme);

        deps = { ...deps, nowPlayingProgressMs: 31000 };
        probe.rerender();
        expect(probe.last().nowPlayingDebugSnapshot).not.toBe(first.nowPlayingDebugSnapshot);
        expect(probe.last().activeDualTheme).toBe(first.activeDualTheme);

        deps = { ...deps, bgMode: 'default' };
        probe.rerender();
        expect(probe.last().activeDualTheme).toBe(BASE_DUAL_THEME);

        // 换了一首同名长度的曲目：只看时长的话会漏掉，标题本身也在读的范围内。
        deps = { ...deps, nowPlayingTrack: track({ title: 'Renamed' }) };
        probe.rerender();
        expect(probe.last().nowPlayingDebugSnapshot).not.toBe(first.nowPlayingDebugSnapshot);
        expect(probe.last().nowPlayingDebugSnapshot).toMatchObject({ trackTitle: 'Renamed', durationSec: 240 });
    });
});
