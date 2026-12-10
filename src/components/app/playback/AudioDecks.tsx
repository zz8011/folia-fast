import { createAudioDeckEvents, type AudioDeckEventsDeps } from './decks/createAudioDeckEvents';
import { isHifiRoute } from '../../../services/hifi/hifiPlayback';
import { consumeProgrammaticPause } from '../../../services/playbackFade';
import type { AutomixDeckId } from '../../../services/automix/useAutomixDecks';
import type { PlaybackRoute } from '../../../types/hifi';

// src/components/app/playback/AudioDecks.tsx — 两个 automix deck 的 <audio> 容器：先过 HiFi 路线的守卫，事件转交 createAudioDeckEvents；组件在模块顶层声明，<audio> 靠 key 跨渲染复用。

interface AudioDecksProps {
    events: AudioDeckEventsDeps;
    playbackRoute: PlaybackRoute;
}

export const AudioDecks = ({ events, playbackRoute }: AudioDecksProps) => {
    const deckEvents = createAudioDeckEvents(events);
    const { automix, effectiveLoopMode } = events;

    const renderAudioDeck = (deck: AutomixDeckId, register: (element: HTMLAudioElement | null) => void) => (
        <audio
            key={deck}
            ref={register}
            data-playback-deck={deck}
            src={playbackRoute === 'hifi' ? undefined : automix.deckSrc(deck)}
            preload="auto"
            crossOrigin="anonymous"
            loop={effectiveLoopMode === 'one' && automix.activeDeck === deck}
            onLoadStart={(e) => deckEvents.noteLoadStart(deck, e.currentTarget)}
            onPlay={(e) => {
                if (isHifiRoute()) return;
                deckEvents.notePlay(e.currentTarget);
            }}
            onPlaying={(e) => {
                if (isHifiRoute()) return;
                deckEvents.notePlaying(e.currentTarget);
            }}
            onPause={(e) => {
                // A pause that flushing a fade-out made, while a new song is already being set up:
                // the transport state and play intent belong to that song now.
                if (consumeProgrammaticPause(e.currentTarget)) return;
                // The Web engine yielding to mpv pauses the deck: the HiFi song's autoplay intent stays.
                if (isHifiRoute()) return;
                deckEvents.notePause(e.currentTarget);
            }}
            onTimeUpdate={(e) => {
                if (isHifiRoute()) return;
                deckEvents.noteTimeUpdate(e.currentTarget);
            }}
            onSeeked={(e) => {
                if (isHifiRoute()) return;
                deckEvents.noteSeeked(e.currentTarget);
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
                deckEvents.noteEnded(e.currentTarget);
            }}
            onLoadedMetadata={(e) => {
                if (isHifiRoute()) return;
                deckEvents.noteLoadedMetadata(e.currentTarget);
            }}
            onError={(e) => {
                if (isHifiRoute()) return;
                deckEvents.noteError(e.currentTarget);
            }}
        />
    );

    return (
        <>
            {renderAudioDeck('A', automix.registerDeckA)}
            {renderAudioDeck('B', automix.registerDeckB)}
        </>
    );
};
