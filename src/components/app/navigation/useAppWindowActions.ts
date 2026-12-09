// src/components/app/navigation/useAppWindowActions.ts
// 抽离自 App.tsx 的窗口控制与播放页面板导航：全屏/遥控窗口/置顶的 electron 窗口命令、休眠计时器兜底，
// 以及播放页点专辑/艺人转到的目录集合。setStatusMessage 是稳定模块函数，t 直接在本 hook 里取。
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { Album, Artist, SongResult, UnifiedSong } from '../../../types';
import { setStatusMessage } from '../../../stores/useStatusMessageStore';
import { resolveSongCatalogRef } from '../../../services/onlineMusic/catalogRefs';
import type {
    CollectionNavigationOrigin,
    GridViewCollectionDescriptor,
} from '../../../library/core/collection/collection.contract';

/** 置顶开关在 electron 桥上的两个方法；按可缺失读取，桥只实现一半时不调用。 */
type AlwaysOnTopBridge = {
    getMainWindowAlwaysOnTop: () => Promise<boolean>;
    setMainWindowAlwaysOnTop: (enabled: boolean) => Promise<boolean>;
};

export interface UseAppWindowActionsDeps {
    pausePlayback: () => void;
    navigateToCollection: (collection: GridViewCollectionDescriptor, origin: CollectionNavigationOrigin) => void;
}

export interface UseAppWindowActionsResult {
    toggleBrowserFullscreen: () => Promise<boolean>;
    toggleRemoteControlWindow: () => Promise<boolean>;
    toggleMainWindowAlwaysOnTop: () => Promise<boolean>;
    handleSleepTimerExpireFallback: () => void;
    handlePlayerPanelAlbumSelect: (song: SongResult, album: Album) => Promise<void>;
    handlePlayerPanelArtistSelect: (song: SongResult, artist: Artist) => Promise<void>;
}

export const useAppWindowActions = ({
    pausePlayback,
    navigateToCollection,
}: UseAppWindowActionsDeps): UseAppWindowActionsResult => {
    const { t } = useTranslation();

    const toggleBrowserFullscreen = useCallback(async (): Promise<boolean> => {
        if (typeof window !== 'undefined' && window.electron?.toggleFullscreenWindow) {
            return window.electron.toggleFullscreenWindow();
        }

        if (typeof document === 'undefined') {
            return false;
        }

        try {
            if (document.fullscreenElement) {
                await document.exitFullscreen();
                return true;
            }

            await document.documentElement.requestFullscreen();
            return true;
        } catch (error) {
            console.warn('[CommandPalette] Failed to toggle browser fullscreen:', error);
            return false;
        }
    }, []);

    const toggleRemoteControlWindow = useCallback(async (): Promise<boolean> => {
        if (!window.electron?.toggleRemoteControl) {
            return false;
        }

        return window.electron.toggleRemoteControl();
    }, []);

    const toggleMainWindowAlwaysOnTop = useCallback(async (): Promise<boolean> => {
        const bridge: Partial<AlwaysOnTopBridge> | undefined = window.electron;
        if (!bridge?.getMainWindowAlwaysOnTop || !bridge.setMainWindowAlwaysOnTop) {
            return false;
        }

        const enabled = await bridge.getMainWindowAlwaysOnTop();
        await bridge.setMainWindowAlwaysOnTop(!enabled);
        return true;
    }, []);

    const handleSleepTimerExpireFallback = useCallback(() => {
        pausePlayback();
        setStatusMessage({ type: 'info', text: t('notifications.sleepTimerPlaybackPaused') });
    }, [pausePlayback, t]);

    const handlePlayerPanelAlbumSelect = useCallback(async (song: SongResult, album: Album): Promise<void> => {
        try {
            const ref = await resolveSongCatalogRef(song as UnifiedSong, 'album', album);
            if (ref) {
                navigateToCollection({
                    source: 'online',
                    providerId: ref.providerId,
                    id: ref.id,
                    type: 'album',
                    name: album.name || t('home.albums'),
                    coverUrl: album.coverUrl,
                }, 'player');
                return;
            }
        } catch (error) {
            console.warn('[CatalogNavigation] Failed to resolve player album:', error);
        }
        setStatusMessage({ type: 'error', text: t('search.catalogUnavailable') });
    }, [navigateToCollection, t]);

    const handlePlayerPanelArtistSelect = useCallback(async (song: SongResult, artist: Artist): Promise<void> => {
        try {
            const ref = await resolveSongCatalogRef(song as UnifiedSong, 'artist', artist);
            if (ref) {
                navigateToCollection({
                    source: 'online',
                    providerId: ref.providerId,
                    id: ref.id,
                    type: 'artist',
                    name: artist.name || t('navidrome.artists'),
                }, 'player');
                return;
            }
        } catch (error) {
            console.warn('[CatalogNavigation] Failed to resolve player artist:', error);
        }
        setStatusMessage({ type: 'error', text: t('search.catalogUnavailable') });
    }, [navigateToCollection, t]);

    return {
        toggleBrowserFullscreen,
        toggleRemoteControlWindow,
        toggleMainWindowAlwaysOnTop,
        handleSleepTimerExpireFallback,
        handlePlayerPanelAlbumSelect,
        handlePlayerPanelArtistSelect,
    };
};
