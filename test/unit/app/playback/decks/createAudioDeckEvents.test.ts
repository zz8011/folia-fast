// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlayerState, type SongResult } from '@/types';
import { usePlaybackStore } from '@/stores/usePlaybackStore';
import { currentTime } from '@/stores/motionSignals';
import { createAudioDeckEvents, type AudioDeckEventsDeps } from '@/components/app/playback/decks/createAudioDeckEvents';

// test/unit/app/playback/decks/createAudioDeckEvents.test.ts — 两个 automix deck 的元素事件处理：只有正在听的那一副驱动播放器状态，画面停在上首歌时时钟跟着另一副，本地曲目尾部的解码错误按「放完了」处理。

const mocks = vi.hoisted(() => ({
    isFadingOut: vi.fn((): boolean => false),
    flush: vi.fn(),
    handleOnlineMediaFailure: vi.fn(),
    notePreviewPlaying: vi.fn(),
}));

vi.mock('@/services/playbackFade', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    playbackFade: { isFadingOut: mocks.isFadingOut, flush: mocks.flush },
}));
vi.mock('@/components/app/playback/handleOnlineMediaFailure', () => ({ handleOnlineMediaFailure: mocks.handleOnlineMediaFailure }));
vi.mock('@/components/app/playback/source/previewNotice', () => ({ notePreviewPlaying: mocks.notePreviewPlaying }));

interface DeckState {
    currentTime: number;
    duration: number;
    paused: boolean;
    ended: boolean;
    currentSrc: string;
    loop: boolean;
    error: { code: number } | null;
}

let playResult: Promise<void> | undefined;

/** 一副 deck 的元素；媒体状态都在 `value` 里，jsdom 自己不会放媒体。 */
const makeDeck = (state: Partial<DeckState> = {}) => {
    const value: DeckState = {
        currentTime: 0, duration: 180, paused: false, ended: false, currentSrc: 'blob:deck', loop: false, error: null, ...state,
    };
    const element = document.createElement('audio');
    Object.defineProperties(element, {
        currentTime: { configurable: true, get: () => value.currentTime, set: (next: number) => { value.currentTime = next; } },
        duration: { configurable: true, get: () => value.duration },
        paused: { configurable: true, get: () => value.paused },
        ended: { configurable: true, get: () => value.ended },
        currentSrc: { configurable: true, get: () => value.currentSrc },
        loop: { configurable: true, get: () => value.loop, set: (next: boolean) => { value.loop = next; } },
        error: { configurable: true, get: () => value.error },
    });
    element.play = vi.fn(() => playResult) as unknown as HTMLMediaElement['play'];
    element.load = vi.fn();
    return { element, value };
};

const makeAutomix = (listened: HTMLAudioElement | null) => ({
    isTransitionAudible: vi.fn((): boolean => false),
    isActiveDeck: vi.fn((element: HTMLAudioElement) => element === listened),
    handleActiveDeckPlaying: vi.fn(),
    checkTransitionPoint: vi.fn(),
    handleTailEnded: vi.fn(),
});
type FakeAutomix = ReturnType<typeof makeAutomix>;

const song = (patch: Partial<SongResult> = {}): SongResult => ({
    id: 1, name: 'Track', artists: [], album: { id: 1, name: 'Album' }, durationMs: 1000, ...patch,
} as SongResult);
const localSong = Object.assign(song(), { isLocal: true, localRef: { songId: 'local-1' } });
const stageSong = Object.assign(song(), { sourceRef: { kind: 'stage', mediaId: '1' } });

const makeDeps = (automix: FakeAutomix, overrides: Partial<AudioDeckEventsDeps> = {}): AudioDeckEventsDeps => ({
    automix: automix as unknown as AudioDeckEventsDeps['automix'],
    audioSrc: 'https://example.test/track.mp3',
    currentSong: song(),
    duration: 180,
    playerState: PlayerState.PLAYING,
    effectiveLoopMode: 'off',
    isShowingTail: false,
    t: (key: string) => key,
    loopPositionRef: { current: null },
    setPlayerState: vi.fn(),
    setDuration: vi.fn(),
    setupAudioAnalyzer: vi.fn(),
    cacheSongAssets: vi.fn(),
    shouldAutoPlay: { current: true },
    pendingResumeTimeRef: { current: null },
    playbackAutoSkipCountRef: { current: 3 },
    lastAudioRecoverySourceRef: { current: 'https://example.test/old.mp3' },
    handleNextTrack: vi.fn(),
    skipAfterPlaybackFailure: vi.fn(),
    recoverOnlinePlaybackSource: vi.fn(),
    handleTranscodeFallback: vi.fn((): boolean => false),
    ...overrides,
});

const ADVANCE = { allowStopOnMissing: true, playedToEnd: true, shouldNavigateToPlayer: false };

beforeEach(() => {
    // vitest 的 jsdom 环境没有把 MediaError 挂到全局；数值照 lib.dom。
    vi.stubGlobal('MediaError', { MEDIA_ERR_DECODE: 3, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 });
    currentTime.set(0);
    playResult = undefined;
    mocks.isFadingOut.mockReturnValue(false);
    usePlaybackStore.setState({ isLoadingToPlay: false });
});

afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    usePlaybackStore.setState({ isLoadingToPlay: false });
});

describe('createAudioDeckEvents', () => {
    it('lets the deck that is not being listened to drive nothing, and only hands the queue over when it ends or fails', () => {
        const other = makeDeck({ currentTime: 50 });
        const automix = makeAutomix(null);
        const deps = makeDeps(automix);
        const events = createAudioDeckEvents(deps);
        usePlaybackStore.setState({ isLoadingToPlay: true });

        events.notePlay(other.element);
        events.notePlaying(other.element);
        events.notePause(other.element);
        events.noteTimeUpdate(other.element);
        events.noteLoadedMetadata(other.element);
        expect(deps.setPlayerState).not.toHaveBeenCalled();
        expect(deps.setDuration).not.toHaveBeenCalled();
        expect(deps.setupAudioAnalyzer).not.toHaveBeenCalled();
        expect(automix.checkTransitionPoint).not.toHaveBeenCalled();
        expect(currentTime.get()).toBe(0);

        events.noteEnded(other.element);
        expect(automix.handleTailEnded).toHaveBeenCalledOnce();
        expect(deps.handleNextTrack).not.toHaveBeenCalled();
        events.noteError(other.element);
        expect(automix.handleTailEnded).toHaveBeenCalledTimes(2);
        // 不是正在听的那一副出错：「正在加载去播放」的状态不归它收。
        expect(usePlaybackStore.getState().isLoadingToPlay).toBe(true);
        expect(deps.skipAfterPlaybackFailure).not.toHaveBeenCalled();
    });

    it('the deck being listened to starting to play moves the transport, the intent refs, the clock, the analyser, the preview notice and the blend', () => {
        const deck = makeDeck({ currentTime: 41.5, currentSrc: 'blob:deck-A' });
        const automix = makeAutomix(deck.element);
        const deps = makeDeps(automix);
        createAudioDeckEvents(deps).notePlay(deck.element);

        expect(deps.setPlayerState).toHaveBeenCalledWith(PlayerState.PLAYING);
        expect(deps.shouldAutoPlay.current).toBe(false);
        expect(currentTime.get()).toBe(41.5);
        expect(deps.setupAudioAnalyzer).not.toHaveBeenCalled();

        createAudioDeckEvents(deps).notePlaying(deck.element);
        expect(deps.setPlayerState).toHaveBeenCalledTimes(2);
        expect(deps.playbackAutoSkipCountRef.current).toBe(0);
        expect(deps.lastAudioRecoverySourceRef.current).toBeNull();
        expect(deps.setupAudioAnalyzer).toHaveBeenCalledOnce();
        expect(mocks.notePreviewPlaying).toHaveBeenCalledWith('blob:deck-A', deps.t);
        expect(automix.handleActiveDeckPlaying).toHaveBeenCalledOnce();
    });

    it('while the picture is held the arriving deck leaves the visible clock alone', () => {
        const deck = makeDeck({ currentTime: 41.5 });
        const automix = makeAutomix(deck.element);
        const deps = makeDeps(automix, { isShowingTail: true });
        const events = createAudioDeckEvents(deps);

        events.notePlay(deck.element);
        events.notePlaying(deck.element);
        events.noteLoadedMetadata(deck.element);
        expect(currentTime.get()).toBe(0);
        // 过渡规划要时长，所以时长照写；拒绝混合的最后机会也不省。
        expect(deps.setDuration).toHaveBeenCalledWith(180);
        expect(automix.handleActiveDeckPlaying).toHaveBeenCalledOnce();
    });

    it('a pause that follows a failed source is not the listener pausing, and a track that ran out is not left paused', () => {
        const deck = makeDeck({ error: { code: 4 } });
        const deps = makeDeps(makeAutomix(deck.element));
        const events = createAudioDeckEvents(deps);

        events.notePause(deck.element);
        expect(deps.setPlayerState).not.toHaveBeenCalled();
        expect(deps.shouldAutoPlay.current).toBe(true);

        deck.value.error = null;
        deck.value.ended = true;
        events.notePause(deck.element);
        expect(deps.setPlayerState).not.toHaveBeenCalled();

        deck.value.ended = false;
        events.notePause(deck.element);
        expect(deps.shouldAutoPlay.current).toBe(false);
        expect(deps.setPlayerState).toHaveBeenCalledOnce();
        expect(deps.setPlayerState).toHaveBeenCalledWith(PlayerState.PAUSED);
    });

    it('while the picture is held the visible clock follows the deck of the track still on screen', () => {
        const listened = makeDeck({ currentTime: 12 });
        const shown = makeDeck({ currentTime: 170 });
        const automix = makeAutomix(listened.element);
        const events = createAudioDeckEvents(makeDeps(automix, { isShowingTail: true }));

        events.noteTimeUpdate(listened.element);
        expect(currentTime.get()).toBe(0);
        events.noteTimeUpdate(shown.element);
        expect(currentTime.get()).toBe(170);
        events.noteSeeked(listened.element);
        expect(currentTime.get()).toBe(170);
        shown.value.currentTime = 171;
        events.noteSeeked(shown.element);
        expect(currentTime.get()).toBe(171);
    });

    it('a deck that is not moving, or is still fading out from a pause, neither reads as playing nor arms a blend', () => {
        const deck = makeDeck({ paused: true });
        const automix = makeAutomix(deck.element);
        const deps = makeDeps(automix, { playerState: PlayerState.PAUSED });
        createAudioDeckEvents(deps).noteTimeUpdate(deck.element);
        expect(deps.setPlayerState).not.toHaveBeenCalled();
        expect(automix.checkTransitionPoint).not.toHaveBeenCalled();

        deck.value.paused = false;
        mocks.isFadingOut.mockReturnValue(true);
        createAudioDeckEvents(deps).noteTimeUpdate(deck.element);
        expect(deps.setPlayerState).not.toHaveBeenCalled();
        expect(automix.checkTransitionPoint).not.toHaveBeenCalled();

        mocks.isFadingOut.mockReturnValue(false);
        createAudioDeckEvents(deps).noteTimeUpdate(deck.element);
        expect(deps.setPlayerState).toHaveBeenCalledWith(PlayerState.PLAYING);
        expect(automix.checkTransitionPoint).toHaveBeenCalledWith(0);
    });

    it('a single-loop wrap caches the song only on the same source, once per wrap, and never for a blob address or a stage track', () => {
        const deck = makeDeck({ loop: true, currentTime: 179.6 });
        const deps = makeDeps(makeAutomix(deck.element));
        const events = createAudioDeckEvents(deps);

        events.noteTimeUpdate(deck.element);
        expect(deps.cacheSongAssets).not.toHaveBeenCalled();

        deck.value.currentTime = 0.2;
        events.noteTimeUpdate(deck.element);
        expect(deps.cacheSongAssets).toHaveBeenCalledOnce();
        expect(deps.loopPositionRef.current).toEqual({ src: 'blob:deck', time: 0.2 });
        // 同一位置再报一次不是又绕了一圈。
        events.noteTimeUpdate(deck.element);
        expect(deps.cacheSongAssets).toHaveBeenCalledOnce();

        // 跳到另一首的末尾再回到这一首的开头：上一条位置是别的源记的，不算绕圈。
        deck.value.currentSrc = 'blob:other';
        deck.value.currentTime = 179.8;
        events.noteTimeUpdate(deck.element);
        deck.value.currentSrc = 'blob:deck';
        deck.value.currentTime = 0.1;
        events.noteTimeUpdate(deck.element);
        expect(deps.cacheSongAssets).toHaveBeenCalledOnce();

        const stage = makeDeck({ loop: true, currentTime: 179.6 });
        const stageDeps = makeDeps(makeAutomix(stage.element), { currentSong: stageSong });
        const stageEvents = createAudioDeckEvents(stageDeps);
        stageEvents.noteTimeUpdate(stage.element);
        stage.value.currentTime = 0.1;
        stageEvents.noteTimeUpdate(stage.element);
        expect(stageDeps.cacheSongAssets).not.toHaveBeenCalled();

        deck.value.loop = false;
        events.noteTimeUpdate(deck.element);
        expect(deps.loopPositionRef.current).toBeNull();
    });

    it('a track that ran out is cached, finishes a pause that is still fading, lets single loop replay it, and otherwise steps on without navigating', () => {
        const deck = makeDeck({ ended: true });
        const automix = makeAutomix(deck.element);
        const deps = makeDeps(automix);

        mocks.isFadingOut.mockReturnValue(true);
        createAudioDeckEvents(deps).noteEnded(deck.element);
        expect(deps.cacheSongAssets).toHaveBeenCalledOnce();
        expect(mocks.flush).toHaveBeenCalledOnce();
        expect(deps.handleNextTrack).not.toHaveBeenCalled();

        mocks.isFadingOut.mockReturnValue(false);
        createAudioDeckEvents({ ...deps, effectiveLoopMode: 'one' }).noteEnded(deck.element);
        expect(deps.handleNextTrack).not.toHaveBeenCalled();

        createAudioDeckEvents({ ...deps, effectiveLoopMode: 'all' }).noteEnded(deck.element);
        expect(deps.handleNextTrack).toHaveBeenCalledWith(ADVANCE);
        expect(deps.cacheSongAssets).toHaveBeenCalledTimes(3);
    });

    it('a pending resume position is honoured but never into the last quarter second; with none the clock starts from zero', () => {
        const deck = makeDeck({ duration: 200 });
        const deps = makeDeps(makeAutomix(deck.element));
        deps.pendingResumeTimeRef.current = 199.95;

        createAudioDeckEvents(deps).noteLoadedMetadata(deck.element);
        expect(deck.value.currentTime).toBe(199.75);
        expect(currentTime.get()).toBe(199.75);
        expect(deps.pendingResumeTimeRef.current).toBeNull();

        deps.pendingResumeTimeRef.current = 30;
        deck.value.duration = Number.NaN;
        createAudioDeckEvents(deps).noteLoadedMetadata(deck.element);
        expect(deck.value.currentTime).toBe(30);
        expect(deps.pendingResumeTimeRef.current).toBeNull();

        deck.value.currentTime = 88;
        createAudioDeckEvents(deps).noteLoadedMetadata(deck.element);
        expect(currentTime.get()).toBe(0);
        expect(deps.pendingResumeTimeRef.current).toBeNull();
    });

    it('a held picture keeps its clock and its pending resume position when the arriving deck reports its length', () => {
        const deck = makeDeck({ duration: 200 });
        const deps = makeDeps(makeAutomix(deck.element), { isShowingTail: true });
        deps.pendingResumeTimeRef.current = 40;

        createAudioDeckEvents(deps).noteLoadedMetadata(deck.element);
        expect(deps.setDuration).toHaveBeenCalledWith(200);
        expect(deck.value.currentTime).toBe(0);
        expect(currentTime.get()).toBe(0);
        expect(deps.pendingResumeTimeRef.current).toBe(40);
    });

    it('a local track that fails to decode within its last seconds counts as played to the end: to idle, then on to the next track', () => {
        const tail = makeDeck({ currentTime: 178.2, error: { code: MediaError.MEDIA_ERR_DECODE } });
        const automix = makeAutomix(tail.element);
        const deps = makeDeps(automix, { currentSong: localSong });
        usePlaybackStore.setState({ isLoadingToPlay: true });

        createAudioDeckEvents(deps).noteError(tail.element);
        expect(currentTime.get()).toBe(180);
        expect(deps.setPlayerState).toHaveBeenCalledOnce();
        expect(deps.setPlayerState).toHaveBeenCalledWith(PlayerState.IDLE);
        expect(deps.handleNextTrack).toHaveBeenCalledWith(ADVANCE);
        expect(deps.handleTranscodeFallback).not.toHaveBeenCalled();
        expect(deps.skipAfterPlaybackFailure).not.toHaveBeenCalled();
        expect(automix.handleTailEnded).not.toHaveBeenCalled();
        expect(usePlaybackStore.getState().isLoadingToPlay).toBe(true);

        // 长度读不出来时拿播放器记着的时长来量。
        const unknownLength = makeDeck({ currentTime: 178.5, duration: Number.NaN, error: { code: MediaError.MEDIA_ERR_DECODE } });
        const fallbackDeps = makeDeps(makeAutomix(unknownLength.element), { currentSong: localSong, duration: 180 });
        createAudioDeckEvents(fallbackDeps).noteError(unknownLength.element);
        expect(fallbackDeps.handleNextTrack).toHaveBeenCalledWith(ADVANCE);
    });

    it('on single loop that failure rewinds and plays again, and a refused play leaves the transport paused', async () => {
        const tail = makeDeck({ currentTime: 179, error: { code: MediaError.MEDIA_ERR_DECODE } });
        const deps = makeDeps(makeAutomix(tail.element), { currentSong: localSong, effectiveLoopMode: 'one' });
        const refused = Promise.reject(new Error('refused'));
        playResult = refused;

        createAudioDeckEvents(deps).noteError(tail.element);
        await refused.catch(() => undefined);
        expect(tail.value.currentTime).toBe(0);
        expect(tail.element.load).toHaveBeenCalledOnce();
        expect(deps.handleNextTrack).not.toHaveBeenCalled();
        expect(deps.setPlayerState).toHaveBeenCalledWith(PlayerState.IDLE);
        expect(deps.setPlayerState).toHaveBeenLastCalledWith(PlayerState.PAUSED);
    });

    it('a local track that fails earlier, or before it moved, is not a played-out track', () => {
        const middle = makeDeck({ currentTime: 176.9, error: { code: MediaError.MEDIA_ERR_DECODE } });
        const start = makeDeck({ currentTime: 0, error: { code: MediaError.MEDIA_ERR_DECODE } });
        const automix = makeAutomix(middle.element);
        automix.isActiveDeck = vi.fn((element: HTMLAudioElement) => element !== null);
        const deps = makeDeps(automix, { currentSong: localSong });
        const events = createAudioDeckEvents(deps);

        events.noteError(middle.element);
        expect(deps.setPlayerState).not.toHaveBeenCalled();
        expect(deps.handleNextTrack).not.toHaveBeenCalled();
        events.noteError(start.element);
        expect(deps.setPlayerState).not.toHaveBeenCalled();
        expect(deps.skipAfterPlaybackFailure).toHaveBeenCalledTimes(2);
    });

    it('any other failure stops showing the song as loading to play and lets the transcode fallback answer before anything else', () => {
        const deck = makeDeck({ currentTime: 10, error: { code: MediaError.MEDIA_ERR_DECODE } });
        const automix = makeAutomix(deck.element);
        const deps = makeDeps(automix, { currentSong: localSong });
        usePlaybackStore.setState({ isLoadingToPlay: true });

        vi.mocked(deps.handleTranscodeFallback).mockReturnValueOnce(true);
        createAudioDeckEvents(deps).noteError(deck.element);
        expect(deps.handleTranscodeFallback).toHaveBeenCalledWith(deck.element);
        expect(usePlaybackStore.getState().isLoadingToPlay).toBe(false);
        expect(deps.skipAfterPlaybackFailure).not.toHaveBeenCalled();

        createAudioDeckEvents(deps).noteError(deck.element);
        expect(deps.skipAfterPlaybackFailure).toHaveBeenCalledOnce();
        expect(mocks.handleOnlineMediaFailure).not.toHaveBeenCalled();
    });

    it('an online song that fails is handed to the address recovery with whether it was meant to be sounding', () => {
        const deck = makeDeck({ currentTime: 10, paused: true, error: { code: MediaError.MEDIA_ERR_DECODE } });
        const automix = makeAutomix(deck.element);
        const deps = makeDeps(automix, { playerState: PlayerState.PAUSED });
        deps.shouldAutoPlay.current = false;

        createAudioDeckEvents(deps).noteError(deck.element);
        expect(mocks.handleOnlineMediaFailure).toHaveBeenCalledWith(expect.objectContaining({ audioElement: deck.element, failedSrc: 'blob:deck', autoplay: false }));

        deck.value.paused = false;
        createAudioDeckEvents(deps).noteError(deck.element);
        expect(mocks.handleOnlineMediaFailure).toHaveBeenLastCalledWith(expect.objectContaining({ autoplay: true }));

        deps.shouldAutoPlay.current = true;
        deck.value.ended = true;
        deck.value.currentSrc = '';
        createAudioDeckEvents(deps).noteError(deck.element);
        // 元素报不出地址时拿播放器记着的那个。
        expect(mocks.handleOnlineMediaFailure).toHaveBeenLastCalledWith(expect.objectContaining({ failedSrc: deps.audioSrc ?? '', autoplay: true }));
        expect(deps.skipAfterPlaybackFailure).not.toHaveBeenCalled();
    });

    it('a stage track that fails is skipped like a local one, and with no source asked for a failure stops at the fallback', () => {
        const deck = makeDeck({ currentTime: 10, error: { code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED } });
        const automix = makeAutomix(deck.element);
        const deps = makeDeps(automix, { currentSong: stageSong });

        createAudioDeckEvents(deps).noteError(deck.element);
        expect(deps.skipAfterPlaybackFailure).toHaveBeenCalledOnce();
        expect(mocks.handleOnlineMediaFailure).not.toHaveBeenCalled();

        const noSource = makeDeps(automix, { audioSrc: null });
        createAudioDeckEvents(noSource).noteError(deck.element);
        expect(noSource.skipAfterPlaybackFailure).not.toHaveBeenCalled();
    });

    it('a deck that starts loading another source than the one the app is on is logged, outside a blend, only for the deck being listened to', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const deck = makeDeck();
        const other = makeDeck();
        deck.element.setAttribute('src', 'blob:stale');
        const automix = makeAutomix(deck.element);
        const deps = makeDeps(automix);
        const events = createAudioDeckEvents(deps);

        automix.isTransitionAudible.mockReturnValue(true);
        events.noteLoadStart('A', deck.element);
        automix.isTransitionAudible.mockReturnValue(false);
        events.noteLoadStart('A', other.element);
        createAudioDeckEvents({ ...deps, audioSrc: null }).noteLoadStart('A', deck.element);
        expect(log).not.toHaveBeenCalled();

        events.noteLoadStart('B', deck.element);
        expect(log).toHaveBeenCalledOnce();
        expect(log).toHaveBeenCalledWith(
            '[Audio] the active deck is loading something other than the current source',
            { deck: 'B', loading: 'blob:stale', audioSrc: deps.audioSrc?.slice(-40) },
        );

        deck.element.setAttribute('src', deps.audioSrc ?? '');
        events.noteLoadStart('A', deck.element);
        expect(log).toHaveBeenCalledOnce();
    });
});
