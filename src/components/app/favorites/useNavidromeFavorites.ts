import { useCallback, useEffect, useRef } from 'react';

// src/components/app/favorites/useNavidromeFavorites.ts — Navidrome 收藏（红心）的名单：启用时拉一次，设置弹窗关掉时（里面可能改过收藏）再拉一次。

export interface NavidromeFavoritesDeps {
    navidromeEnabled: boolean;
    settingsModalOpen: boolean;
    setStarredNavidromeSongIds: (next: Set<string>) => void;
}

export const useNavidromeFavorites = ({
    navidromeEnabled, settingsModalOpen, setStarredNavidromeSongIds,
}: NavidromeFavoritesDeps): void => {
    const loadNavidromeFavorites = useCallback(async () => {
        if (!navidromeEnabled) {
            setStarredNavidromeSongIds(new Set());
            return;
        }

        const { getNavidromeConfig, navidromeApi } = await import('../../../services/navidromeService');
        const config = getNavidromeConfig();
        if (!config) return;

        try {
            const songs = await navidromeApi.getStarred2(config) ?? [];
            setStarredNavidromeSongIds(new Set(songs.map(song => song.id)));
        } catch (error) {
            console.warn('[App] Failed to load Navidrome favorites:', error);
        }
    }, [navidromeEnabled, setStarredNavidromeSongIds]);

    useEffect(() => {
        void loadNavidromeFavorites();
    }, [loadNavidromeFavorites]);

    const prevSettingsOpenRef = useRef(false);
    useEffect(() => {
        const isOpen = settingsModalOpen;
        if (!isOpen && prevSettingsOpenRef.current && navidromeEnabled) {
            void loadNavidromeFavorites();
        }
        prevSettingsOpenRef.current = isOpen;
    }, [settingsModalOpen, navidromeEnabled, loadNavidromeFavorites]);
};
