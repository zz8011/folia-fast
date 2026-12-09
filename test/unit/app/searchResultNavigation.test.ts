// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSource } from '../helpers/sourceText';
import type { UnifiedSong } from '../../../src/types';
import type { OmniCollection } from '../../../src/types/onlineMusic';
import type { LocalGridViewCollectionDescriptor } from '../../../src/library/core/collection/collection.contract';
import { createSearchResultCollection } from '../../../src/components/app/search/searchCollectionAdapters';

// test/unit/app/searchResultNavigation.test.ts
// 从搜索结果打开歌手、专辑或集合（src/components/app/search/useSearchResultNavigation.ts）：解析成网格能打开的集合，
// 记成来自搜索再跳过去；解析不出来或目录不通，就说一声目录够不着，哪儿也不去。

const catalog = vi.hoisted(() => ({ resolveSongCatalogRef: vi.fn() }));

vi.mock('@/services/onlineMusic/catalogRefs', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    resolveSongCatalogRef: catalog.resolveSongCatalogRef,
}));

const { useSearchResultNavigation } = await import('@/components/app/search/useSearchResultNavigation');

type Input = Parameters<typeof useSearchResultNavigation>[0];
type Handlers = ReturnType<typeof useSearchResultNavigation>;

const localTrack = () => ({ id: 's1', name: 'song', isLocal: true, localRef: { songId: 's1' } }) as unknown as UnifiedSong;
const onlineTrack = () => ({
    id: 's1',
    name: 'song',
    sourceRef: { kind: 'online', providerId: 'netease', mediaId: 's1' },
}) as unknown as UnifiedSong;
const localCollection = {
    source: 'local',
    id: 'album-1',
    entityId: 'album-1',
    name: 'Record',
    type: 'album',
    coverUrl: undefined,
    songIds: ['s1'],
} as unknown as LocalGridViewCollectionDescriptor;
const onlineCollection = { providerId: 'netease', id: 'pl-1', name: 'Mix', kind: 'playlist' } as unknown as OmniCollection;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;

/** 一份会记下自己被问过哪些文案的 t：交回去的就是键本身。 */
const makeT = () => {
    const keys: string[] = [];
    const t = ((key: string) => {
        keys.push(key);
        return key;
    }) as unknown as Input['t'];
    return { t, keys };
};

/** 挂上 hook，交回三个处理函数；`rerender` 换一份入参再渲染，之后 `read` 读到的是新的那一份。 */
const mount = (input: Input) => {
    let latest: Handlers | null = null;
    function Probe({ current }: { current: Input }) {
        latest = useSearchResultNavigation(current);
        return null;
    }
    root = createRoot(document.createElement('div'));
    act(() => root!.render(React.createElement(Probe, { current: input })));
    const read = () => latest!;
    const rerender = (next: Input) => act(() => root!.render(React.createElement(Probe, { current: next })));
    return { read, rerender };
};

beforeEach(() => {
    catalog.resolveSongCatalogRef.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    vi.restoreAllMocks();
});

describe('useSearchResultNavigation', () => {
    it('opens the artist behind a local track as a local collection, and says where the jump came from', async () => {
        const navigateToCollection = vi.fn<Input['navigateToCollection']>();
        const setStatusMsg = vi.fn<Input['setStatusMsg']>();
        const { t } = makeT();
        const { read } = mount({ navigateToCollection, setStatusMsg, t });

        await act(() => read().handleSearchResultArtistOpen(localTrack(), 'Singer', undefined, 'artist-9'));

        expect(navigateToCollection).toHaveBeenCalledOnce();
        const [collection, origin] = navigateToCollection.mock.calls[0];
        expect(origin).toBe('search');
        expect(collection).toMatchObject({ source: 'local', id: 'artist-9', entityId: 'artist-9', name: 'Singer', type: 'artist', songIds: ['s1'] });
        expect(setStatusMsg).not.toHaveBeenCalled();
    });

    it('opens an album the same way, and asks the catalog of an online track where its artist lives', async () => {
        const track = onlineTrack();
        catalog.resolveSongCatalogRef.mockResolvedValue({ providerId: 'netease', id: 'ar-9' });
        const navigateToCollection = vi.fn<Input['navigateToCollection']>();
        const { read } = mount({ navigateToCollection, setStatusMsg: vi.fn(), t: makeT().t });

        await act(() => read().handleSearchResultAlbumOpen(localTrack(), 'Record', undefined, 'album-4'));
        expect(navigateToCollection.mock.calls[0]).toMatchObject([
            { source: 'local', id: 'album-4', entityId: 'album-4', name: 'Record', type: 'album', songIds: ['s1'] },
            'search',
        ]);

        // Everything the catalog needs to name the artist: the id the result carried and the entity behind it.
        await act(() => read().handleSearchResultArtistOpen(track, 'Singer', 'ar-1', 'ent-1'));
        expect(catalog.resolveSongCatalogRef).toHaveBeenCalledWith(track, 'artist', { id: 'ar-1', name: 'Singer', entityId: 'ent-1' });
        expect(navigateToCollection.mock.calls[1]).toMatchObject([
            { source: 'online', providerId: 'netease', id: 'ar-9', name: 'Singer', type: 'artist' },
            'search',
        ]);

        // Without an entity there is nothing extra to tell the catalog.
        await act(() => read().handleSearchResultAlbumOpen(track, 'Record', 'al-1'));
        expect(catalog.resolveSongCatalogRef).toHaveBeenLastCalledWith(track, 'album', { id: 'al-1', name: 'Record', coverUrl: undefined });
        expect(navigateToCollection).toHaveBeenCalledTimes(3);
    });

    it('says the catalog could not be reached and stays put when there is no page to open', async () => {
        // A local track with no artist entity behind it: nothing was resolved, so nothing is navigated to.
        const navigateToCollection = vi.fn<Input['navigateToCollection']>();
        const setStatusMsg = vi.fn<Input['setStatusMsg']>();
        const { t, keys } = makeT();
        const { read } = mount({ navigateToCollection, setStatusMsg, t });

        await act(() => read().handleSearchResultArtistOpen(localTrack(), 'Singer'));
        await act(() => read().handleSearchResultAlbumOpen(localTrack(), 'Record'));

        expect(navigateToCollection).not.toHaveBeenCalled();
        expect(setStatusMsg).toHaveBeenCalledTimes(2);
        expect(setStatusMsg).toHaveBeenCalledWith({ type: 'error', text: 'search.catalogUnavailable' });
        expect(keys).toEqual(['search.catalogUnavailable', 'search.catalogUnavailable']);
    });

    it('warns, and says the same thing, when the catalog lookup throws', async () => {
        const failure = new Error('no network');
        catalog.resolveSongCatalogRef.mockRejectedValue(failure);
        const navigateToCollection = vi.fn<Input['navigateToCollection']>();
        const setStatusMsg = vi.fn<Input['setStatusMsg']>();
        const { read } = mount({ navigateToCollection, setStatusMsg, t: makeT().t });

        await act(() => read().handleSearchResultArtistOpen(onlineTrack(), 'Singer', 'ar-1'));
        expect(console.warn).toHaveBeenCalledWith('[CatalogNavigation] Failed to resolve artist:', failure);

        await act(() => read().handleSearchResultAlbumOpen(onlineTrack(), 'Record', 'al-1'));
        expect(console.warn).toHaveBeenCalledWith('[CatalogNavigation] Failed to resolve album:', failure);

        expect(navigateToCollection).not.toHaveBeenCalled();
        expect(setStatusMsg).toHaveBeenCalledTimes(2);
        expect(setStatusMsg).toHaveBeenCalledWith({ type: 'error', text: 'search.catalogUnavailable' });
    });

    it('opens a library collection as it is, and an online result as the collection it describes', () => {
        const navigateToCollection = vi.fn<Input['navigateToCollection']>();
        const { read } = mount({ navigateToCollection, setStatusMsg: vi.fn(), t: makeT().t });

        read().handleSearchResultCollectionOpen(localCollection);
        expect(navigateToCollection).toHaveBeenCalledOnce();
        expect(navigateToCollection.mock.calls[0][0]).toBe(localCollection);
        expect(navigateToCollection.mock.calls[0][1]).toBe('search');

        read().handleSearchResultCollectionOpen(onlineCollection);
        expect(navigateToCollection).toHaveBeenCalledTimes(2);
        const [converted, origin] = navigateToCollection.mock.calls[1];
        expect(origin).toBe('search');
        expect(converted).not.toBe(onlineCollection);
        expect(converted).toMatchObject({ source: 'online', providerId: 'netease', id: 'pl-1', name: 'Mix' });
        expect(converted).toEqual(createSearchResultCollection(onlineCollection));
    });

    it('keeps the handlers the same across renders, and rebinds each only to what it uses', () => {
        const navigateToCollection = vi.fn<Input['navigateToCollection']>();
        const setStatusMsg = vi.fn<Input['setStatusMsg']>();
        const firstT = makeT();
        const { read, rerender } = mount({ navigateToCollection, setStatusMsg, t: firstT.t });
        const first = read();

        rerender({ navigateToCollection, setStatusMsg, t: firstT.t });
        expect(read().handleSearchResultArtistOpen).toBe(first.handleSearchResultArtistOpen);
        expect(read().handleSearchResultAlbumOpen).toBe(first.handleSearchResultAlbumOpen);
        expect(read().handleSearchResultCollectionOpen).toBe(first.handleSearchResultCollectionOpen);

        // The artist and album handlers speak; the collection handler does not.
        const secondT = makeT();
        rerender({ navigateToCollection, setStatusMsg, t: secondT.t });
        const afterT = read();
        expect(afterT.handleSearchResultArtistOpen).not.toBe(first.handleSearchResultArtistOpen);
        expect(afterT.handleSearchResultAlbumOpen).not.toBe(first.handleSearchResultAlbumOpen);
        expect(afterT.handleSearchResultCollectionOpen).toBe(first.handleSearchResultCollectionOpen);

        const otherStatus = vi.fn<Input['setStatusMsg']>();
        rerender({ navigateToCollection, setStatusMsg: otherStatus, t: secondT.t });
        const afterStatus = read();
        expect(afterStatus.handleSearchResultArtistOpen).not.toBe(afterT.handleSearchResultArtistOpen);
        expect(afterStatus.handleSearchResultCollectionOpen).toBe(afterT.handleSearchResultCollectionOpen);

        // All three end in the same jump.
        const otherNavigate = vi.fn<Input['navigateToCollection']>();
        rerender({ navigateToCollection: otherNavigate, setStatusMsg: otherStatus, t: secondT.t });
        expect(read().handleSearchResultArtistOpen).not.toBe(afterStatus.handleSearchResultArtistOpen);
        expect(read().handleSearchResultCollectionOpen).not.toBe(afterStatus.handleSearchResultCollectionOpen);
    });
});

describe('what App hands it', () => {
    const app = readSource('src/App.tsx');

    it('takes the three handlers from the hook, handing it the collection jump, the toast and t', () => {
        expect(app).toMatch(/import \{ useSearchResultNavigation \} from '\.\/components\/app\/search\/useSearchResultNavigation';/);
        expect(app).toMatch(
            /const \{\s*handleSearchResultArtistOpen,\s*handleSearchResultAlbumOpen,\s*handleSearchResultCollectionOpen,\s*\} = useSearchResultNavigation\(\{ navigateToCollection, setStatusMsg, t \}\);/,
        );
    });

    it('no longer resolves a search result itself', () => {
        expect(app).not.toMatch(/createSearchArtistCollection\(/);
        expect(app).not.toMatch(/createSearchAlbumCollection\(/);
        expect(app).not.toMatch(/createSearchResultCollection\(/);
        expect(app).not.toMatch(/isLibrarySearchCollection\(/);
        expect(app).not.toMatch(/search\.catalogUnavailable/);
    });
});
