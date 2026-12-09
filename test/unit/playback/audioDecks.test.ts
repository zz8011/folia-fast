// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SongResult } from '@/types';
import type { AudioDecksProps } from '@/components/app/playback/AudioDecks';

// test/unit/playback/audioDecks.test.ts
// 两个 automix deck 的 <audio>（src/components/app/playback/AudioDecks.tsx）：一模一样、可互换，每个处理只认当前在放的那个；
// HiFi 路线上 mpv 放歌，不给 deck 源，事件什么都不做；按住画面期间进度条跟着正在收尾的那一个走。

vi.mock('@/components/app/playback/handleOnlineMediaFailure', () => ({ handleOnlineMediaFailure: vi.fn(async () => {}) }));

const { AudioDecks } = await import('@/components/app/playback/AudioDecks');
const { findPlaybackDecks, PLAYBACK_DECK_ATTRIBUTE } = await import('@/components/hifi/useWebEngineYield');
const { handleOnlineMediaFailure } = await import('@/components/app/playback/handleOnlineMediaFailure');
const { currentTime } = await import('@/stores/motionSignals');
const { usePlaybackStore } = await import('@/stores/usePlaybackStore');
const { PlayerState } = await import('@/types');

const song = (extra: Record<string, unknown>) => ({ id: 's1', name: 'song', ...extra }) as unknown as SongResult;
const localSong = () => song({ isLocal: true, localRef: { songId: 's1' } });
const onlineSong = () => song({ sourceRef: { kind: 'online', providerId: 'netease', mediaId: 's1' } });
const stageSong = () => song({ sourceRef: { kind: 'stage', mediaId: 's1' } });

/** A 牌在放、B 牌收尾的一对 deck，加上 App 交给它们的全部依赖（都记下调用）。 */
const makeProps = (overrides: Partial<AudioDecksProps> = {}) => {
    const automix = {
        deckSrc: vi.fn((deck: string) => `blob:deck-${deck}`),
        activeDeck: 'A',
        isActiveDeck: vi.fn((element: HTMLAudioElement) => element.getAttribute(PLAYBACK_DECK_ATTRIBUTE) === 'A'),
        isTransitionAudible: vi.fn(() => false),
        handleActiveDeckPlaying: vi.fn(),
        handleTailEnded: vi.fn(),
        checkTransitionPoint: vi.fn(),
        registerDeckA: vi.fn(),
        registerDeckB: vi.fn(),
    };
    const props = {
        playbackRoute: 'web',
        automix,
        effectiveLoopMode: 'off',
        audioSrc: 'blob:deck-A',
        isShowingTail: false,
        duration: 0,
        setPlayerState: vi.fn(),
        shouldAutoPlay: { current: true },
        setupAudioAnalyzer: vi.fn(),
        playbackAutoSkipCountRef: { current: 2 },
        lastAudioRecoverySourceRef: { current: 'blob:stale' },
        t: (key: string) => key,
        loopPositionRef: { current: null as { src: string; time: number } | null },
        cacheSongAssets: vi.fn(),
        setDuration: vi.fn(),
        pendingResumeTimeRef: { current: null as number | null },
        handleNextTrack: vi.fn(async () => {}),
        currentSong: null as SongResult | null,
        handleTranscodeFallback: vi.fn(() => false),
        recoverOnlinePlaybackSource: vi.fn(),
        skipAfterPlaybackFailure: vi.fn(),
        playerState: PlayerState.IDLE,
        ...overrides,
    };
    return { props: props as unknown as AudioDecksProps, automix };
};

const playerStates = (props: AudioDecksProps) => vi.mocked(props.setPlayerState).mock.calls.map(([state]) => state);
const lengths = (props: AudioDecksProps) => vi.mocked(props.setDuration).mock.calls.map(([value]) => value);
const nextTrackCalls = (props: AudioDecksProps) => vi.mocked(props.handleNextTrack).mock.calls;
/** What a deck's ref was handed, in order: the element on mount, null on unmount. */
const handed = (register: { mock: { calls: unknown[][] } }) => register.mock.calls.map(([value]) => value);

type MediaState = { currentTime?: number; duration?: number; paused?: boolean; ended?: boolean; error?: number | null };

/** jsdom 的媒体元素不会真的放：位置、长度、暂停态换成可控的假实现，交回它背后的值。 */
const media = (element: HTMLAudioElement, state: MediaState = {}) => {
    const values = { currentTime: 0, duration: Number.NaN, paused: true, ended: false, ...state };
    Object.defineProperties(element, {
        currentTime: { configurable: true, get: () => values.currentTime, set: (next: number) => { values.currentTime = next; } },
        duration: { configurable: true, get: () => values.duration },
        paused: { configurable: true, get: () => values.paused },
        ended: { configurable: true, get: () => values.ended },
        currentSrc: { configurable: true, get: () => element.getAttribute('src') ?? '' },
    });
    Object.defineProperty(element, 'error', { configurable: true, get: () => (values.error === undefined || values.error === null ? null : { code: values.error }) });
    return values;
};

const fire = (element: HTMLAudioElement, type: string) => act(() => { element.dispatchEvent(new Event(type)); });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let roots: Root[] = [];

const mount = (props: AudioDecksProps) => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(React.createElement(AudioDecks, props)));
    // 只认这一次挂载自己的两个 deck：同一个用例里挂了几对时，document 里不止这一对。
    const decks = Array.from(container.querySelectorAll('audio')).filter((element) => element.hasAttribute(PLAYBACK_DECK_ATTRIBUTE));
    const [deckA, deckB] = decks;
    return { deckA: deckA!, deckB: deckB! };
};

beforeEach(() => {
    currentTime.set(0);
    // The handlers ask the store which route is playing, not the prop: both say the same thing, as in App.
    usePlaybackStore.setState({ playbackRoute: 'web' });
    // jsdom has no MediaError class; the codes are what the handlers compare against.
    vi.stubGlobal('MediaError', { MEDIA_ERR_ABORTED: 1, MEDIA_ERR_NETWORK: 2, MEDIA_ERR_DECODE: 3, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    for (const root of roots) act(() => root.unmount());
    roots = [];
    document.body.innerHTML = '';
    vi.mocked(handleOnlineMediaFailure).mockClear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('AudioDecks', () => {
    it('mounts two decks marked A and B, each registered with its own automix slot, and lets go of them on unmount', () => {
        const { props, automix } = makeProps();

        const { deckA, deckB } = mount(props);

        expect(findPlaybackDecks(null)).toEqual([deckA, deckB]);
        expect(deckA.getAttribute(PLAYBACK_DECK_ATTRIBUTE)).toBe('A');
        expect(deckB.getAttribute(PLAYBACK_DECK_ATTRIBUTE)).toBe('B');
        expect(automix.registerDeckA).toHaveBeenCalledOnce();
        expect(automix.registerDeckA).toHaveBeenCalledWith(deckA);
        expect(automix.registerDeckB).toHaveBeenCalledOnce();
        expect(automix.registerDeckB).toHaveBeenCalledWith(deckB);
        // Each deck is handed the source the automix keeps for it.
        expect(automix.deckSrc.mock.calls).toEqual([['A'], ['B']]);
        expect(deckA.getAttribute('src')).toBe('blob:deck-A');
        expect(deckB.getAttribute('src')).toBe('blob:deck-B');

        for (const root of roots) act(() => root.unmount());
        roots = [];
        // The development build of React pads the detach call with undefined arguments: only the element matters.
        expect(handed(automix.registerDeckA)).toEqual([deckA, null]);
        expect(handed(automix.registerDeckB)).toEqual([deckB, null]);
    });

    it('hands no deck a source while the HiFi route plays', () => {
        const { props, automix } = makeProps({ playbackRoute: 'hifi' });
        usePlaybackStore.setState({ playbackRoute: 'hifi' });

        const { deckA, deckB } = mount(props);

        expect(deckA.hasAttribute('src')).toBe(false);
        expect(deckB.hasAttribute('src')).toBe(false);
        expect(automix.deckSrc).not.toHaveBeenCalled();
    });

    it('loops only the active deck, and only in single-loop mode', () => {
        const single = mount(makeProps({ effectiveLoopMode: 'one' }).props);
        expect(single.deckA.loop).toBe(true);
        expect(single.deckB.loop).toBe(false);

        const all = mount(makeProps({ effectiveLoopMode: 'all' }).props);
        expect(all.deckA.loop).toBe(false);
        expect(all.deckB.loop).toBe(false);
    });

    it('lets only the active deck drive the player: a background deck starting changes nothing', () => {
        const { props } = makeProps();
        const { deckA, deckB } = mount(props);
        media(deckA, { currentTime: 3 });
        media(deckB, { currentTime: 150 });

        fire(deckB, 'play');
        expect(props.setPlayerState).not.toHaveBeenCalled();
        expect(props.shouldAutoPlay.current).toBe(true);
        expect(currentTime.get()).toBe(0);

        fire(deckA, 'play');
        expect(playerStates(props)).toEqual([PlayerState.PLAYING]);
        expect(props.shouldAutoPlay.current).toBe(false);
        expect(currentTime.get()).toBe(3);
    });

    it('reads the active deck actually playing as the song under way', () => {
        const { props, automix } = makeProps();
        const { deckA, deckB } = mount(props);

        fire(deckB, 'playing');
        expect(props.setupAudioAnalyzer).not.toHaveBeenCalled();

        fire(deckA, 'playing');
        expect(props.setupAudioAnalyzer).toHaveBeenCalledOnce();
        expect(props.playbackAutoSkipCountRef.current).toBe(0);
        expect(props.lastAudioRecoverySourceRef.current).toBeNull();
        expect(automix.handleActiveDeckPlaying).toHaveBeenCalledOnce();
    });

    it('drops a pause that leaves a failed source, and one that leaves a finished track', () => {
        const { props } = makeProps();
        const { deckA } = mount(props);

        media(deckA, { error: MediaError.MEDIA_ERR_DECODE });
        fire(deckA, 'pause');
        expect(props.setPlayerState).not.toHaveBeenCalled();

        media(deckA, { error: null, ended: true });
        fire(deckA, 'pause');
        expect(props.setPlayerState).not.toHaveBeenCalled();

        media(deckA, { error: null, ended: false });
        fire(deckA, 'pause');
        expect(playerStates(props)).toEqual([PlayerState.PAUSED]);
        expect(props.shouldAutoPlay.current).toBe(false);
    });

    it('does nothing on either deck while the route is HiFi', () => {
        const { props, automix } = makeProps({ playbackRoute: 'hifi' });
        usePlaybackStore.setState({ playbackRoute: 'hifi' });
        const { deckA, deckB } = mount(props);
        media(deckA, { currentTime: 40, duration: 200, paused: false });

        for (const type of ['play', 'playing', 'pause', 'timeupdate', 'seeked', 'ended', 'loadedmetadata']) fire(deckA, type);
        fire(deckB, 'ended');

        expect(props.setPlayerState).not.toHaveBeenCalled();
        expect(props.setDuration).not.toHaveBeenCalled();
        expect(props.handleNextTrack).not.toHaveBeenCalled();
        expect(props.setupAudioAnalyzer).not.toHaveBeenCalled();
        expect(automix.handleTailEnded).not.toHaveBeenCalled();
        expect(automix.checkTransitionPoint).not.toHaveBeenCalled();
        expect(currentTime.get()).toBe(0);

        // A failed source is the loudest of them: on HiFi it is mpv's to handle, so the deck
        // neither hands it to the recovery, nor skips, nor tries a transcode.
        const failed = makeProps({ playbackRoute: 'hifi', currentSong: onlineSong() });
        const failedDecks = mount(failed.props);
        media(failedDecks.deckA, { error: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED, paused: false });
        fire(failedDecks.deckA, 'error');
        expect(failed.props.handleTranscodeFallback).not.toHaveBeenCalled();
        expect(failed.props.skipAfterPlaybackFailure).not.toHaveBeenCalled();
        expect(handleOnlineMediaFailure).not.toHaveBeenCalled();
    });

    it('drives the clock from the finishing deck while the picture is held, and from the active deck otherwise', () => {
        const held = makeProps({ isShowingTail: true });
        const heldDecks = mount(held.props);
        media(heldDecks.deckA, { currentTime: 10, paused: false });
        media(heldDecks.deckB, { currentTime: 180, paused: false });
        fire(heldDecks.deckB, 'timeupdate');
        expect(currentTime.get()).toBe(180);
        fire(heldDecks.deckA, 'timeupdate');
        expect(currentTime.get()).toBe(180);
        media(heldDecks.deckB, { currentTime: 181, paused: false });
        fire(heldDecks.deckB, 'seeked');
        expect(currentTime.get()).toBe(181);
        // The held picture is still a transition being planned from the arriving deck.
        expect(held.automix.checkTransitionPoint.mock.calls).toEqual([[10]]);

        currentTime.set(0);
        const live = makeProps();
        const liveDecks = mount(live.props);
        media(liveDecks.deckA, { currentTime: 10, paused: false });
        media(liveDecks.deckB, { currentTime: 180, paused: false });
        fire(liveDecks.deckB, 'timeupdate');
        // With the picture on the active deck, the finishing deck's ticks move nothing.
        expect(currentTime.get()).toBe(0);
        fire(liveDecks.deckA, 'timeupdate');
        expect(currentTime.get()).toBe(10);
        fire(liveDecks.deckB, 'seeked');
        expect(currentTime.get()).toBe(10);

        // A deck that is not moving is not approaching anything: no clock, no handover check.
        currentTime.set(5);
        media(liveDecks.deckA, { currentTime: 10, paused: true });
        fire(liveDecks.deckA, 'timeupdate');
        expect(currentTime.get()).toBe(5);
        expect(live.automix.checkTransitionPoint).toHaveBeenCalledOnce();
        expect(live.automix.checkTransitionPoint).toHaveBeenCalledWith(10);
    });

    it('ends the queue only when the active deck ends; a background deck ending just hands over', () => {
        const { props, automix } = makeProps();
        const { deckA, deckB } = mount(props);

        fire(deckB, 'ended');
        expect(automix.handleTailEnded).toHaveBeenCalledOnce();
        expect(props.handleNextTrack).not.toHaveBeenCalled();

        fire(deckA, 'ended');
        expect(nextTrackCalls(props)).toEqual([[{ allowStopOnMissing: true, playedToEnd: true, shouldNavigateToPlayer: false }]]);
        expect(automix.handleTailEnded).toHaveBeenCalledOnce();

        const looped = makeProps({ effectiveLoopMode: 'one' });
        const loopedDecks = mount(looped.props);
        fire(loopedDecks.deckA, 'ended');
        expect(looped.props.handleNextTrack).not.toHaveBeenCalled();
    });

    it('caches a track played in full: a single loop that wrapped on the same source, or a deck that ended; never a blob or a stage song', () => {
        const wrap = makeProps({ effectiveLoopMode: 'one', audioSrc: 'media:song', currentSong: localSong() });
        const wrapDecks = mount(wrap.props);
        media(wrapDecks.deckA, { currentTime: 199.5, duration: 200, paused: false });
        fire(wrapDecks.deckA, 'timeupdate');
        expect(wrap.props.cacheSongAssets).not.toHaveBeenCalled();
        media(wrapDecks.deckA, { currentTime: 0.4, duration: 200, paused: false });
        fire(wrapDecks.deckA, 'timeupdate');
        expect(wrap.props.cacheSongAssets).toHaveBeenCalledOnce();

        // A blob is not kept, whatever it did.
        const blob = makeProps({ effectiveLoopMode: 'one', audioSrc: 'blob:song', currentSong: localSong() });
        const blobDecks = mount(blob.props);
        media(blobDecks.deckA, { currentTime: 199.5, duration: 200, paused: false });
        fire(blobDecks.deckA, 'timeupdate');
        media(blobDecks.deckA, { currentTime: 0.4, duration: 200, paused: false });
        fire(blobDecks.deckA, 'timeupdate');
        expect(blob.props.cacheSongAssets).not.toHaveBeenCalled();

        // An ended deck means the same thing, on the same terms.
        const ended = makeProps({ audioSrc: 'media:song', currentSong: localSong() });
        const endedDecks = mount(ended.props);
        fire(endedDecks.deckA, 'ended');
        expect(ended.props.cacheSongAssets).toHaveBeenCalledOnce();
        const stage = makeProps({ audioSrc: 'media:song', currentSong: stageSong() });
        const stageDecks = mount(stage.props);
        fire(stageDecks.deckA, 'ended');
        expect(stage.props.cacheSongAssets).not.toHaveBeenCalled();
        const noSong = makeProps({ audioSrc: 'media:song', currentSong: null });
        const noSongDecks = mount(noSong.props);
        fire(noSongDecks.deckA, 'ended');
        expect(noSong.props.cacheSongAssets).not.toHaveBeenCalled();
    });

    it('writes the length on load, and the position only once the picture is released', () => {
        const { props } = makeProps();
        const { deckA, deckB } = mount(props);
        currentTime.set(7);
        media(deckA, { duration: 200 });
        media(deckB, { duration: 90 });

        fire(deckB, 'loadedmetadata');
        expect(props.setDuration).not.toHaveBeenCalled();
        expect(currentTime.get()).toBe(7);

        fire(deckA, 'loadedmetadata');
        expect(lengths(props)).toEqual([200]);
        expect(currentTime.get()).toBe(0);
    });

    it('resumes at the asked position, never past a quarter second before the end, and not while the picture is held', () => {
        const nearEnd = makeProps();
        nearEnd.props.pendingResumeTimeRef.current = 200.5;
        const first = mount(nearEnd.props);
        const firstValues = media(first.deckA, { duration: 200 });
        fire(first.deckA, 'loadedmetadata');
        expect(firstValues.currentTime).toBe(199.75);
        expect(currentTime.get()).toBe(199.75);
        expect(nearEnd.props.pendingResumeTimeRef.current).toBeNull();

        const unknownLength = makeProps();
        unknownLength.props.pendingResumeTimeRef.current = 42;
        const second = mount(unknownLength.props);
        const secondValues = media(second.deckA, { duration: Number.NaN });
        fire(second.deckA, 'loadedmetadata');
        expect(secondValues.currentTime).toBe(42);
        expect(currentTime.get()).toBe(42);
        expect(unknownLength.props.pendingResumeTimeRef.current).toBeNull();

        const held = makeProps({ isShowingTail: true });
        held.props.pendingResumeTimeRef.current = 30;
        const third = mount(held.props);
        currentTime.set(7);
        const thirdValues = media(third.deckA, { duration: 200 });
        fire(third.deckA, 'loadedmetadata');
        expect(lengths(held.props)).toEqual([200]);
        expect(thirdValues.currentTime).toBe(0);
        expect(currentTime.get()).toBe(7);
        expect(held.props.pendingResumeTimeRef.current).toBe(30);
    });

    it('treats a local file failing to decode in its last moments as the song ending', () => {
        const tail = makeProps({ currentSong: localSong() });
        const tailDecks = mount(tail.props);
        media(tailDecks.deckA, { currentTime: 198.5, duration: 200, error: MediaError.MEDIA_ERR_DECODE });

        fire(tailDecks.deckA, 'error');
        expect(playerStates(tail.props)).toEqual([PlayerState.IDLE]);
        expect(currentTime.get()).toBe(200);
        expect(nextTrackCalls(tail.props)).toEqual([[{ allowStopOnMissing: true, playedToEnd: true, shouldNavigateToPlayer: false }]]);
        expect(tail.props.skipAfterPlaybackFailure).not.toHaveBeenCalled();

        // Five seconds from the end is not the last moments: the ordinary failure path decides.
        const earlier = makeProps({ currentSong: localSong() });
        const earlierDecks = mount(earlier.props);
        media(earlierDecks.deckA, { currentTime: 195, duration: 200, error: MediaError.MEDIA_ERR_DECODE });
        fire(earlierDecks.deckA, 'error');
        expect(earlier.props.handleTranscodeFallback).toHaveBeenCalledWith(earlierDecks.deckA);
        expect(earlier.props.handleNextTrack).not.toHaveBeenCalled();
        expect(earlier.props.skipAfterPlaybackFailure).toHaveBeenCalledOnce();

        // On a background deck it is not the end of anything.
        const background = makeProps({ currentSong: localSong() });
        const backgroundDecks = mount(background.props);
        media(backgroundDecks.deckB, { currentTime: 198.5, duration: 200, error: MediaError.MEDIA_ERR_DECODE });
        fire(backgroundDecks.deckB, 'error');
        expect(background.props.handleNextTrack).not.toHaveBeenCalled();
        expect(background.automix.handleTailEnded).toHaveBeenCalledOnce();
    });

    it('replays a looping local file whose tail fails to decode instead of moving on', () => {
        const looped = makeProps({ effectiveLoopMode: 'one', currentSong: localSong() });
        const decks = mount(looped.props);
        const values = media(decks.deckA, { currentTime: 198.5, duration: 200, error: MediaError.MEDIA_ERR_DECODE });
        decks.deckA.load = vi.fn();
        decks.deckA.play = vi.fn(() => Promise.resolve());

        fire(decks.deckA, 'error');

        expect(values.currentTime).toBe(0);
        expect(decks.deckA.load).toHaveBeenCalledOnce();
        expect(decks.deckA.play).toHaveBeenCalledOnce();
        expect(looped.props.handleNextTrack).not.toHaveBeenCalled();
        expect(playerStates(looped.props)).toEqual([PlayerState.IDLE]);
    });

    it('says the replay of such a file is paused when the element refuses to play it', async () => {
        const looped = makeProps({ effectiveLoopMode: 'one', currentSong: localSong() });
        const decks = mount(looped.props);
        media(decks.deckA, { currentTime: 198.5, duration: 200, error: MediaError.MEDIA_ERR_DECODE });
        decks.deckA.load = vi.fn();
        decks.deckA.play = vi.fn(() => Promise.reject(new Error('refused')));

        fire(decks.deckA, 'error');
        await act(async () => {});

        expect(playerStates(looped.props)).toEqual([PlayerState.IDLE, PlayerState.PAUSED]);
    });

    it('reports an online source that failed once, with everything the recovery needs', () => {
        const playing = makeProps({ currentSong: onlineSong(), playerState: PlayerState.PLAYING });
        const playingDecks = mount(playing.props);
        media(playingDecks.deckA, { currentTime: 12, error: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED });

        fire(playingDecks.deckA, 'error');
        expect(vi.mocked(handleOnlineMediaFailure)).toHaveBeenCalledOnce();
        expect(vi.mocked(handleOnlineMediaFailure).mock.calls[0][0]).toMatchObject({
            audioElement: playingDecks.deckA,
            failedSrc: 'blob:deck-A',
            song: playing.props.currentSong,
            autoplay: true,
            recoverOnlinePlaybackSource: playing.props.recoverOnlinePlaybackSource,
            skipAfterPlaybackFailure: playing.props.skipAfterPlaybackFailure,
        });
        expect(playing.props.skipAfterPlaybackFailure).not.toHaveBeenCalled();

        // Not playing and not asked to: the recovery must not start the song.
        const paused = makeProps({ currentSong: onlineSong(), playerState: PlayerState.PAUSED });
        paused.props.shouldAutoPlay.current = false;
        const pausedDecks = mount(paused.props);
        media(pausedDecks.deckA, { error: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED, paused: true, ended: true });
        fire(pausedDecks.deckA, 'error');
        expect(vi.mocked(handleOnlineMediaFailure).mock.calls[1][0].autoplay).toBe(false);

        // A local file has nothing to refresh: the fallback said no, so the queue moves on.
        const local = makeProps({ currentSong: localSong() });
        const localDecks = mount(local.props);
        media(localDecks.deckA, { currentTime: 30, error: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED });
        fire(localDecks.deckA, 'error');
        expect(local.props.handleTranscodeFallback).toHaveBeenCalledWith(localDecks.deckA);
        expect(local.props.skipAfterPlaybackFailure).toHaveBeenCalledOnce();
        expect(vi.mocked(handleOnlineMediaFailure)).toHaveBeenCalledTimes(2);

        // With no source at all the deck is between songs: nothing to report, nothing to skip.
        const between = makeProps({ currentSong: onlineSong(), audioSrc: null });
        const betweenDecks = mount(between.props);
        media(betweenDecks.deckA, { error: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED });
        fire(betweenDecks.deckA, 'error');
        expect(between.props.skipAfterPlaybackFailure).not.toHaveBeenCalled();
        expect(vi.mocked(handleOnlineMediaFailure)).toHaveBeenCalledTimes(2);
    });

    it('reports an active deck loading a source other than the current one, and nothing else', () => {
        const drifted = makeProps({ audioSrc: 'blob:other' });
        const driftedDecks = mount(drifted.props);
        fire(driftedDecks.deckB, 'loadstart');
        expect(console.error).not.toHaveBeenCalled();

        fire(driftedDecks.deckA, 'loadstart');
        expect(console.error).toHaveBeenCalledOnce();
        expect(vi.mocked(console.error).mock.calls[0][0]).toBe('[Audio] the active deck is loading something other than the current source');

        // Between songs there is no source to contradict.
        const between = makeProps({ audioSrc: null });
        const betweenDecks = mount(between.props);
        fire(betweenDecks.deckA, 'loadstart');
        expect(console.error).toHaveBeenCalledOnce();

        // During a blend the active deck is meant to be rendering the warmed source.
        const blending = makeProps({ audioSrc: 'blob:other' });
        blending.automix.isTransitionAudible.mockReturnValue(true);
        const blendingDecks = mount(blending.props);
        fire(blendingDecks.deckA, 'loadstart');
        expect(console.error).toHaveBeenCalledOnce();
    });
});
