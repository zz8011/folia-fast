import type { LibraryDirectoryItem } from './directory.contract';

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

/** 保守超集倒排索引适配器：先收窄候选、再精确校验，超大目录不必对每条跑全表线性扫描。 */
export interface DirectorySearchIndex<T extends DirectorySearchableItem> {
    search(query: string): T[];
}

/** 两个严格升序去重数组的有序交集（双指针，0 堆分配之外仅产出结果数组）。 */
const intersectSortedPostings = (a: readonly number[], b: readonly number[]): number[] => {
    const output: number[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            output.push(a[i]);
            i += 1;
            j += 1;
        } else if (a[i] < b[j]) {
            i += 1;
        } else {
            j += 1;
        }
    }
    return output;
};

/**
 * 数学上严格保守超集的子串倒排索引：预存每条 item 的规范化小写 searchableText（与
 * matchesDirectorySearch 完全一致），并用 2-gram（bigram）倒排表收窄候选。任意长度 >= 2 的 term
 * 若为 searchableText 的子串，其全部连续 2-gram 必均在 searchableText 中，因此 2-gram 交集
 * 100% 是子串语义的严格保守超集——绝不漏 ASCII 真子串、纯符号子串（如 "/path"）或 CJK 子串。
 */
export const createDirectorySearchIndex = <T extends DirectorySearchableItem>(
    items: readonly T[],
): DirectorySearchIndex<T> => {
    const searchableTexts: string[] = [];
    const bigramPostings = new Map<string, number[]>();
    for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const searchableText = [item.name, item.path, item.description, item.summary]
            .filter(Boolean)
            .join(' ')
            .toLocaleLowerCase();
        searchableTexts.push(searchableText);
        // 每条 item 的 bigram 倒排只记一次（posting list 严格升序去重）。
        for (let j = 0; j + 1 < searchableText.length; j += 1) {
            const gram = searchableText.slice(j, j + 2);
            const postings = bigramPostings.get(gram);
            if (postings === undefined) {
                bigramPostings.set(gram, [i]);
            } else if (postings[postings.length - 1] !== i) {
                postings.push(i);
            }
        }
    }

    const search = (query: string): T[] => {
        const terms = query
            .trim()
            .toLocaleLowerCase()
            .split(/\s+/)
            .filter(Boolean);
        if (terms.length === 0) return items.slice();

        const postingsByLength: number[][] = [];
        for (const term of terms) {
            if (term.length < 2) continue;
            for (let j = 0; j + 1 < term.length; j += 1) {
                const postings = bigramPostings.get(term.slice(j, j + 2));
                if (postings === undefined) return [];
                postingsByLength.push(postings);
            }
        }

        // 所有 term 长度均 < 2（如单字符 "a" 或 "夜"）：直接线性扫描预存文本，零文本重复拼接。
        if (postingsByLength.length === 0) {
            const output: T[] = [];
            for (let i = 0; i < items.length; i += 1) {
                if (terms.every(term => searchableTexts[i].includes(term))) output.push(items[i]);
            }
            return output;
        }

        // 从最短 posting list 起做有序数组双指针交集收窄候选。
        postingsByLength.sort((a, b) => a.length - b.length);
        let candidates = postingsByLength[0];
        for (let k = 1; k < postingsByLength.length && candidates.length > 0; k += 1) {
            candidates = intersectSortedPostings(candidates, postingsByLength[k]);
        }

        // 二次精确校验（与 matchesDirectorySearch 完全一致的 includes 语义），按原目录升序返回。
        const output: T[] = [];
        for (const index of candidates) {
            if (terms.every(term => searchableTexts[index].includes(term))) output.push(items[index]);
        }
        return output;
    };

    return { search };
};
