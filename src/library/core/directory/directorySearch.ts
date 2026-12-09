import type { LibraryDirectoryItem } from './directory.contract';
import { createLibrarySoA } from '../../../core/data/librarySoA.ts';

// src/library/core/directory/directorySearch.ts
// 目录的基础筛选语义（原 GridMap 的 gridMapSearch），与具体 UI 无关：GridMap 与以后的 TUI 目录用同一套。

export type DirectorySearchableItem = Pick<LibraryDirectoryItem, 'name' | 'path' | 'description' | 'summary'>;

/** 按空白拆词，每个词都要出现在名称、路径、描述或摘要里（不区分大小写）；空 query 全部通过。 */
export const matchesDirectorySearch = (
    item: DirectorySearchableItem,
    query: string,
): boolean => {
    const terms = query
        .trim()
        .toLocaleLowerCase()
        .split(/\s+/)
        .filter(Boolean);
    if (terms.length === 0) return true;

    const searchableText = [item.name, item.path, item.description, item.summary]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase();
    return terms.every(term => searchableText.includes(term));
};

/** BM25 倒排索引适配器：先收窄候选、再精确校验，超大目录不必对每条跑全表线性扫描。 */
export interface DirectorySearchIndex<T extends DirectorySearchableItem> {
    search(query: string): T[];
}

export const createDirectorySearchIndex = <T extends DirectorySearchableItem>(
    items: readonly T[],
): DirectorySearchIndex<T> => {
    const soa = createLibrarySoA({ capacity: Math.max(items.length, 1) });
    for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        soa.addTrack({
            id: i,
            title: typeof item.name === 'string' && item.name.trim() !== '' ? item.name : 'unnamed',
            artist: item.path ?? '',
            album: `${item.description ?? ''} ${item.summary ?? ''}`,
            durationSec: 0,
            bpm: 1,
            gainDb: 0,
            addedAtSec: 0,
        });
    }
    soa.buildIndex();

    const search = (query: string): T[] => {
        const trimmed = query.trim();
        if (trimmed === '') return items.slice();
        const candidates = soa.query({ text: trimmed });
        const wanted = new Set<number>();
        for (let k = 0; k < candidates.length; k += 1) wanted.add(candidates[k]);
        const output: T[] = [];
        for (let i = 0; i < items.length; i += 1) {
            if (!wanted.has(i)) continue;
            if (matchesDirectorySearch(items[i], trimmed)) output.push(items[i]);
        }
        return output;
    };

    return { search };
};
