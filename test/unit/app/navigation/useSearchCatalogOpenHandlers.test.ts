// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnifiedSong } from '@/types';
import type { GridViewCollectionDescriptor } from '@/components/app/home/gridViewCollectionAdapters';
import type { SearchCollectionResult } from '@/stores/useSearchNavigationStore';
import { useSearchCatalogOpenHandlers, type SearchCatalogOpenDeps } from '@/components/app/navigation/useSearchCatalogOpenHandlers';
import { mountHook } from '../helpers/probe';

// test/unit/app/navigation/useSearchCatalogOpenHandlers.test.ts — 搜索结果里的歌手、专辑与集合怎么打开：解析成集合就导航过去，解析不出来或抛错就落一句提示；集合结果按来源原样或转换后交给导航。

const mocks = vi.hoisted(() => ({
    createSearchArtistCollection: vi.fn(),
    createSearchAlbumCollection: vi.fn(),
    createSearchResultCollection: vi.fn(),
}));

vi.mock('@/components/app/search/searchCollectionAdapters', () => ({
    createSearchArtistCollection: mocks.createSearchArtistCollection,
    createSearchAlbumCollection: mocks.createSearchAlbumCollection,
    createSearchResultCollection: mocks.createSearchResultCollection,
}));
vi.mock('@/stores/useSearchNavigationStore', () => ({
    isLibrarySearchCollection: (collection: { source?: unknown }) => 'source' in collection,
}));

const track = {
    id: 1, name: 'Track', artists: [], album: { id: 1, name: 'Album' }, durationMs: 1000, sourceRef: { kind: 'online', mediaId: '1' },
} as unknown as UnifiedSong;
const artistCollection = { source: 'online', id: 'artist-1', type: 'artist', name: 'Artist' } as unknown as GridViewCollectionDescriptor;
const albumCollection = { source: 'online', id: 'album-1', type: 'album', name: 'Album' } as unknown as GridViewCollectionDescriptor;
const localCollection = { source: 'local', id: 'album-9', type: 'album', name: 'Album' } as unknown as SearchCollectionResult;
const onlineCollection = { id: 'playlist-9', name: 'Mix', creator: null } as unknown as SearchCollectionResult;
const convertedCollection = { source: 'online', id: 'playlist-9' } as unknown as GridViewCollectionDescriptor;

const navigateToCollection = vi.fn();
const setStatusMessage = vi.fn();
let deps: SearchCatalogOpenDeps;

beforeEach(() => {
    deps = { navigateToCollection, setStatusMessage, t: (key: string) => key };
    mocks.createSearchArtistCollection.mockResolvedValue(artistCollection);
    mocks.createSearchAlbumCollection.mockResolvedValue(albumCollection);
    mocks.createSearchResultCollection.mockReturnValue(convertedCollection);
});

afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
});

describe('useSearchCatalogOpenHandlers', () => {
    it('an artist or an album that resolves is opened as a collection, from the search page, and nothing else is said', async () => {
        const handlers = mountHook(() => useSearchCatalogOpenHandlers(deps)).last();

        await handlers.handleSearchResultArtistOpen(track, 'Artist', 'artist-1', 'entity-1');
        expect(mocks.createSearchArtistCollection).toHaveBeenCalledWith(track, 'Artist', 'artist-1', 'entity-1');
        expect(navigateToCollection).toHaveBeenCalledWith(artistCollection, 'search');

        await handlers.handleSearchResultAlbumOpen(track, 'Album');
        expect(mocks.createSearchAlbumCollection).toHaveBeenCalledWith(track, 'Album', undefined, undefined);
        expect(navigateToCollection).toHaveBeenLastCalledWith(albumCollection, 'search');
        expect(setStatusMessage).not.toHaveBeenCalled();
    });

    it('one that does not resolve says so in the translator words, and navigates nowhere', async () => {
        mocks.createSearchAlbumCollection.mockResolvedValue(null);
        const handlers = mountHook(() => useSearchCatalogOpenHandlers(deps)).last();

        await handlers.handleSearchResultAlbumOpen(track, 'Album');
        expect(navigateToCollection).not.toHaveBeenCalled();
        expect(setStatusMessage).toHaveBeenCalledOnce();
        expect(setStatusMessage).toHaveBeenCalledWith({ type: 'error', text: 'search.catalogUnavailable' });
    });

    it('a resolver that throws is logged with the kind it was, and the same notice is left', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mocks.createSearchArtistCollection.mockRejectedValue(new Error('offline'));
        const handlers = mountHook(() => useSearchCatalogOpenHandlers(deps)).last();

        await handlers.handleSearchResultArtistOpen(track, 'Artist');
        expect(warn).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith('[CatalogNavigation] Failed to resolve artist:', expect.any(Error));
        expect(navigateToCollection).not.toHaveBeenCalled();
        expect(setStatusMessage).toHaveBeenCalledWith({ type: 'error', text: 'search.catalogUnavailable' });
    });

    it('a collection result goes to navigation as it is when it already is a library collection, converted when it is the online kind', () => {
        const handlers = mountHook(() => useSearchCatalogOpenHandlers(deps)).last();

        handlers.handleSearchResultCollectionOpen(localCollection);
        expect(navigateToCollection).toHaveBeenCalledWith(localCollection, 'search');
        expect(mocks.createSearchResultCollection).not.toHaveBeenCalled();

        handlers.handleSearchResultCollectionOpen(onlineCollection);
        expect(mocks.createSearchResultCollection).toHaveBeenCalledWith(onlineCollection);
        expect(navigateToCollection).toHaveBeenLastCalledWith(convertedCollection, 'search');
    });

    it('the handlers keep their identity while what they read does; the collection one does not read the translator', async () => {
        const probe = mountHook(() => useSearchCatalogOpenHandlers(deps));
        const first = probe.last();

        probe.rerender();
        expect(probe.last().handleSearchResultArtistOpen).toBe(first.handleSearchResultArtistOpen);
        expect(probe.last().handleSearchResultAlbumOpen).toBe(first.handleSearchResultAlbumOpen);
        expect(probe.last().handleSearchResultCollectionOpen).toBe(first.handleSearchResultCollectionOpen);

        deps = { ...deps, t: (key: string) => key.toUpperCase() };
        probe.rerender();
        expect(probe.last().handleSearchResultArtistOpen).not.toBe(first.handleSearchResultArtistOpen);
        expect(probe.last().handleSearchResultAlbumOpen).not.toBe(first.handleSearchResultAlbumOpen);
        expect(probe.last().handleSearchResultCollectionOpen).toBe(first.handleSearchResultCollectionOpen);

        mocks.createSearchArtistCollection.mockResolvedValue(null);
        await probe.last().handleSearchResultArtistOpen(track, 'Artist');
        expect(setStatusMessage).toHaveBeenCalledWith({ type: 'error', text: 'SEARCH.CATALOGUNAVAILABLE' });
    });
});
