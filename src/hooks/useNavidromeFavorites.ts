import { useCallback, useEffect, useRef } from 'react';
import type { Dispatch, SetStateAction } from 'react';

// Keeps the set of starred Navidrome songs in step with the server: at mount, when the server is switched on or off, and each time its settings dialog closes.
export const useNavidromeFavorites = ({
    navidromeEnabled,
    settingsModalOpen,
    setStarredNavidromeSongIds,
}: {
    navidromeEnabled: boolean;
    settingsModalOpen: boolean;
    setStarredNavidromeSongIds: Dispatch<SetStateAction<Set<string>>>;
}) => {
    const loadNavidromeFavorites = useCallback(async () => {
        if (!navidromeEnabled) {
            setStarredNavidromeSongIds(new Set());
            return;
        }

        const { getNavidromeConfig, navidromeApi } = await import('../services/navidromeService');
        const config = getNavidromeConfig();
        if (!config) return;

        try {
            const songs = await navidromeApi.getStarred2(config) ?? [];
            setStarredNavidromeSongIds(new Set(songs.map(song => song.id)));
        } catch (error) {
            console.warn('[App] Failed to load Navidrome favorites:', error);
        }
    }, [navidromeEnabled]);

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
