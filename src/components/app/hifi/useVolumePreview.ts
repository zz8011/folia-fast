import { useCallback } from 'react';
import { clampMediaVolume } from '../../../utils/appPlaybackHelpers';
import { previewExternalPlaybackVolume } from '../../../services/onlineMusic/externalPlayback';
import { isHifiRoute } from '../../../services/hifi/hifiPlayback';
import { hifiEngine } from '../../../services/hifi/hifiEngine';
import { selectHifiEngineConfig, useHifiSettingsStore } from '../../../stores/useHifiSettingsStore';
import type { usePlaybackRuntimeRefs } from '../playback/usePlaybackRuntimeRefs';

// The shared output-gain setter and the slider volume preview: one drag reaches Web gain, mpv (HiFi software volume) and the external provider.
type PlaybackRuntimeRefs = ReturnType<typeof usePlaybackRuntimeRefs>;

export type VolumePreviewInput = {
    audioRef: PlaybackRuntimeRefs['audioRef'];
    audioContextRef: PlaybackRuntimeRefs['audioContextRef'];
    gainNodeRef: PlaybackRuntimeRefs['gainNodeRef'];
    volumePreviewFrameRef: PlaybackRuntimeRefs['volumePreviewFrameRef'];
    pendingVolumePreviewRef: PlaybackRuntimeRefs['pendingVolumePreviewRef'];
    isMuted: boolean;
};

export const useVolumePreview = ({
    audioRef, audioContextRef, gainNodeRef, volumePreviewFrameRef, pendingVolumePreviewRef, isMuted,
}: VolumePreviewInput) => {
    const syncOutputGain = useCallback((targetVolume: number, smoothing = 0.015) => {
        const clampedVolume = clampMediaVolume(targetVolume);

        if (gainNodeRef.current && audioContextRef.current) {
            // Volume only. ReplayGain lives on each deck now, because during a blend the two
            // tracks need their own compensation and this node is shared by both.
            if (smoothing <= 0) {
                gainNodeRef.current.gain.setValueAtTime(
                    clampedVolume,
                    audioContextRef.current.currentTime
                );
            } else {
                gainNodeRef.current.gain.setTargetAtTime(
                    clampedVolume,
                    audioContextRef.current.currentTime,
                    smoothing
                );
            }

            if (audioRef.current) {
                audioRef.current.volume = 1;
                audioRef.current.muted = false;
            }
            return;
        }

        if (audioRef.current) {
            audioRef.current.volume = clampedVolume;
            audioRef.current.muted = isMuted;
        }
    }, [isMuted]);

    const handlePreviewVolume = useCallback((val: number) => {
        pendingVolumePreviewRef.current = val;

        if (volumePreviewFrameRef.current !== null) {
            return;
        }

        volumePreviewFrameRef.current = requestAnimationFrame(() => {
            volumePreviewFrameRef.current = null;
            const nextVolume = pendingVolumePreviewRef.current;
            if (nextVolume !== null) {
                syncOutputGain(nextVolume, 0.015);
                // On HiFi with software volume the drag is heard from mpv; the engine skips a config it already has.
                const hifiSettings = useHifiSettingsStore.getState();
                if (isHifiRoute() && hifiSettings.softwareVolume) {
                    void hifiEngine.configure(selectHifiEngineConfig(hifiSettings, nextVolume, isMuted));
                }
                previewExternalPlaybackVolume(nextVolume);
            }
        });
    }, [isMuted, syncOutputGain]);

    return { syncOutputGain, handlePreviewVolume };
};
