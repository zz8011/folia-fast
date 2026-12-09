import { useCallback } from 'react';
import type { StatusMessage, UnifiedSong } from '../../../types';
import type { MediaId } from '../../../types/onlineMusic';
import type { SearchCollectionResult } from '../../../stores/useSearchNavigationStore';
import { isLibrarySearchCollection } from '../../../stores/useSearchNavigationStore';
import {
    createSearchAlbumCollection,
    createSearchArtistCollection,
    createSearchResultCollection,
} from '../search/searchCollectionAdapters';
import type { useAppNavigation } from '../../../hooks/useAppNavigation';
import type { GridViewCollectionDescriptor } from '../home/gridViewCollectionAdapters';

// src/components/app/navigation/useSearchCatalogOpenHandlers.ts — 搜索结果里的歌手、专辑与集合怎么打开：能解析成资料库集合就导航过去，解析不出来报一句错。

export interface SearchCatalogOpenDeps {
    navigateToCollection: ReturnType<typeof useAppNavigation>['navigateToCollection'];
    setStatusMessage: (message: StatusMessage) => void;
    t: (key: string) => string;
}

export interface SearchCatalogOpenHandlers {
    handleSearchResultArtistOpen: (
        track: UnifiedSong,
        artistName: string,
        artistId?: MediaId,
        entityId?: string,
    ) => Promise<void>;
    handleSearchResultAlbumOpen: (
        track: UnifiedSong,
        albumName: string,
        albumId?: MediaId,
        entityId?: string,
    ) => Promise<void>;
    handleSearchResultCollectionOpen: (collection: SearchCollectionResult) => void;
}

type ResolveCatalog = (
    track: UnifiedSong,
    name: string,
    id?: MediaId,
    entityId?: string,
) => Promise<GridViewCollectionDescriptor | null>;

/** 解析成功就导航过去并到此为止；解析不出来或抛了错，落一句状态提示。 */
const openResolvedCatalog = async (
    deps: Pick<SearchCatalogOpenDeps, 'navigateToCollection' | 'setStatusMessage' | 't'>,
    resolveCatalog: ResolveCatalog,
    failedLabel: 'artist' | 'album',
    track: UnifiedSong,
    name: string,
    id?: MediaId,
    entityId?: string,
): Promise<void> => {
    try {
        const collection = await resolveCatalog(track, name, id, entityId);
        if (collection) {
            deps.navigateToCollection(collection, 'search');
            return;
        }
    } catch (error) {
        console.warn(`[CatalogNavigation] Failed to resolve ${failedLabel}:`, error);
    }
    deps.setStatusMessage({ type: 'error', text: deps.t('search.catalogUnavailable') });
};

export const useSearchCatalogOpenHandlers = (deps: SearchCatalogOpenDeps): SearchCatalogOpenHandlers => {
    const { navigateToCollection, setStatusMessage, t } = deps;
    const handleSearchResultArtistOpen = useCallback(async (
        track: UnifiedSong,
        artistName: string,
        artistId?: MediaId,
        entityId?: string,
    ) => {
        await openResolvedCatalog(
            { navigateToCollection, setStatusMessage, t },
            createSearchArtistCollection, 'artist', track, artistName, artistId, entityId,
        );
    }, [navigateToCollection, setStatusMessage, t]);
    const handleSearchResultAlbumOpen = useCallback(async (
        track: UnifiedSong,
        albumName: string,
        albumId?: MediaId,
        entityId?: string,
    ) => {
        await openResolvedCatalog(
            { navigateToCollection, setStatusMessage, t },
            createSearchAlbumCollection, 'album', track, albumName, albumId, entityId,
        );
    }, [navigateToCollection, setStatusMessage, t]);
    const handleSearchResultCollectionOpen = useCallback((collection: SearchCollectionResult) => {
        // 本地与 Navidrome 的结果本来就是集合描述；在线平台的 omni 集合要转一下。
        navigateToCollection(
            isLibrarySearchCollection(collection) ? collection : createSearchResultCollection(collection),
            'search',
        );
    }, [navigateToCollection]);
    return { handleSearchResultArtistOpen, handleSearchResultAlbumOpen, handleSearchResultCollectionOpen };
};
