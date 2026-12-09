import { useCallback } from 'react';
import type { useTranslation } from 'react-i18next';
import type { UnifiedSong } from '../../../types';
import type { MediaId } from '../../../types/onlineMusic';
import type { useAppNavigation } from '../../../hooks/useAppNavigation';
import type { StatusSetter } from '../../../stores/useStatusMessageStore';
import type { SearchCollectionResult } from '../../../stores/useSearchNavigationStore';
import { isLibrarySearchCollection } from '../../../stores/useSearchNavigationStore';
import { createSearchAlbumCollection, createSearchArtistCollection, createSearchResultCollection } from './searchCollectionAdapters';

// Opening an artist, an album or a collection from a search result: resolve it into a collection the grid can open and navigate there, or say the catalog could not be reached.
export const useSearchResultNavigation = ({
    navigateToCollection,
    setStatusMsg,
    t,
}: {
    navigateToCollection: ReturnType<typeof useAppNavigation>['navigateToCollection'];
    setStatusMsg: StatusSetter;
    t: ReturnType<typeof useTranslation>['t'];
}) => {
    const handleSearchResultArtistOpen = useCallback(async (
        track: UnifiedSong,
        artistName: string,
        artistId?: MediaId,
        entityId?: string,
    ) => {
        try {
            const collection = await createSearchArtistCollection(track, artistName, artistId, entityId);
            if (collection) {
                navigateToCollection(collection, 'search');
                return;
            }
        } catch (error) {
            console.warn('[CatalogNavigation] Failed to resolve artist:', error);
        }
        setStatusMsg({ type: 'error', text: t('search.catalogUnavailable') });
    }, [navigateToCollection, setStatusMsg, t]);
    const handleSearchResultAlbumOpen = useCallback(async (
        track: UnifiedSong,
        albumName: string,
        albumId?: MediaId,
        entityId?: string,
    ) => {
        try {
            const collection = await createSearchAlbumCollection(track, albumName, albumId, entityId);
            if (collection) {
                navigateToCollection(collection, 'search');
                return;
            }
        } catch (error) {
            console.warn('[CatalogNavigation] Failed to resolve album:', error);
        }
        setStatusMsg({ type: 'error', text: t('search.catalogUnavailable') });
    }, [navigateToCollection, setStatusMsg, t]);
    const handleSearchResultCollectionOpen = useCallback((collection: SearchCollectionResult) => {
        // 本地与 Navidrome 的结果本来就是集合描述；在线平台的 omni 集合要转一下。
        navigateToCollection(
            isLibrarySearchCollection(collection) ? collection : createSearchResultCollection(collection),
            'search',
        );
    }, [navigateToCollection]);

    return { handleSearchResultArtistOpen, handleSearchResultAlbumOpen, handleSearchResultCollectionOpen };
};
