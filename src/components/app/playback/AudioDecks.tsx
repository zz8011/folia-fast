import { currentTime } from '../../../stores/motionSignals';
import { PlayerState, type SongResult, type StageLoopMode } from '../../../types';
import type { PlaybackRoute } from '../../../types/hifi';
import type { useAutomixDecks, AutomixDeckId } from '../../../services/automix/useAutomixDecks';
import type { usePlaybackRuntimeRefs } from './usePlaybackRuntimeRefs';
import type { usePlaybackQueueController } from './start/usePlaybackQueueController';
import type { usePlaybackAudioBridge } from './bridges/usePlaybackAudioBridge';
import type { createOnlineRecoveryController } from './restore/createOnlineRecoveryController';
import type { useTranscodeFallback } from '../../../hooks/useTranscodeFallback';
import type { RefObject } from 'react';
import type { useTranslation } from 'react-i18next';
import { isHifiRoute } from '../../../services/hifi/hifiPlayback';
import { notePreviewPlaying } from './source/previewNotice';
import { consumeProgrammaticPause, playbackFade } from '../../../services/playbackFade';
import { hasLoopedToStart } from '../../../services/playedTrackCache';
import { isLocalPlaybackSong, isNavidromePlaybackSong, isStagePlaybackSong } from '../../../utils/appPlaybackGuards';
import { endLoadingToPlay } from '../../../stores/usePlaybackStore';
import { handleOnlineMediaFailure } from './handleOnlineMediaFailure';

// The two automix deck <audio> elements: identical and interchangeable, every handler guarded for the HiFi route and the non-active deck.
type AutomixDecks = ReturnType<typeof useAutomixDecks>;
type PlaybackRuntimeRefs = ReturnType<typeof usePlaybackRuntimeRefs>;
type QueueController = ReturnType<typeof usePlaybackQueueController>;
type AudioBridge = ReturnType<typeof usePlaybackAudioBridge>;
type RecoveryController = ReturnType<typeof createOnlineRecoveryController>;
type TranscodeFallback = ReturnType<typeof useTranscodeFallback>;

const LOCAL_TAIL_DECODE_ERROR_TOLERANCE_SEC = 3;

export type AudioDeckDeps = {
    playbackRoute: PlaybackRoute;
    automix: AutomixDecks;
    effectiveLoopMode: StageLoopMode;
    audioSrc: string | null;
    isShowingTail: boolean;
    duration: number;
    setPlayerState: (state: PlayerState) => void;
    shouldAutoPlay: PlaybackRuntimeRefs['shouldAutoPlay'];
    setupAudioAnalyzer: AudioBridge['setupAudioAnalyzer'];
    playbackAutoSkipCountRef: PlaybackRuntimeRefs['playbackAutoSkipCountRef'];
    lastAudioRecoverySourceRef: PlaybackRuntimeRefs['lastAudioRecoverySourceRef'];
    t: ReturnType<typeof useTranslation>['t'];
    loopPositionRef: RefObject<{ src: string; time: number } | null>;
    cacheSongAssets: AudioBridge['cacheSongAssets'];
    setDuration: (duration: number) => void;
    pendingResumeTimeRef: PlaybackRuntimeRefs['pendingResumeTimeRef'];
    handleNextTrack: QueueController['handleNextTrack'];
    currentSong: SongResult | null;
    handleTranscodeFallback: TranscodeFallback;
    recoverOnlinePlaybackSource: RecoveryController['recoverOnlinePlaybackSource'];
    skipAfterPlaybackFailure: QueueController['skipAfterPlaybackFailure'];
    playerState: PlayerState;
};

export type AudioDeckProps = AudioDeckDeps & {
    deck: AutomixDeckId;
    register: (element: HTMLAudioElement | null) => void;
};

// The two automix decks are identical and interchangeable. Every handler below ignores the
// deck that is not currently active, so a track fading out in the background can never drive
// the progress bar, the duration, the queue, or the player state.
// On the HiFi route mpv plays the song: no deck gets a source (resolveDeckSrc would hand the
// active one a warmed source), and every handler below does nothing, so a deck that still
// fires an event (its pause on the way out) never drives the HiFi song.
export const renderAudioDeck = ({
    deck, register,
    playbackRoute, automix, effectiveLoopMode, audioSrc, isShowingTail, duration,
    setPlayerState, shouldAutoPlay, setupAudioAnalyzer, playbackAutoSkipCountRef, lastAudioRecoverySourceRef,
    t, loopPositionRef, cacheSongAssets, setDuration, pendingResumeTimeRef, handleNextTrack, currentSong,
    handleTranscodeFallback, recoverOnlinePlaybackSource, skipAfterPlaybackFailure, playerState,
}: AudioDeckProps) => (
    <audio
        key={deck}
        ref={register}
        data-playback-deck={deck}
        src={playbackRoute === 'hifi' ? undefined : automix.deckSrc(deck)}
        preload="auto"
        crossOrigin="anonymous"
        loop={effectiveLoopMode === 'one' && automix.activeDeck === deck}
        onLoadStart={(e) => {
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
            if (automix.isActiveDeck(e.currentTarget) && e.currentTarget.getAttribute('src') !== audioSrc) {
                console.error('[Audio] the active deck is loading something other than the current source', {
                    deck,
                    loading: e.currentTarget.getAttribute('src')?.slice(-40) ?? null,
                    audioSrc: audioSrc?.slice(-40) ?? null,
                });
            }
        }}
        onPlay={(e) => {
            if (isHifiRoute()) return;
            if (!automix.isActiveDeck(e.currentTarget)) return;
            shouldAutoPlay.current = false;
            // The same split onTimeUpdate, onSeeked and onLoadedMetadata all make, and the two
            // handlers that were missing it: while the picture is held this deck is the track
            // ARRIVING, so its position belongs to a song whose title nobody can see yet.
            if (!isShowingTail) currentTime.set(e.currentTarget.currentTime);
            setPlayerState(PlayerState.PLAYING);
        }}
        onPlaying={(e) => {
            if (isHifiRoute()) return;
            if (!automix.isActiveDeck(e.currentTarget)) return;
            shouldAutoPlay.current = false;
            if (!isShowingTail) currentTime.set(e.currentTarget.currentTime);
            setupAudioAnalyzer();
            playbackAutoSkipCountRef.current = 0;
            // The source plays, so a later TTL refresh of the same media is legitimate again.
            lastAudioRecoverySourceRef.current = null;
            setPlayerState(PlayerState.PLAYING);
            // A preview clip is told of as it is heard, once per start of the song.
            notePreviewPlaying(e.currentTarget.currentSrc, t);
            // Last chance to refuse the blend, now that we know when this deck really started.
            automix.handleActiveDeckPlaying();
        }}
        onPause={(e) => {
            // A pause that flushing a fade-out made, while a new song is already being set up:
            // the transport state and play intent belong to that song now.
            if (consumeProgrammaticPause(e.currentTarget)) return;
            // The Web engine yielding to mpv pauses the deck: the HiFi song's autoplay intent stays.
            if (isHifiRoute()) return;
            if (!automix.isActiveDeck(e.currentTarget)) return;
            // A deck whose source failed fires `pause` immediately AFTER `error` - Chromium
            // clears the play state as part of failing the load - and that is not the listener
            // pausing. Read as one, it dropped the transport to PAUSED and spent the autoplay
            // intent, and the transcode fallback then read that PAUSED back as "the listener
            // paused during recovery" and cancelled the resume: the track was transcoded, the
            // source re-pointed, and the deck left silent until play was pressed by hand.
            // What happens to a failed source belongs to the error path below.
            if (e.currentTarget.error) return;
            shouldAutoPlay.current = false;
            if (!e.currentTarget.ended) {
                setPlayerState(PlayerState.PAUSED);
            }
        }}
        onTimeUpdate={(e) => {
            if (isHifiRoute()) return;
            const audioElement = e.currentTarget;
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
                    cacheSongAssets();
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
        }}
        onSeeked={(e) => {
            if (isHifiRoute()) return;
            // Same split as onTimeUpdate: whichever deck the bar is showing is the one a seek
            // on it has to be reflected from.
            const isActive = automix.isActiveDeck(e.currentTarget);
            if (isShowingTail ? !isActive : isActive) currentTime.set(e.currentTarget.currentTime);
        }}
        // Buffer progress debug helper. Uncomment to inspect how much of
        // the current source the browser has actually buffered.
        // onProgress={(e) => {
        //     const audioElement = e.currentTarget;
        //     const buffered = audioElement.buffered;
        //     const source = audioElement.currentSrc || audioSrc;
        //     if (!source || buffered.length === 0 || !Number.isFinite(audioElement.duration) || audioElement.duration <= 0) {
        //         return;
        //     }
        //
        //     const bufferedEnd = buffered.end(buffered.length - 1);
        //     const bufferedPercent = Math.max(
        //         0,
        //         Math.min(100, Math.round((bufferedEnd / audioElement.duration) * 100))
        //     );
        //     if (lastBufferedPercentLogRef.current !== bufferedPercent) {
        //         lastBufferedPercentLogRef.current = bufferedPercent;
        //         console.log('[Audio] buffered percent', {
        //             src: source,
        //             currentTime: audioElement.currentTime,
        //             bufferedEnd,
        //             duration: audioElement.duration,
        //             bufferedPercent,
        //         });
        //     }
        // }}
        onEnded={(e) => {
            // mpv's own end advances the queue on the HiFi route (useHifiPlaybackBridge).
            if (isHifiRoute()) return;
            // A track finishing in the background has already handed the queue over.
            if (!automix.isActiveDeck(e.currentTarget)) {
                automix.handleTailEnded();
                return;
            }

            // Cache if playing fully
            if (audioSrc && !audioSrc.startsWith('blob:') && currentSong && !isStagePlaybackSong(currentSong)) {
                cacheSongAssets();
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
        }}
        onLoadedMetadata={(e) => {
            if (isHifiRoute()) return;
            const audioElement = e.currentTarget;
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
        }}
        onError={(e) => {
            if (isHifiRoute()) return;
            const audioElement = e.currentTarget;
            const isActiveDeck = automix.isActiveDeck(audioElement);
            const reportedDuration = Number.isFinite(audioElement.duration) && audioElement.duration > 0
                ? audioElement.duration
                : duration;
            const isLocalTailDecodeError = Boolean(
                isActiveDeck &&
                    audioElement.error?.code === MediaError.MEDIA_ERR_DECODE &&
                    isLocalPlaybackSong(currentSong) &&
                    Number.isFinite(reportedDuration) &&
                    reportedDuration > 0 &&
                    audioElement.currentTime > 0 &&
                    reportedDuration - audioElement.currentTime <= LOCAL_TAIL_DECODE_ERROR_TOLERANCE_SEC
            );

            if (isLocalTailDecodeError) {
                currentTime.set(Math.max(audioElement.currentTime, reportedDuration));
                setPlayerState(PlayerState.IDLE);

                if (effectiveLoopMode === 'one') {
                    audioElement.currentTime = 0;
                    audioElement.load();
                    const replayPromise = audioElement.play();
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
        }}
    />
);

export type AudioDecksProps = AudioDeckDeps;

export const AudioDecks = (props: AudioDecksProps) => (
    <>
        {renderAudioDeck({ ...props, deck: 'A', register: props.automix.registerDeckA })}
        {renderAudioDeck({ ...props, deck: 'B', register: props.automix.registerDeckB })}
    </>
);
