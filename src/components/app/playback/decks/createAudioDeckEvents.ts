import type { RefObject } from 'react';
import { PlayerState, type SongResult, type StageLoopMode } from '../../../../types';
import type { AutomixDeckId, useAutomixDecks } from '../../../../services/automix/useAutomixDecks';
import { hasLoopedToStart } from '../../../../services/playedTrackCache';
import { playbackFade } from '../../../../services/playbackFade';
import { currentTime } from '../../../../stores/motionSignals';
import { endLoadingToPlay } from '../../../../stores/usePlaybackStore';
import { isLocalPlaybackSong, isNavidromePlaybackSong, isStagePlaybackSong } from '../../../../utils/appPlaybackGuards';
import type { useTranscodeFallback } from '../../../../hooks/useTranscodeFallback';
import type { usePlaybackRuntimeRefs } from '../usePlaybackRuntimeRefs';
import type { usePlaybackAudioBridge } from '../bridges/usePlaybackAudioBridge';
import type { usePlaybackQueueController } from '../start/usePlaybackQueueController';
import type { createOnlineRecoveryController } from '../restore/createOnlineRecoveryController';
import { handleOnlineMediaFailure } from '../handleOnlineMediaFailure';
import { notePreviewPlaying } from '../source/previewNotice';

// src/components/app/playback/decks/createAudioDeckEvents.ts — 两个 automix deck 的元素事件处理：每次渲染按当次闭包建一份，调用方先过 HiFi 路线的守卫再转交这里。

type RuntimeRefs = ReturnType<typeof usePlaybackRuntimeRefs>;
type AudioBridge = ReturnType<typeof usePlaybackAudioBridge>;
type QueueController = ReturnType<typeof usePlaybackQueueController>;

const LOCAL_TAIL_DECODE_ERROR_TOLERANCE_SEC = 3;

/** Returned wider than lib.dom types it, so the caller's `!== undefined` check stays a real guard. */
const playAudioElement = (audioElement: HTMLAudioElement): Promise<void> | undefined => audioElement.play();

export interface AudioDeckEventsDeps {
    automix: ReturnType<typeof useAutomixDecks>;
    audioSrc: string | null;
    currentSong: SongResult | null;
    duration: number;
    playerState: PlayerState;
    effectiveLoopMode: StageLoopMode;
    isShowingTail: boolean;
    t: (key: string) => string;
    loopPositionRef: RefObject<{ src: string; time: number } | null>;
    setPlayerState: (next: PlayerState) => void;
    setDuration: (next: number) => void;
    setupAudioAnalyzer: AudioBridge['setupAudioAnalyzer'];
    cacheSongAssets: AudioBridge['cacheSongAssets'];
    shouldAutoPlay: RuntimeRefs['shouldAutoPlay'];
    pendingResumeTimeRef: RuntimeRefs['pendingResumeTimeRef'];
    playbackAutoSkipCountRef: RuntimeRefs['playbackAutoSkipCountRef'];
    lastAudioRecoverySourceRef: RuntimeRefs['lastAudioRecoverySourceRef'];
    handleNextTrack: QueueController['handleNextTrack'];
    skipAfterPlaybackFailure: QueueController['skipAfterPlaybackFailure'];
    recoverOnlinePlaybackSource: ReturnType<typeof createOnlineRecoveryController>['recoverOnlinePlaybackSource'];
    handleTranscodeFallback: ReturnType<typeof useTranscodeFallback>;
}

export interface AudioDeckEvents {
    noteLoadStart: (deck: AutomixDeckId, audioElement: HTMLAudioElement) => void;
    notePlay: (audioElement: HTMLAudioElement) => void;
    notePlaying: (audioElement: HTMLAudioElement) => void;
    notePause: (audioElement: HTMLAudioElement) => void;
    noteTimeUpdate: (audioElement: HTMLAudioElement) => void;
    noteSeeked: (audioElement: HTMLAudioElement) => void;
    noteEnded: (audioElement: HTMLAudioElement) => void;
    noteLoadedMetadata: (audioElement: HTMLAudioElement) => void;
    noteError: (audioElement: HTMLAudioElement) => void;
}

export const createAudioDeckEvents = (deps: AudioDeckEventsDeps): AudioDeckEvents => {
    const {
        automix, audioSrc, currentSong, duration, playerState, effectiveLoopMode, isShowingTail, t,
        loopPositionRef, setPlayerState, setDuration, setupAudioAnalyzer, cacheSongAssets,
        shouldAutoPlay, pendingResumeTimeRef, playbackAutoSkipCountRef, lastAudioRecoverySourceRef,
        handleNextTrack, skipAfterPlaybackFailure, recoverOnlinePlaybackSource, handleTranscodeFallback,
    } = deps;

    const noteLoadStart = (deck: AutomixDeckId, audioElement: HTMLAudioElement): void => {
        // Silent unless the invariant breaks. A deck is only ever handed the source the
        // app is currently on, so the active deck loading anything else means the ref and
        // audioSrc have drifted apart - the state that once had a deck "start playing"
        // before it had a source, and then sit fully buffered in silence because the
        // autoplay intent had already been spent on it.
        // Never during a transition. There the active deck is *meant* to be rendering the
        // warmed source while audioSrc still names the track the other deck is finishing -
        // see resolveDeckSrc, where that fallthrough is what keeps the handover seamless.
        // Ordinarily the warm load happens seconds before the deck roles move and this is
        // never reached; entering the last few seconds abruptly, by seeking, collapses the
        // two into one pass and made this cry wolf.
        // Nor with no current source to contradict: between songs audioSrc is briefly null
        // while a deck is already loading the next one, and "differs from nothing" is not
        // a drift. The state this watches for is the opposite one - a source we are on
        // that some deck never picked up.
        if (automix.isTransitionAudible() || !audioSrc) return;
        if (automix.isActiveDeck(audioElement) && audioElement.getAttribute('src') !== audioSrc) {
            console.error('[Audio] the active deck is loading something other than the current source', {
                deck,
                loading: audioElement.getAttribute('src')?.slice(-40) ?? null,
                audioSrc: audioSrc.slice(-40),
            });
        }
    };

    const notePlay = (audioElement: HTMLAudioElement): void => {
        if (!automix.isActiveDeck(audioElement)) return;
        shouldAutoPlay.current = false;
        // The same split onTimeUpdate, onSeeked and onLoadedMetadata all make, and the two
        // handlers that were missing it: while the picture is held this deck is the track
        // ARRIVING, so its position belongs to a song whose title nobody can see yet.
        if (!isShowingTail) currentTime.set(audioElement.currentTime);
        setPlayerState(PlayerState.PLAYING);
    };

    const notePlaying = (audioElement: HTMLAudioElement): void => {
        if (!automix.isActiveDeck(audioElement)) return;
        shouldAutoPlay.current = false;
        if (!isShowingTail) currentTime.set(audioElement.currentTime);
        setupAudioAnalyzer();
        playbackAutoSkipCountRef.current = 0;
        // The source plays, so a later TTL refresh of the same media is legitimate again.
        lastAudioRecoverySourceRef.current = null;
        setPlayerState(PlayerState.PLAYING);
        // A preview clip is told of as it is heard, once per start of the song.
        notePreviewPlaying(audioElement.currentSrc, t);
        // Last chance to refuse the blend, now that we know when this deck really started.
        automix.handleActiveDeckPlaying();
    };

    const notePause = (audioElement: HTMLAudioElement): void => {
        if (!automix.isActiveDeck(audioElement)) return;
        // A deck whose source failed fires `pause` immediately AFTER `error` - Chromium
        // clears the play state as part of failing the load - and that is not the listener
        // pausing. Read as one, it dropped the transport to PAUSED and spent the autoplay
        // intent, and the transcode fallback then read that PAUSED back as "the listener
        // paused during recovery" and cancelled the resume: the track was transcoded, the
        // source re-pointed, and the deck left silent until play was pressed by hand.
        // What happens to a failed source belongs to the error path below.
        if (audioElement.error) return;
        shouldAutoPlay.current = false;
        if (!audioElement.ended) {
            setPlayerState(PlayerState.PAUSED);
        }
    };

    const noteTimeUpdate = (audioElement: HTMLAudioElement): void => {
        const isActive = automix.isActiveDeck(audioElement);
        // The clock and the transport are driven by different decks during a transition.
        // The picture still belongs to the track that is finishing, so the progress bar has
        // to be driven by ITS deck - the active one is seconds into a song nobody can see
        // the title of yet, and left on it the bar jumps to zero the moment a blend arms.
        // Only two decks exist and both render this handler, so "not active" is the tail.
        if (isShowingTail ? !isActive : isActive) {
            if (!audioElement.paused && !audioElement.ended) currentTime.set(audioElement.currentTime);
        }
        // Everything below stays on the active deck whatever the picture is doing: player
        // state describes what the app is playing, and the transition check has to read
        // the position of the deck the NEXT blend will be planned from.
        if (!isActive) return;
        // Single loop: a wrap from the end back to the start is this track played in full,
        // cached as `onEnded` caches one (which a looping element never fires). Only on the
        // same source, so skipping to the next song near the end of this one is not a wrap.
        if (audioElement.loop) {
            const previous = loopPositionRef.current;
            const src = audioElement.currentSrc;
            loopPositionRef.current = { src, time: audioElement.currentTime };
            if (
                previous?.src === src
                && hasLoopedToStart(previous.time, audioElement.currentTime, audioElement.duration)
                && audioSrc && !audioSrc.startsWith('blob:') && currentSong && !isStagePlaybackSong(currentSong)
            ) {
                void cacheSongAssets();
            }
        } else if (loopPositionRef.current) {
            loopPositionRef.current = null;
        }
        // A track that is not moving is not approaching anything. `pause()` fires one last
        // timeupdate of its own, and a mid-blend pause cancels onto THIS deck before pausing
        // it - so that stray tick arrives with the deck already active and the track sitting
        // past its handover point, and arms the blend the listener just stopped, advancing
        // the queue behind it. Visible in the log as a cancel and a `playSong` in the same
        // second, or as a lone `plain cut` line when the track was too near its end to fade.
        if (audioElement.paused) return;
        // A pause that is still fading out has not reached the element yet, so this deck
        // reads as playing. Letting it through would flip the transport back to PLAYING for
        // the length of the fade and could arm a blend the listener just stopped.
        if (playbackFade.isFadingOut()) return;
        if (!audioElement.ended) setPlayerState(PlayerState.PLAYING);
        automix.checkTransitionPoint(audioElement.currentTime);
    };

    const noteSeeked = (audioElement: HTMLAudioElement): void => {
        // Same split as onTimeUpdate: whichever deck the bar is showing is the one a seek
        // on it has to be reflected from.
        const isActive = automix.isActiveDeck(audioElement);
        if (isShowingTail ? !isActive : isActive) currentTime.set(audioElement.currentTime);
    };

    const noteEnded = (audioElement: HTMLAudioElement): void => {
        // A track finishing in the background has already handed the queue over.
        if (!automix.isActiveDeck(audioElement)) {
            automix.handleTailEnded();
            return;
        }

        // Cache if playing fully
        if (audioSrc && !audioSrc.startsWith('blob:') && currentSong && !isStagePlaybackSong(currentSong)) {
            void cacheSongAssets();
        }

        // The track ran out while a pause was still fading: finish that pause instead of
        // advancing, or the next song starts under a player the listener just paused.
        if (playbackFade.isFadingOut()) {
            playbackFade.flush();
            return;
        }

        // If single loop is active, native loop handles it.
        // If not, we handle queue logic.
        if (effectiveLoopMode !== 'one') {
            void handleNextTrack({ allowStopOnMissing: true, playedToEnd: true, shouldNavigateToPlayer: false });
        }
    };

    const noteLoadedMetadata = (audioElement: HTMLAudioElement): void => {
        if (!automix.isActiveDeck(audioElement)) return;
        setDuration(audioElement.duration);
        // While the picture is held, this deck is the track ARRIVING: its length and its
        // position belong to a song the listener cannot see yet, and writing either here
        // would snap the bar to zero mid-blend. `duration` above is still set because the
        // transition planner needs it; only the visible clock is left alone.
        if (isShowingTail) return;

        const pendingResumeTime = pendingResumeTimeRef.current;
        if (pendingResumeTime !== null) {
            const safeDuration = Number.isFinite(audioElement.duration) && audioElement.duration > 0
                ? Math.max(audioElement.duration - 0.25, 0)
                : pendingResumeTime;
            const nextTime = Math.min(pendingResumeTime, safeDuration);
            audioElement.currentTime = nextTime;
            currentTime.set(nextTime);
            pendingResumeTimeRef.current = null;
            return;
        }

        currentTime.set(0); // Ensure currentTime is reset when new audio loads
    };

    const noteError = (audioElement: HTMLAudioElement): void => {
        const isActiveDeck = automix.isActiveDeck(audioElement);
        const reportedDuration = Number.isFinite(audioElement.duration) && audioElement.duration > 0
            ? audioElement.duration
            : duration;
        const isLocalTailDecodeError =
            isActiveDeck &&
            audioElement.error?.code === MediaError.MEDIA_ERR_DECODE &&
            isLocalPlaybackSong(currentSong) &&
            Number.isFinite(reportedDuration) &&
            reportedDuration > 0 &&
            audioElement.currentTime > 0 &&
            reportedDuration - audioElement.currentTime <= LOCAL_TAIL_DECODE_ERROR_TOLERANCE_SEC;

        if (isLocalTailDecodeError) {
            currentTime.set(Math.max(audioElement.currentTime, reportedDuration));
            setPlayerState(PlayerState.IDLE);

            if (effectiveLoopMode === 'one') {
                audioElement.currentTime = 0;
                audioElement.load();
                const replayPromise = playAudioElement(audioElement);
                if (replayPromise !== undefined) {
                    replayPromise.catch(() => {
                        setPlayerState(PlayerState.PAUSED);
                    });
                }
                return;
            }

            void handleNextTrack({ allowStopOnMissing: true, playedToEnd: true, shouldNavigateToPlayer: false });
            return;
        }

        // A song that was loading to play has failed: it stops showing as playing while the
        // fallback, the address refresh or the skip below decide what comes next.
        if (isActiveDeck) endLoadingToPlay();

        if (handleTranscodeFallback(audioElement)) return;

        if (!isActiveDeck) {
            automix.handleTailEnded();
            return;
        }

        if (!audioSrc) {
            return;
        }

        const failedSrc = audioElement.currentSrc || audioSrc;
        // Online sources (cached blobs included) refresh once and report a structured reason.
        if (currentSong && failedSrc && !isLocalPlaybackSong(currentSong) && !isNavidromePlaybackSong(currentSong) && !isStagePlaybackSong(currentSong)) {
            void handleOnlineMediaFailure({
                audioElement, failedSrc, song: currentSong, recoverOnlinePlaybackSource, skipAfterPlaybackFailure,
                autoplay: (!audioElement.paused && !audioElement.ended) || playerState === PlayerState.PLAYING || shouldAutoPlay.current,
            });
            return;
        }

        skipAfterPlaybackFailure();
    };

    return {
        noteLoadStart, notePlay, notePlaying, notePause, noteTimeUpdate, noteSeeked, noteEnded, noteLoadedMetadata, noteError,
    };
};
