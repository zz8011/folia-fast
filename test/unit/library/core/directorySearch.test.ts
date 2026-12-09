import { describe, expect, it } from 'vitest';
import { createDirectorySearchIndex, matchesDirectorySearch } from '@/library/core/directory/directorySearch';
import { resolveDirectoryBatchScope } from '@/library/core/directory/directoryBatch';
import type { LibraryDirectoryItem } from '@/library/core/directory/directory.contract';

// test/unit/library/core/directorySearch.test.ts

describe('directory basic search', () => {
    const item = {
        name: 'Live',
        path: 'Library/Rock/Live',
        description: 'Concerts',
    };

    it('matches names, metadata, and full folder paths', () => {
        expect(matchesDirectorySearch(item, 'live')).toBe(true);
        expect(matchesDirectorySearch(item, 'concert')).toBe(true);
        expect(matchesDirectorySearch(item, 'library rock')).toBe(true);
        expect(matchesDirectorySearch(item, 'other')).toBe(false);
    });

    it('treats slash text as ordinary basic search', () => {
        expect(matchesDirectorySearch(item, '/path')).toBe(false);
        expect(matchesDirectorySearch({ ...item, path: 'Library/path' }, '/path')).toBe(true);
    });
});

describe('directorySearch conservative superset bigram index', () => {
    const items = [
        { name: 'Foxtrot', path: 'Alpha/Foxtrot', description: 'studio', summary: '' },
        { name: 'hello', path: 'greetings/hello', description: '', summary: '' },
        { name: 'Library', path: 'Library/path', description: 'Concerts', summary: '' },
        { name: 'Alpha', path: 'a/b', description: 'art', summary: '' },
        { name: '夜航', path: '夜/航', description: '夜', summary: '' },
        { name: 'Bravo', path: 'x/y', description: 'lib art', summary: '' },
    ];

    it('索引查询与 items.filter(matchesDirectorySearch) 100% 全等（含对抗真子串/符号/单字/多词）', () => {
        const index = createDirectorySearchIndex(items);
        const queries = ['fox', 'ell', '/path', 'a', '夜', 'lib art', '', 'nope', 'foxtrot hello', '夜 航'];
        for (const query of queries) {
            expect(index.search(query)).toEqual(items.filter(item => matchesDirectorySearch(item, query)));
        }
    });

    it('ASCII 真子串不因整词收窄被静默漏掉', () => {
        const index = createDirectorySearchIndex(items);
        expect(index.search('fox').map(item => item.name)).toEqual(['Foxtrot']);
        expect(index.search('ell').map(item => item.name)).toEqual(['hello']);
    });

    it('纯符号子串与 CJK 单字子串同样不漏', () => {
        const index = createDirectorySearchIndex(items);
        expect(index.search('/path').map(item => item.name)).toEqual(['Library']);
        expect(index.search('夜').map(item => item.name)).toEqual(['夜航']);
        expect(index.search('a').length).toBe(items.filter(item => matchesDirectorySearch(item, 'a')).length);
    });

    it('空 query 返回全部条目（按原目录顺序）', () => {
        const index = createDirectorySearchIndex(items);
        expect(index.search('')).toEqual(items);
        expect(index.search('   ')).toEqual(items);
    });
});

describe('resolveDirectoryBatchScope 目录保守超集索引生产接线', () => {
    const items: LibraryDirectoryItem[] = [
        { id: 'a', name: 'Alpha', type: 'folder', trackIds: ['1'] },
        { id: 'b', name: 'Foxtrot', type: 'folder', trackIds: ['2'] },
        { id: 'c', name: 'Bravo', type: 'folder', trackIds: ['3'] },
    ];

    it('传入 searchIndex 时用索引产出匹配集合，并保持原目录顺序', () => {
        const index = createDirectorySearchIndex(items);
        const scope = resolveDirectoryBatchScope({
            items,
            hiddenIds: new Set(),
            visibilityMode: 'browse',
            query: 'fox',
            selectedIds: new Set(['a', 'b', 'c']),
            searchIndex: index,
        });
        expect(scope.displayItems.map(item => item.id)).toEqual(['b']);
        expect(scope.context.trackIds).toEqual(['2']);
    });

    it('不传 searchIndex 时 100% 保持原有 matchesDirectorySearch 行为', () => {
        const scope = resolveDirectoryBatchScope({
            items,
            hiddenIds: new Set(),
            visibilityMode: 'browse',
            query: 'fox',
            selectedIds: new Set(['a', 'b', 'c']),
        });
        expect(scope.displayItems.map(item => item.id)).toEqual(['b']);
        expect(scope.context.trackIds).toEqual(['2']);
    });

    it('可见性保持交集：隐藏的匹配条目绝不进入范围', () => {
        const playlists: LibraryDirectoryItem[] = [
            { id: 'p1', name: 'Foxtrot', type: 'playlist', trackIds: ['1'] },
            { id: 'p2', name: 'Alpha', type: 'playlist', trackIds: ['2'] },
        ];
        const index = createDirectorySearchIndex(playlists);
        const scope = resolveDirectoryBatchScope({
            items: playlists,
            hiddenIds: new Set(['p1']),
            visibilityMode: 'browse',
            query: 'fox',
            selectedIds: new Set(['p1']),
            searchIndex: index,
        });
        expect(scope.visibleItems.map(item => item.id)).toEqual(['p2']);
        expect(scope.displayItems).toEqual([]);
        expect(scope.context).toEqual({ items: [], trackIds: [] });
    });
});
