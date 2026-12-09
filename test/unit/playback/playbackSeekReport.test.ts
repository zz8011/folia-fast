// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteControlCommand } from '@/types/remoteControl';
import { idleVideoExportState } from '@/types/videoExport';
import { PlayerState, type SongResult } from '@/types';
import { useElectronPlaybackBridge } from '@/components/app/playback/bridges/useElectronPlaybackBridge';
import { usePlaybackInteractionBridge } from '@/components/app/playback/bridges/usePlaybackInteractionBridge';
import { useFoliaCoreRuntime, type FoliaCoreDebugHandle, type UseFoliaCoreRuntimeOptions } from '@/hooks/useFoliaCoreRuntime';
import { currentTime } from '@/stores/motionSignals';
import { useAppViewStore } from '@/stores/useAppViewStore';
import { usePlaybackStore } from '@/stores/usePlaybackStore';
import { getPlaybackSongKey } from '@/utils/appPlaybackGuards';
// test/unit/playback/playbackSeekReport.test.ts
// 方向键与远控两条 seek 旁路的上报：和主进度条一样交给运行时核，切歌时它才知道上一首歌停在哪（暂停时经 seek 跳到曲末不判早退）；两条桥真实挂载，接法与 App.tsx 相同。

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Stage = { song: SongResult; durationSec: number; playerState: PlayerState };
type CoreProps = UseFoliaCoreRuntimeOptions & { wired: boolean };
type StageSeekRequest = { requestId: string; action: 'seek'; positionMs?: number };

const song = (id: string): SongResult => ({ id, name: id, isLocal: true, localRef: { songId: id }, sourceRef: { kind: 'local', mediaId: id } } as unknown as SongResult);
const longSong = song('song-long');
const shortSong = song('song-short');
const nextSong = song('song-next');

const deckRef: { current: HTMLAudioElement | null } = { current: null };
const stageLyricsClockRef = { current: { startTimeSec: 0, endTimeSec: 0, baseTimeSec: 0, startedAtMs: null } };
let remoteCommand: ((command: RemoteControlCommand) => void) | null = null;
let stageRequest: ((request: StageSeekRequest) => void) | null = null;

/** 运行时核先建，方向键桥拿它的 recordSeek 当上报。 */
function KeyboardHost({ wired, ...core }: CoreProps) {
    const foliaCoreRuntime = useFoliaCoreRuntime(core);
    usePlaybackInteractionBridge({
        stageActiveEntryKind: null,
        isNowPlayingStageActive: false,
        audioRef: deckRef,
        seekDuringTransition: () => false,
        ...(wired ? { onSeek: foliaCoreRuntime.recordSeek } : {}),
        stageLyricsClockRef,
        cyclePlayerChromeVisibilityMode: () => undefined,
        handleNextTrack: () => undefined,
        handlePrevTrack: () => undefined,
        navigateBackFromPlayer: () => undefined,
        pausePlayback: () => undefined,
        resumePlayback: async () => undefined,
        syncStageLyricsClock: () => undefined,
    });
    return null;
}

/** 运行时核先建，远控桥（遥控窗口的 seek 命令与 Stage 播放器的 seek 请求）拿它的 recordSeek 当上报。 */
function RemoteHost({ wired, ...core }: CoreProps) {
    const foliaCoreRuntime = useFoliaCoreRuntime(core);
    useElectronPlaybackBridge({
        isElectronWindow: true,
        playerChromeVisibilityMode: 'auto-hide',
        isStagePlayerSnapshotEnabled: false,
        isNowPlayingControlDisabledRef: { current: false },
        audioRef: deckRef,
        effectiveLoopMode: 'off',
        isNowPlayingStageActive: false,
        externalTrackTitle: null,
        externalTrackArtist: null,
        mediaSessionPlayRef: { current: async () => undefined },
        mediaSessionPauseRef: { current: () => undefined },
        mediaSessionPrevRef: { current: () => undefined },
        mediaSessionNextRef: { current: () => undefined },
        taskbarHasTrackRef: { current: true },
        taskbarPlayerStateRef: { current: PlayerState.PAUSED },
        exportState: idleVideoExportState(),
        onRemoteTransitionSeek: () => false,
        ...(wired ? { onRemoteSeek: foliaCoreRuntime.recordSeek } : {}),
        publishTrackTransition: false,
        isTrackTransitionAudible: () => false,
        isLiked: false,
    });
    return null;
}

/** 每个用例挂过的 root：统一在收尾时卸载。 */
const roots: Root[] = [];

/**
 * 挂上运行时核和一条播放桥。`wired` 关掉时桥收不到上报：只为看清少了它，切歌时运行时会从哪一秒算起。
 * store 与 props 取同一首歌——hook 靠 store 认“钟面上的进度属于哪首歌”。
 */
const mount = (Host: (props: CoreProps) => null, initial: Stage, wired = true) => {
    const render = (stage: Stage) => {
        const props: CoreProps = {
            wired,
            analyserRef: { current: null },
            effectiveVolume: 0.5,
            songKey: getPlaybackSongKey(stage.song),
            durationSec: stage.durationSec,
            playerState: stage.playerState,
        };
        act(() => {
            usePlaybackStore.setState({ currentSong: stage.song, duration: stage.durationSec, playerState: stage.playerState });
            roots[0].render(React.createElement(Host, props));
        });
    };
    roots.push(createRoot(document.createElement('div')));
    render(initial);
    return { render };
};

const press = (code: string) => act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code, key: code, bubbles: true }));
});

const flightRecords = () => (window as unknown as { __foliaCoreDebug?: FoliaCoreDebugHandle }).__foliaCoreDebug!.dumpFlightRecorder();
/** 宿主记下的每一次 seek：从哪一秒到哪一秒。 */
const seeks = () => flightRecords()
    .filter(record => record.module === 'foliaCore' && record.event === 'seek')
    .map(record => record.state_before);
/** 观测引擎收到的交互信号，按时间顺序。 */
const signals = () => flightRecords()
    .filter(record => record.module === 'runtime' && record.event === 'user_event')
    .map(record => record.state_before);

const longStage: Stage = { song: longSong, durationSec: 200, playerState: PlayerState.PAUSED };
const shortPlaying: Stage = { song: shortSong, durationSec: 12, playerState: PlayerState.PLAYING };
const shortPaused: Stage = { song: shortSong, durationSec: 12, playerState: PlayerState.PAUSED };

/**
 * 听到 7 秒时暂停，经 seek 跳到这首 12 秒歌的曲末，然后切歌（主链的同步段：歌已换、钟面归零、transport 落 IDLE）。
 * 返回切歌之后观测引擎收到的全部信号。
 */
const pauseThenSeekToTheEndThenChange = (seekToTheEnd: () => void, Host: (props: CoreProps) => null, wired = true) => {
    const app = mount(Host, shortPlaying, wired);
    currentTime.set(7);
    app.render(shortPaused);
    seekToTheEnd();
    act(() => usePlaybackStore.setState({ currentSong: nextSong, playerState: PlayerState.IDLE }));
    currentTime.set(0);
    app.render({ song: nextSong, durationSec: 200, playerState: PlayerState.IDLE });
    return signals();
};

beforeEach(() => {
    vi.useFakeTimers();
    currentTime.set(0);
    // 一块真元素：远控桥会给 deck 挂 seeking / seeked 监听。
    deckRef.current = document.createElement('audio');
    usePlaybackStore.setState({
        activePlaybackContext: 'main', audioSrc: 'blob:song', playbackRoute: 'web',
        currentSong: longSong, playerState: PlayerState.PAUSED, duration: 200,
    });
    useAppViewStore.setState({ view: 'player', isPanelOpen: false });
    // 主窗口桥在 electron 里用到的几个口：两个 seek 入口记下回调，快照发布给一个空 Promise。
    window.electron = {
        getPlaybackSyncBridgeStatus: () => Promise.resolve({ remoteControlOpen: false, discordPresenceEnabled: false }),
        onRemoteControlCommand: (callback: (command: RemoteControlCommand) => void) => {
            remoteCommand = callback;
            return () => { remoteCommand = null; };
        },
        onStagePlayerControlRequest: (callback: (request: StageSeekRequest) => void) => {
            stageRequest = callback;
            return () => { stageRequest = null; };
        },
        publishRemoteControlSnapshot: () => Promise.resolve(),
        completeStagePlayerControlRequest: () => Promise.resolve(true),
    } as unknown as typeof window.electron;
});

afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    delete (window as { electron?: unknown }).electron;
    remoteCommand = null;
    stageRequest = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('the arrow keys report their seeks to the runtime', () => {
    it('reports each one, from where the key found the song to where it lands', () => {
        mount(KeyboardHost, longStage);
        currentTime.set(30);
        press('ArrowRight');
        // 钟面跟着 deck 走，线上一样新的一拍读到 35。
        currentTime.set(deckRef.current!.currentTime);
        press('ArrowLeft');
        expect(deckRef.current!.currentTime).toBe(30);
        expect(seeks()).toEqual([{ fromSec: 30, toSec: 35 }, { fromSec: 35, toSec: 30 }]);
        expect(signals()).toEqual([{ seek: 5 / 30 }, { seek: 5 / 30 }]);
    });

    it('tells the runtime a paused song was left at its end, so changing it is not an early exit', () => {
        expect(pauseThenSeekToTheEndThenChange(() => press('ArrowRight'), KeyboardHost))
            .toEqual([{ idle: 1 }, { seek: 5 / 30 }, { skip: 0, earlyExit: 0 }]);
        expect(seeks()).toEqual([{ fromSec: 7, toSec: 12 }]);
    });

    it('leaves the runtime measuring from where the song paused when no report arrives: 7 of 12 seconds is an early exit', () => {
        expect(pauseThenSeekToTheEndThenChange(() => press('ArrowRight'), KeyboardHost, false))
            .toEqual([{ idle: 1 }, { skip: 1, earlyExit: 1 }]);
        expect(seeks()).toEqual([]);
    });

    it('does not seek or report a seek when the player has no current song', () => {
        usePlaybackStore.setState({ currentSong: null, audioSrc: 'blob:song', playbackRoute: 'web', playerState: PlayerState.PAUSED, duration: 0 });
        const onSeek = vi.fn<(fromSec: number, toSec: number) => void>();
        function EmptyHost() {
            usePlaybackInteractionBridge({
                stageActiveEntryKind: null,
                isNowPlayingStageActive: false,
                audioRef: deckRef,
                seekDuringTransition: () => false,
                onSeek,
                stageLyricsClockRef,
                cyclePlayerChromeVisibilityMode: () => undefined,
                handleNextTrack: () => undefined,
                handlePrevTrack: () => undefined,
                navigateBackFromPlayer: () => undefined,
                pausePlayback: () => undefined,
                resumePlayback: async () => undefined,
                syncStageLyricsClock: () => undefined,
            });
            return null;
        }
        const root = createRoot(document.createElement('div'));
        roots.push(root);
        act(() => root.render(React.createElement(EmptyHost)));
        currentTime.set(10);
        press('ArrowRight');
        press('ArrowLeft');
        expect(onSeek).not.toHaveBeenCalled();
        expect(deckRef.current!.currentTime).toBe(0);
        expect(currentTime.get()).toBe(10);
    });
});

describe('the remote reports its seeks to the runtime', () => {
    it('reports the remote\'s own seek and the Stage player\'s, from where each found the song to where it lands', () => {
        mount(RemoteHost, longStage);
        currentTime.set(30);
        act(() => remoteCommand!({ type: 'seek', time: 48 }));
        expect(deckRef.current!.currentTime).toBe(48);
        act(() => stageRequest!({ requestId: 'r1', action: 'seek', positionMs: 61_000 }));
        expect(seeks()).toEqual([{ fromSec: 30, toSec: 48 }, { fromSec: 48, toSec: 61 }]);
        expect(signals()).toEqual([{ seek: 0.6 }, { seek: 13 / 30 }]);
    });

    it('tells the runtime a paused song was left at its end, so changing it is not an early exit', () => {
        const seekPastTheEnd = () => act(() => remoteCommand!({ type: 'seek', time: 30 }));
        expect(pauseThenSeekToTheEndThenChange(seekPastTheEnd, RemoteHost))
            .toEqual([{ idle: 1 }, { seek: 5 / 30 }, { skip: 0, earlyExit: 0 }]);
        // 远控要的是 30 秒，落在歌曲时长上。
        expect(seeks()).toEqual([{ fromSec: 7, toSec: 12 }]);
    });
});
