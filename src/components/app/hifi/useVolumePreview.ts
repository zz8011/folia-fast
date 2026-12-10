import { useCallback, type RefObject } from 'react';
import { isHifiRoute } from '../../../services/hifi/hifiPlayback';
import { hifiEngine } from '../../../services/hifi/hifiEngine';
import { selectHifiEngineConfig, useHifiSettingsStore } from '../../../stores/useHifiSettingsStore';
import { previewExternalPlaybackVolume } from '../../../services/onlineMusic/externalPlayback';

// src/components/app/hifi/useVolumePreview.ts — 拖动音量时的预览：WebAudio 增益跟着走，HiFi 软件音量交给 mpv，外部播放也收到预览值。

export interface VolumePreviewDeps {
    pendingVolumePreviewRef: RefObject<number | null>;
    volumePreviewFrameRef: RefObject<number | null>;
    isMuted: boolean;
    syncOutputGain: (targetVolume: number, smoothing?: number) => void;
}

export const useVolumePreview = ({
    pendingVolumePreviewRef,
    volumePreviewFrameRef,
    isMuted,
    syncOutputGain,
}: VolumePreviewDeps) => useCallback((val: number) => {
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
}, [isMuted, syncOutputGain, pendingVolumePreviewRef, volumePreviewFrameRef]);
