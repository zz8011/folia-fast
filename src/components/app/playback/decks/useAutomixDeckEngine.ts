import { useCallback, useEffect, type RefObject } from 'react';
import type { LocalSong, SongResult } from '../../../../types';
import { useAutomixDecks } from '../../../../services/automix/useAutomixDecks';
import { useStemMixer } from '../../../../services/stemMixer/useStemMixer';
import { getLocalSongArrayBuffer } from '../../../../services/localMusicService';
import { registerLocalTrackFileReader } from '../../../../services/analysis/trackAudio';
import { isLocalPlaybackSong } from '../../../../utils/appPlaybackGuards';
import type { usePlaybackRuntimeRefs } from '../usePlaybackRuntimeRefs';
import type { useLibraryPlaybackController } from '../start/useLibraryPlaybackController';
import type { usePlaybackQueueController } from '../start/usePlaybackQueueController';
import { useExternalAutomixGate } from '../externalPlaybackGate';
import { useHifiAutomixGate } from '../../../hifi/useHifiAutomixGate';

// src/components/app/playback/decks/useAutomixDeckEngine.ts — automix 的两副 deck：本地分轨字节读取器、HiFi / 外部播放器的闸门、deck 组与分轨调音台。

type RuntimeRefs = ReturnType<typeof usePlaybackRuntimeRefs>;
type DeckOptions = Parameters<typeof useAutomixDecks>[0];

export interface AutomixDeckEngineDeps {
    audioRef: RuntimeRefs['audioRef'];
    audioContextRef: RuntimeRefs['audioContextRef'];
    currentSongKeyRef: RuntimeRefs['currentSongRef'];
    coverUrl: DeckOptions['coverUrl'];
    loopMode: DeckOptions['loopMode'];
    isEnabled: boolean;
    transition: DeckOptions['transition'];
    currentSong: SongResult | null;
    handleNextTrack: ReturnType<typeof usePlaybackQueueController>['handleNextTrack'];
    /** Bridges the decks to the media-cache writer, which is built after this hook. */
    cachePlayedOutRef: RefObject<(song: SongResult, src: string | null) => void>;
    localSongs: ReturnType<typeof useLibraryPlaybackController>['localSongs'];
}

export const useAutomixDeckEngine = (deps: AutomixDeckEngineDeps): ReturnType<typeof useAutomixDecks> => {
    const {
        audioRef, audioContextRef, currentSongKeyRef, coverUrl, loopMode, isEnabled, transition,
        currentSong, handleNextTrack, cachePlayedOutRef, localSongs,
    } = deps;

    // Reads a local track's bytes off its own file handle, so automix can separate a next-up local
    // song whose head has no prefetch URL and never enters the online media cache. Resolved here
    // because App owns the local library; the real LocalSong (with its handle) is looked up by id.
    const getLocalStemBytes = useCallback(async (song: SongResult): Promise<ArrayBuffer | null> => {
        if (!isLocalPlaybackSong(song)) return null;
        const local = localSongs.find(candidate => candidate.id === song.localRef.songId);
        return getLocalSongArrayBuffer((local ?? song) as unknown as LocalSong);
    }, [localSongs]);
    // The same reader for every analyser (analysis/trackAudio.ts): 智能动感模式 and automix's
    // profile read a local track that has no URL in hand through it too.
    useEffect(() => {
        registerLocalTrackFileReader(getLocalStemBytes);
        return () => registerLocalTrackFileReader(null);
    }, [getLocalStemBytes]);

    // mpv is not one of the two decks a blend needs: off while this song or the next one plays on HiFi.
    const hifiBlocksAutomix = useHifiAutomixGate();
    // Nor does a provider's own player have a deck to blend into.
    const externalBlocksAutomix = useExternalAutomixGate();
    const automix = useAutomixDecks({
        audioRef,
        audioContextRef,
        currentSongKeyRef,
        coverUrl,
        loopMode,
        isEnabled: isEnabled && !hifiBlocksAutomix && !externalBlocksAutomix,
        transition,
        onAdvanceTrack: () => {
            // Same advance the end of a track would trigger, only early enough for the outgoing
            // deck to still be sounding when the next one starts. `fromSong` because this IS the
            // advance: it steps from the track the app is on, never from the held picture, and
            // saying so keeps it independent of whether React has committed the hold yet.
            void handleNextTrack({
                allowStopOnMissing: true,
                shouldNavigateToPlayer: false,
                fromSong: currentSong ?? undefined,
                isAutomixAdvance: true,
            });
        },
        onDeckPlayedOut: (song, src) => cachePlayedOutRef.current(song, src),
        getLocalStemBytes,
    });
    // 分轨调音台：automix 关着、不在 HiFi / 外部播放器上时，在 deck 上按四轨强度改写元素的声音（services/stemMixer）。
    useStemMixer({
        audioRef,
        audioContextRef,
        getActiveChain: automix.getActiveChain,
        hifiBlocked: hifiBlocksAutomix,
        externalBlocked: externalBlocksAutomix,
    });
    return automix;
};
