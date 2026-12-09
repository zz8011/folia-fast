// src/components/app/playback/createBlendCancelController.ts
// 抽离自 App.tsx 的 automix 取消/seek/暂停/歌词跳转控制面：切到一个稳定的工厂 + 每次渲染刷新
// 最新依赖快照，返回的四个回调身份不变（原 seekMainAudio 用 useCallback 保持稳定，其余经 ref 读实时值）。
import { PlayerState, type LyricData, type PlaybackContext, type SongResult } from '../../../types';
import type { PlaybackNavigationOptions } from '../../../types/appPlayback';
import { currentTime } from '../../../stores/motionSignals';
import { playbackFade } from '../../../services/playbackFade';
import { seekExternalPlayback } from '../../../services/onlineMusic/externalPlayback';
import { seekHifiRoute } from '../../hifi/hifiRouteTransport';
import { readLiveLyricTime } from '../backgroundThrottling/backgroundLyricHoldStore';
import { seekExternalSongIfNotLoaded } from './start/externalSongStart';
import type { TransitionDisplay } from '../../../stores/usePlaybackStore';

type PlaySong = (
    song: SongResult,
    queue: SongResult[],
    isFm: boolean,
    options?: PlaybackNavigationOptions,
) => Promise<void>;

export interface BlendAutomixSurface {
    isTransitionAudible: () => boolean;
    transitionDisplay: TransitionDisplay | null;
    tailSrc: string | null;
    getDisplayElement: () => HTMLAudioElement | null;
    cancelBlendKeepingTail: () => boolean;
    suppressAutoplayRef: { current: boolean };
}

/** tail deck 正在渲染的地址。类型上 currentSrc 非空（没源时是空串），这里按可空读：桩或旧宿主给 null 时仍能回落到 audioSrc。 */
const deckSourceOf = (element: HTMLAudioElement): string | null | undefined => element.currentSrc;

export interface BlendCancelControllerDeps {
    automix: BlendAutomixSurface;
    currentSong: SongResult | null;
    audioSrc: string | null;
    audioRef: { current: HTMLAudioElement | null };
    adoptActiveDeckSource: (src: string) => void;
    setAudioSrc: (src: string) => void;
    setPlayerState: (state: PlayerState) => void;
    setDuration: (seconds: number) => void;
    setLyrics: (lyrics: LyricData | null) => void;
    setCachedCoverUrl: (url: string | null) => void;
    playSong: PlaySong;
    publishStagePlayerPlaybackUpdate: () => void;
    isNowPlayingControlDisabled: boolean;
    activePlaybackContext: PlaybackContext;
    stageActiveEntryKind: string | null;
    duration: number;
    playerState: PlayerState;
    stageLyricsClockRef: { current: { startTimeSec: number } };
    syncStageLyricsClock: (timeSec: number, endTimeSec: number, nextPlayerState: PlayerState, startTimeSec?: number) => void;
    /**
     * 取消混音时把正在离开的那首歌重新立为当前歌的两步，先后由本控制器定（D310）：先亮出这首歌，
     * 恢复时长 / 歌词 / 封面，最后才把 key 挪回去。那一对登记在 App.tsx 名下，所以实现由宿主注入。
     */
    showExitingSong: (song: SongResult) => void;
    putExitingSongBack: (song: SongResult) => void;
    /** 每次主进度 seek 的事后上报（诊断用）：fromSec 是跳之前的画面进度，toSec 是各路由拿到的原始 time。 */
    onSeek?: (fromSec: number, toSec: number) => void;
}

export interface BlendCancelController {
    readonly setDeps: (next: BlendCancelControllerDeps) => void;
    readonly cancelBlendToDisplayedTrack: (resume: boolean) => HTMLAudioElement | null;
    readonly seekDuringTransition: (time: number) => boolean;
    readonly pauseDuringTransition: () => boolean;
    readonly seekMainAudio: (time: number) => void;
    readonly handleMonetLyricLineSeek: (lyricTimeSec: number) => void;
}

export const createBlendCancelController = (initial: BlendCancelControllerDeps): BlendCancelController => {
    let current = initial;

    /**
     * Cancels a blend back onto the track the listener is hearing, or null when there is none.
     *
     * Mid-blend the app runs two of everything: the song on screen is the one FINISHING - the
     * outgoing deck's - while `audioRef`, `currentSong` and the transport already name the track
     * arriving underneath it. So any control the listener presses about "this song" lands on a deck
     * that is not the one they mean, and the two reports this answers are the same mistake twice: a
     * drag moved the hidden deck and the bar snapped back, a pause stopped the hidden deck and the
     * blend ran on into the next song regardless.
     *
     * The track they mean is already loaded and sounding on its own deck, so nothing needs
     * reloading: cancel onto that deck (`cancelBlendKeepingTail`) and hand it back the whole frozen
     * picture. An older fix re-played the song from scratch, which ran the entire song-change path -
     * a fresh blob URL, lyrics refetched, the read-head reset - for a track that never left; the
     * visualizers read that as a song change and answered with a switch animation, and the reload
     * cost a visible hitch. `adoptActiveDeckSource` is what stops the audio bridge reloading the
     * deck out from under us. (Touching that deck at all depends on its blob URL still being live -
     * see `retireBlobUrl`, which is why the source outlives the advance now.)
     *
     * Returns the deck now carrying that track, for the caller to move or to stop. `resume` says
     * which way the transport is going afterwards, and it is the only difference between the two
     * callers.
     */
    const cancelBlendToDisplayedTrack = (resume: boolean): HTMLAudioElement | null => {
        const { automix, currentSong, audioSrc } = current;
        if (!automix.isTransitionAudible()) return null;
        // The whole frozen picture, not just the song. A blend deliberately runs two sets of these:
        // the visible ones (this snapshot, the OUTGOING track) and the live state, which `playSong`
        // moved to the incoming track at the arm. Cancelling clears the snapshot, so every value in
        // it has to be handed back to the live state or the app keeps the incoming track's copy
        // under the outgoing track's name. `duration` is the one that breaks playback rather than
        // just looking wrong: the progress bar would rescale to the OTHER song's length, so the next
        // drag maps to a time past the real end of this one and the deck stops there - "I dragged
        // and it went silent". The old re-play fix got this back for free, because reloading the
        // song fired `onLoadedMetadata` again; keeping the deck means nothing refires it.
        const frozen = automix.transitionDisplay;
        const exitingSong = frozen?.song ?? currentSong;
        if (!exitingSong) return null;
        // The deck still playing the outgoing track - the one the frozen picture reads from.
        const tailElement = automix.getDisplayElement();
        if (!tailElement) return null;
        // The exact string that deck is rendering, so re-pointing `audioSrc` at it below changes no
        // src attribute and reloads nothing. Falls back to the element's own URL, then to `audioSrc`.
        const keepSrc = automix.tailSrc ?? deckSourceOf(tailElement) ?? audioSrc;
        // Tell the bridge the active deck already holds this source, THEN cancel onto it: the cancel
        // repoints the audio ref at that deck, and the setAudioSrc below must not trigger a reload.
        if (keepSrc) current.adoptActiveDeckSource(keepSrc);
        const wasArmed = automix.cancelBlendKeepingTail();
        if (keepSrc) current.setAudioSrc(keepSrc);
        // Put the display and the queue pointer back on the outgoing song (both key off currentSong).
        current.showExitingSong(exitingSong);
        if (resume) {
            // Force PLAYING: the advance dropped the transport to IDLE and only the incoming deck
            // starting would have cleared it - but that deck is the one being discarded.
            current.setPlayerState(PlayerState.PLAYING);
        } else if (wasArmed) {
            // Stopping, and the advance is already in flight: the incoming deck is loading with an
            // autoplay intent standing behind it, and cancelling cannot recall that. The intent now
            // points at the deck we just kept, so left alone the audio bridge presses play on the
            // very track this pause meant to stop. Same knob the ordinary mid-blend pause uses (the
            // playerState effect in useAutomixDecks), set here because by the time that effect runs
            // the session is already idle and it can no longer tell an armed blend was interrupted.
            automix.suppressAutoplayRef.current = true;
        }
        // The rest of the frozen picture - every field of it, which is the point: `TransitionDisplay`
        // is exactly the set of values a blend holds back, so handing all four to the live state is
        // what makes cancelling a no-op rather than a half-move. Without the length the deck reads
        // its own position against the other track's, which both mis-draws the bar and hands
        // `checkTransitionPoint` a wrong number to plan the NEXT blend from; the cover has to be put
        // back through `cachedCoverUrl` because the resolver prefers it over the song's own metadata.
        if (frozen) {
            current.setDuration(frozen.duration);
            current.setLyrics(frozen.lyrics);
            current.setCachedCoverUrl(frozen.coverUrl);
        }
        // The advance pointed this at the incoming track; playSong normally moves it, but this path
        // does not run playSong. Left stale, every callback gated on "is this still the current song"
        // (recovery, scrobble, the deck-playing handler) would answer for a track that isn't playing.
        // Put back, not started again: the outgoing song never stopped playing.
        current.putExitingSongBack(exitingSong);
        // One line per cancel, because everything this path does is invisible by design - it is the
        // absence of a song change. Without it a report of "I pressed something and it went wrong"
        // has nothing in the log to sit next to, which is exactly how the wrong-duration bug above
        // stayed hidden.
        console.log(
            `[Automix] blend cancelled by a ${resume ? 'seek' : 'pause'} while ${wasArmed ? 'armed' : 'fading'},`
            + ` staying on "${exitingSong.name}" (${(frozen?.duration ?? 0).toFixed(1)}s long)`,
        );
        return tailElement;
    };

    /**
     * A seek that lands during an automix blend, or false when there is no blend to cancel.
     *
     * App.tsx holds this in a ref - declared up by the transport controller, and reused by the Electron
     * bridge for the remote's own seek - so `seekMainAudio` itself can stay a stable callback (it is
     * threaded through the memoised overlay model) while this always reads the live song, queue-mode
     * and blend state.
     */
    const seekDuringTransition = (time: number): boolean => {
        // External route: the provider's player seeks; the bar's seek also resumes, as on mpv.
        if (seekExternalPlayback(time, { resume: true })) return true;
        // HiFi route: mpv seeks. Arrow keys and the remote seek mpv before this, so it is seekMainAudio's and resumes.
        if (seekHifiRoute(time, { resume: true })) return true;
        const tailElement = cancelBlendToDisplayedTrack(true);
        if (!tailElement) return false;
        const seekTarget = Math.max(0, time);
        tailElement.currentTime = seekTarget;
        currentTime.set(seekTarget);
        return true;
    };

    /**
     * A pause that lands during an automix blend, or false when there is no blend to cancel.
     *
     * Pressing pause is a statement about the track on screen, and mid-blend that track is on the
     * deck no control points at. Pausing the active deck instead stopped the ARRIVING track - silent
     * anyway for the whole lead - and left the outgoing one playing with its blend still scheduled,
     * so the listener pressed pause and then watched it hand over to the next song. Cancel onto the
     * track they meant and stop that deck; both end up silent, because the cancel's own settle
     * pauses the deck being discarded.
     */
    const pauseDuringTransition = (): boolean => {
        const tailElement = cancelBlendToDisplayedTrack(false);
        if (!tailElement) return false;
        tailElement.pause();
        return true;
    };

    /**
     * 主进度 seek，也是各条路由最后的落点。各路由拿到的始终是调用方给的原始 time（负值、非有限值都
     * 原样），与抽离前一致；诊断上报要的清洗在 onSeek 的实现方（useFoliaCoreRuntime.recordSeek）里做。
     */
    const seekMainAudio = (time: number): void => {
        const fromSec = currentTime.get();
        const report = (): void => current.onSeek?.(fromSec, time);
        // A seek is a statement that playback should go on, same as it is on a paused track. If a
        // pause is still fading out, take it back (the audio never stopped) so the pending pause
        // cannot land after the seek.
        const resumedFromFade = playbackFade.cancelPendingPause();
        if (resumedFromFade) {
            current.setPlayerState(PlayerState.PLAYING);
        }
        if (seekDuringTransition(time)) {
            report();
            return;
        }
        // The song on screen belongs to a provider's own player, but nothing is loaded there yet
        // (a session restore): a seek starts it at that position, as it resumes a deck on the web route.
        // 这里拿的是最新一次渲染的 playSong（抽离前由 latestPlaySongRef 每次渲染刷新）。
        if (seekExternalSongIfNotLoaded(time, current.playSong)) {
            report();
            return;
        }
        const element = current.audioRef.current;
        if (element) {
            element.currentTime = time;
            if (element.paused) {
                void element.play();
                current.setPlayerState(PlayerState.PLAYING);
            }
            current.publishStagePlayerPlaybackUpdate();
            report();
        }
    };

    /** 点一行歌词跳到那一刻：舞台纯歌词条目只挪歌词时钟，其余都走主进度 seek。 */
    const handleMonetLyricLineSeek = (lyricTimeSec: number): void => {
        if (current.isNowPlayingControlDisabled) return;
        // Not lyricCurrentTime itself: 后台节流 holds that still while the window is hidden and playback runs on.
        const fromSec = currentTime.get();
        const playbackTime = Math.max(0, lyricTimeSec + fromSec - readLiveLyricTime());
        if (current.activePlaybackContext === 'stage' && current.stageActiveEntryKind === 'lyrics' && !current.audioSrc) {
            current.syncStageLyricsClock(playbackTime, current.duration, current.playerState, current.stageLyricsClockRef.current.startTimeSec);
            currentTime.set(playbackTime);
            if (current.playerState !== PlayerState.PLAYING) {
                current.setPlayerState(PlayerState.PLAYING);
            }
            current.publishStagePlayerPlaybackUpdate();
            current.onSeek?.(fromSec, playbackTime);
        } else {
            seekMainAudio(playbackTime);
        }
    };

    return {
        setDeps: (next) => { current = next; },
        cancelBlendToDisplayedTrack,
        seekDuringTransition,
        pauseDuringTransition,
        seekMainAudio,
        handleMonetLyricLineSeek,
    };
};
