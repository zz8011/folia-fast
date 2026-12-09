import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// test/unit/electron/mainModulesExtraction.test.ts
// 钉住从 main.cjs 拆出来的两个模块（Wave 3D-B）：electron/themePrompt.cjs 的三份提示词和结构化输出契约，
// electron/mediaCacheStore.cjs 在真实临时目录里的落盘、读回、LRU 淘汰和清空。main.cjs 自己不能 require
// （会把整个应用拉起来），它和这两个模块的接线只对源码文本钉几处。

const require = createRequire(import.meta.url);

type ThemeSchema = {
    type: string;
    additionalProperties?: boolean;
    properties: Record<'light' | 'dark', {
        type: string;
        properties: {
            wordColors: { type: string; items: { type: string; required?: string[] } };
            lyricsIcons: { type: string; items: { type: string } };
        };
        required: string[];
    }>;
    required: string[];
};
type ThemePromptModule = {
    THEME_JSON_SCHEMA: ThemeSchema;
    THEME_JSON_SCHEMA_NAME: string;
    THEME_MAX_OUTPUT_TOKENS: number;
    buildThemeSourcePrompt: (snippet: string, isPureMusic: boolean, songTitle?: string) => string;
    buildThemeSystemPrompt: (includeSchemaText?: boolean) => string;
    getGeminiResponseSchema: () => ThemeSchema;
};

type CacheEntry = { name: string; size: number; usedAt: number };
type SourceEntry = { modId: string; id: string; size: number; usedAt: number };
type ProtectedTranscodeEntry = { cacheKey: string; size: number };
type CacheRead = { found: boolean; data: Buffer | null; mimeType: string | null };
type MediaCacheStore = {
    ensureAudioCacheDirectory: () => Promise<void>;
    hasAudioCacheEntry: (cacheKey: string) => Promise<boolean>;
    readAudioCacheEntry: (cacheKey: string) => Promise<CacheRead>;
    listAudioCacheEntries: () => Promise<CacheEntry[]>;
    removeAudioCacheEntry: (name: string) => Promise<void>;
    listMediaCacheEntries: () => Promise<CacheEntry[]>;
    // 这三个入口接的是主窗口报来的数：不是有限的非负数就被 audioCachePrune.cjs 略过。
    noteMediaCacheLimit: (limitBytes: unknown) => void;
    pruneMediaCacheForSource: (limitBytes?: unknown) => Promise<void> | undefined;
    pruneMediaCache: (limitBytes: number, protectedTranscodeEntry?: ProtectedTranscodeEntry | null) => Promise<void>;
    writeAudioCacheEntry: (cacheKey: string, data: Buffer | Uint8Array | ArrayBuffer, mimeType: string | undefined, limitBytes: number) => Promise<void>;
    getAudioCacheUsageBytes: () => Promise<number>;
    getAudioCacheStats: () => Promise<{ size: number; count: number }>;
    clearAudioCacheDirectory: () => Promise<void>;
    ensureCoverCacheDirectory: () => Promise<void>;
    readCoverCacheEntry: (cacheKey: string) => Promise<CacheRead>;
    writeCoverCacheEntry: (cacheKey: string, data: Buffer | Uint8Array | ArrayBuffer, mimeType?: string) => Promise<void>;
    removeCoverCacheEntry: (cacheKey: string) => Promise<void>;
    getCoverCacheUsageBytes: () => Promise<number>;
    clearCoverCacheDirectory: () => Promise<void>;
};
type AudioCachePrune = {
    createSourcePruneLimit: (prune: (limitBytes: number) => Promise<void>) => {
        note: (limitBytes: unknown) => void;
        pruneForSource: (limitBytes?: unknown) => Promise<void> | undefined;
    };
    resolveCacheLimit: (limitBytes: number) => number;
    selectEvictions: (entries: CacheEntry[], limitBytes: number) => string[];
    sourceCacheEntries: (listed: SourceEntry[]) => CacheEntry[];
    sourceCacheEntryOf: (name: string) => { modId: string; id: string } | null;
};

// 两个 .cjs 模块没有类型声明，这里按用到的部分写明它们的形状。
const themePrompt = require('../../../electron/themePrompt.cjs') as ThemePromptModule;
const { createMediaCacheStore } = require('../../../electron/mediaCacheStore.cjs') as {
    createMediaCacheStore: (dependencies: Record<string, unknown>) => MediaCacheStore;
};
const {
    createSourcePruneLimit,
    resolveCacheLimit,
    selectEvictions,
    sourceCacheEntries,
    sourceCacheEntryOf,
} = require('../../../electron/audioCachePrune.cjs') as AudioCachePrune;

/** 与 main.cjs 的 getAudioCachePaths / getCoverCachePaths 同一算法：缓存键做 sha256，数据和元数据各一个文件。 */
const fileBaseOf = (cacheKey: string) => createHash('sha256').update(cacheKey).digest('hex');
/** 这几份缓存的数据和元数据文件名，按文件名排好序（和用例里读目录的顺序一致）。 */
const keptFiles = (...keys: string[]) => keys
    .flatMap(key => [`${fileBaseOf(key)}.bin`, `${fileBaseOf(key)}.json`])
    .sort();

const buildStore = (root: string, collaborators: { transcode?: CacheEntry[]; pinned?: string[]; sources?: SourceEntry[] } = {}) => {
    const transcode = {
        entries: [...collaborators.transcode ?? []],
        pinned: [...collaborators.pinned ?? []],
        removed: [] as string[],
        cleared: 0,
        failToClear: false,
    };
    const sources = {
        entries: [...collaborators.sources ?? []],
        removed: [] as [string, string][],
        cleared: 0,
    };
    const directoryOf = (kind: string) => path.join(root, kind);
    const pathsOf = (kind: string) => (cacheKey: string) => {
        const base = path.join(directoryOf(kind), fileBaseOf(cacheKey));
        return { directory: directoryOf(kind), dataPath: `${base}.bin`, metaPath: `${base}.json` };
    };
    const store = createMediaCacheStore({
        fs,
        path,
        getAudioCacheDirectory: () => directoryOf('audio'),
        getAudioCachePaths: pathsOf('audio'),
        getCoverCacheDirectory: () => directoryOf('cover'),
        getCoverCachePaths: pathsOf('cover'),
        getTranscodeCacheEntries: () => transcode.entries,
        getPinnedTranscodeCacheKeys: () => transcode.pinned,
        removeTranscodeCacheEntry: (name: string) => {
            transcode.removed.push(name);
            transcode.entries = transcode.entries.filter(entry => entry.name !== name);
        },
        clearTranscodeCache: () => {
            if (transcode.failToClear) return Promise.reject(new Error('transcode cache busy'));
            transcode.cleared += 1;
            transcode.entries = [];
            return Promise.resolve();
        },
        getSourceCacheEntries: () => sources.entries,
        removeSourceCacheEntry: (modId: string, id: string) => {
            sources.removed.push([modId, id]);
            sources.entries = sources.entries.filter(entry => entry.modId !== modId || entry.id !== id);
        },
        clearSourceCaches: () => {
            sources.cleared += 1;
            sources.entries = [];
        },
        createSourcePruneLimit,
        resolveCacheLimit,
        selectEvictions,
        sourceCacheEntries,
        sourceCacheEntryOf,
    });
    return {
        store,
        transcode,
        sources,
        audioDirectory: directoryOf('audio'),
        coverDirectory: directoryOf('cover'),
        audioPaths: pathsOf('audio'),
        coverPaths: pathsOf('cover'),
    };
};

describe('electron/themePrompt.cjs', () => {
    it('给 Gemini 的 responseSchema：light 与 dark 都必填，各带五个必填字段', () => {
        const schema = themePrompt.getGeminiResponseSchema();

        expect(schema.type).toBe('OBJECT');
        expect(schema.required).toEqual(['light', 'dark']);
        for (const mode of ['light', 'dark'] as const) {
            const theme = schema.properties[mode];
            expect(theme.type).toBe('OBJECT');
            expect(theme.required).toEqual(['name', 'backgroundColor', 'primaryColor', 'accentColor', 'secondaryColor']);
            expect(theme.properties.wordColors.type).toBe('ARRAY');
            expect(theme.properties.wordColors.items.required).toEqual(['word', 'color']);
            expect(theme.properties.lyricsIcons.type).toBe('ARRAY');
            expect(theme.properties.lyricsIcons.items.type).toBe('STRING');
        }
        // 调用方拿到的是自己的一份，改它不会连带下一次生成。
        expect(themePrompt.getGeminiResponseSchema()).not.toBe(schema);
    });

    it('系统提示词默认不带 schema 文本，要的时候原样附上 THEME_JSON_SCHEMA', () => {
        const plain = themePrompt.buildThemeSystemPrompt();
        const withSchema = themePrompt.buildThemeSystemPrompt(true);

        expect(plain).toContain('TWO visual theme configurations');
        expect(plain).toContain('LIGHT THEME RULES:');
        expect(plain).toContain('DARK THEME RULES:');
        expect(plain).not.toContain('JSON Schema:');
        expect(themePrompt.buildThemeSystemPrompt(false)).toBe(plain);
        expect(withSchema).toBe(`${plain}
Response MUST be a valid JSON object. Do not include markdown formatting like \`\`\`json. Just the raw JSON.

JSON Schema:
${JSON.stringify(themePrompt.THEME_JSON_SCHEMA, null, 2)}`);
        expect(withSchema).toContain('"additionalProperties": false');
    });

    it('JSON Schema、名字和输出上限是 OpenAI 兼容接口那一路用的三个常量', () => {
        expect(themePrompt.THEME_JSON_SCHEMA_NAME).toBe('dual_theme');
        expect(themePrompt.THEME_MAX_OUTPUT_TOKENS).toBe(8192);
        expect(themePrompt.THEME_JSON_SCHEMA.required).toEqual(['light', 'dark']);
        expect(themePrompt.THEME_JSON_SCHEMA.additionalProperties).toBe(false);
        for (const mode of ['light', 'dark'] as const) {
            expect(themePrompt.THEME_JSON_SCHEMA.properties[mode].required).toEqual([
                'name', 'description', 'backgroundColor', 'primaryColor', 'accentColor', 'secondaryColor', 'wordColors', 'lyricsIcons',
            ]);
        }
    });

    it('来源提示词：纯音乐写 yes 并带歌名，歌词片段写 no 且不带歌名', () => {
        expect(themePrompt.buildThemeSourcePrompt('一段歌词', true, 'Song A')).toBe(
            `Pure instrumental: yes
Song title: Song A
Source snippet:
一段歌词`,
        );
        expect(themePrompt.buildThemeSourcePrompt('verse one', false, 'Song B')).toBe(
            `Pure instrumental: no
Source snippet:
verse one`,
        );
        expect(themePrompt.buildThemeSourcePrompt('Solo', true, '')).toBe(
            `Pure instrumental: yes
Source snippet:
Solo`,
        );
    });
});

describe('electron/mediaCacheStore.cjs', () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'folia-media-cache-store-'));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
    });

    /** 写一首歌并把数据文件的 mtime 定到给定时刻：淘汰看的是它（listAudioCacheEntries 的 usedAt）。 */
    const writeSong = async (world: ReturnType<typeof buildStore>, key: string, bytes: number, usedAtSeconds: number) => {
        await world.store.writeAudioCacheEntry(key, Buffer.alloc(bytes, 1), 'audio/mpeg', 0);
        const { dataPath } = world.audioPaths(key);
        const when = new Date(usedAtSeconds * 1000);
        fs.utimesSync(dataPath, when, when);
    };
    const audioFilesOf = (world: ReturnType<typeof buildStore>) => (
        fs.existsSync(world.audioDirectory) ? fs.readdirSync(world.audioDirectory).sort() : []
    );

    it('音轨：写入后查得到、读回带 mimeType，文件落在交给它的目录里', async () => {
        const world = buildStore(root);

        expect(await world.store.hasAudioCacheEntry('song:1')).toBe(false);
        await world.store.writeAudioCacheEntry('song:1', Buffer.from('audio-bytes'), 'audio/flac', 0);
        await world.store.writeAudioCacheEntry('song:2', new TextEncoder().encode('as-uint8'), 'audio/ogg', 0);
        await world.store.writeAudioCacheEntry('song:3', new TextEncoder().encode('as-arraybuffer').buffer, 'audio/mp4', 0);

        expect(await world.store.hasAudioCacheEntry('song:1')).toBe(true);
        expect(await world.store.readAudioCacheEntry('song:1')).toEqual({ found: true, data: Buffer.from('audio-bytes'), mimeType: 'audio/flac' });
        expect(await world.store.readAudioCacheEntry('song:2')).toMatchObject({ found: true, data: Buffer.from('as-uint8'), mimeType: 'audio/ogg' });
        expect(await world.store.readAudioCacheEntry('song:3')).toMatchObject({ found: true, data: Buffer.from('as-arraybuffer'), mimeType: 'audio/mp4' });
        expect(fs.readdirSync(root)).toEqual(['audio']);
        expect(JSON.parse(fs.readFileSync(world.audioPaths('song:1').metaPath, 'utf-8'))).toEqual({
            cacheKey: 'song:1',
            mimeType: 'audio/flac',
            size: 11,
            updatedAt: expect.any(Number),
        });
    });

    it('没写 mimeType 时记成 audio/mpeg；meta.json 坏了或对不上时读回也退回 audio/mpeg', async () => {
        const world = buildStore(root);
        await world.store.writeAudioCacheEntry('default', Buffer.from('x'), undefined, 0);
        expect(await world.store.readAudioCacheEntry('default')).toMatchObject({ found: true, mimeType: 'audio/mpeg' });

        await world.store.writeAudioCacheEntry('broken', Buffer.from('x'), 'audio/flac', 0);
        const metaPath = world.audioPaths('broken').metaPath;
        for (const rawMeta of ['{not json', 'null', '[]', '{"mimeType":"   "}', '{"mimeType":42}']) {
            fs.writeFileSync(metaPath, rawMeta, 'utf-8');
            expect(await world.store.readAudioCacheEntry('broken'), rawMeta).toMatchObject({ found: true, mimeType: 'audio/mpeg' });
        }
        fs.writeFileSync(metaPath, '{"mimeType":"audio/ogg"}', 'utf-8');
        expect(await world.store.readAudioCacheEntry('broken')).toMatchObject({ found: true, mimeType: 'audio/ogg' });
    });

    it('数据文件不在就是未命中，meta.json 还留着也不算', async () => {
        const world = buildStore(root);
        await world.store.writeAudioCacheEntry('gone', Buffer.from('x'), 'audio/flac', 0);
        fs.rmSync(world.audioPaths('gone').dataPath);

        expect(await world.store.hasAudioCacheEntry('gone')).toBe(false);
        expect(await world.store.readAudioCacheEntry('gone')).toEqual({ found: false, data: null, mimeType: null });
        expect(await world.store.hasAudioCacheEntry('never-written')).toBe(false);
    });

    it('读回时把数据文件的 mtime 标成现在：淘汰按最后播放算，而不是按第一次下载', async () => {
        const world = buildStore(root);
        await writeSong(world, 'replayed', 16, 1);
        const { dataPath } = world.audioPaths('replayed');
        const before = fs.statSync(dataPath).mtimeMs;
        expect(before).toBe(1000);

        expect(await world.store.readAudioCacheEntry('replayed')).toMatchObject({ found: true });
        // 标记是读完顺带做的，不等它落盘；等它一会儿再看。
        for (let i = 0; i < 100 && fs.statSync(dataPath).mtimeMs === before; i++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(fs.statSync(dataPath).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
        expect(await world.store.readAudioCacheEntry('replayed')).toMatchObject({ found: true });
    });

    it('LRU：超出上限时按 mtimeMs 从最久没播的淘汰，淘汰到装得下为止，连 meta.json 一起删', async () => {
        const world = buildStore(root);
        await writeSong(world, 'oldest', 1000, 1);
        await writeSong(world, 'middle', 1000, 2);
        await writeSong(world, 'newest', 1000, 3);

        const listed = await world.store.listAudioCacheEntries();
        expect(listed.map(entry => entry.name).sort()).toEqual([
            `${fileBaseOf('oldest')}.bin`, `${fileBaseOf('middle')}.bin`, `${fileBaseOf('newest')}.bin`,
        ].sort());
        for (const entry of listed) {
            expect(entry).toEqual({ name: entry.name, size: 1000, usedAt: fs.statSync(path.join(world.audioDirectory, entry.name)).mtimeMs });
        }
        expect((await world.store.listAudioCacheEntries()).find(entry => entry.name === `${fileBaseOf('oldest')}.bin`)?.usedAt).toBe(1000);

        await world.store.pruneMediaCache(2500);
        expect(audioFilesOf(world)).toEqual(keptFiles('middle', 'newest'));

        await world.store.pruneMediaCache(1500);
        expect(audioFilesOf(world)).toEqual(keptFiles('newest'));
    });

    it('上限是 0（不设上限）或还装得下时一条都不淘汰', async () => {
        const world = buildStore(root);
        await writeSong(world, 'oldest', 1000, 1);
        await writeSong(world, 'newest', 1000, 2);

        await world.store.pruneMediaCache(0);
        await world.store.pruneMediaCache(2000);
        await world.store.writeAudioCacheEntry('third', Buffer.alloc(1000), 'audio/mpeg', 0);
        expect((await world.store.getAudioCacheStats()).count).toBe(3);
    });

    it('LRU：正在播的和点名的转码项不淘汰，它们占的字节从上限里扣掉', async () => {
        const world = buildStore(root, {
            transcode: [{ name: 'old.bin', size: 500, usedAt: 500 }, { name: 'pinned.bin', size: 500, usedAt: 2500 }],
            pinned: ['pinned.bin'],
        });
        await writeSong(world, 'oldest', 1000, 1000);
        await writeSong(world, 'middle', 1000, 2000);
        await writeSong(world, 'newest', 1000, 3000);

        // 上限 3000：受保护的 500 + 点名的 400 占掉 900，剩下 2100，淘汰 500 的旧转码和最老的一首先够。
        await world.store.pruneMediaCache(3000, { cacheKey: 'streaming', size: 400 });
        expect(world.transcode.removed).toEqual(['old.bin']);
        expect(audioFilesOf(world)).toEqual(keptFiles('middle', 'newest'));

        // 上限比受保护的还小：其余的全部让位，受保护的照旧留着。
        await world.store.pruneMediaCache(400, { cacheKey: 'streaming', size: 400 });
        expect(world.transcode.removed).toEqual(['old.bin']);
        expect(audioFilesOf(world)).toEqual([]);
        expect(world.transcode.entries.map(entry => entry.name)).toEqual(['pinned.bin']);
    });

    it('统计把原始音频、转码和音源模组自留的缓存算作一份', async () => {
        const world = buildStore(root, {
            transcode: [{ name: 't1.bin', size: 500, usedAt: 1 }, { name: 't2.bin', size: 200, usedAt: 2 }],
            sources: [
                { modId: 'spotify', id: 'abc:160', size: 50, usedAt: 3 },
                // 缺尺寸的条目删不掉，不计入。
                { modId: 'netease', id: 'no-size', size: Number.NaN, usedAt: 0 },
            ],
        });
        await writeSong(world, 'a', 1000, 1);
        await writeSong(world, 'b', 300, 2);

        expect(await world.store.getAudioCacheStats()).toEqual({ size: 2050, count: 5 });
        expect(await world.store.getAudioCacheUsageBytes()).toBe(2050);
        expect((await world.store.listMediaCacheEntries()).map(entry => entry.name).sort()).toEqual([
            `audio:${fileBaseOf('a')}.bin`, `audio:${fileBaseOf('b')}.bin`, 'mod:spotify:abc:160', 'transcode:t1.bin', 'transcode:t2.bin',
        ].sort());
    });

    it('淘汰落到三类上：转码经转码服务删，音源模组的经它的 modId 和条目 id 删', async () => {
        const world = buildStore(root, {
            transcode: [{ name: 't1.bin', size: 1000, usedAt: 1000 }],
            sources: [{ modId: 'netease', id: 'e1', size: 1000, usedAt: 2000 }],
        });
        await writeSong(world, 'a', 1000, 3000);

        await world.store.pruneMediaCache(2500);
        expect(world.transcode.removed).toEqual(['t1.bin']);
        expect(world.sources.removed).toEqual([]);

        await world.store.pruneMediaCache(1500);
        expect(world.sources.removed).toEqual([['netease', 'e1']]);
        expect(audioFilesOf(world)).toEqual([`${fileBaseOf('a')}.bin`, `${fileBaseOf('a')}.json`]);
    });

    it('目录还没建、读不出时统计是 0，不抛', async () => {
        const world = buildStore(root);

        expect(await world.store.getAudioCacheStats()).toEqual({ size: 0, count: 0 });
        expect(await world.store.getAudioCacheUsageBytes()).toBe(0);
        expect(await world.store.listAudioCacheEntries()).toEqual([]);
        await world.store.removeAudioCacheEntry('../outside');
        expect(fs.readdirSync(root)).toEqual([]);
    });

    it('clearAudioCacheDirectory：音频缓存目录整个删掉，转码和音源模组的缓存一并清空', async () => {
        const world = buildStore(root, { transcode: [{ name: 't1.bin', size: 1, usedAt: 1 }], sources: [{ modId: 'netease', id: 'e1', size: 1, usedAt: 1 }] });
        await writeSong(world, 'a', 100, 1);
        await writeSong(world, 'b', 100, 2);
        await world.store.writeCoverCacheEntry('cover', Buffer.from('cover'), 'image/jpeg');

        await world.store.clearAudioCacheDirectory();

        expect(fs.existsSync(world.audioDirectory)).toBe(false);
        expect(world.transcode.cleared).toBe(1);
        expect(world.sources.cleared).toBe(1);
        expect(await world.store.getAudioCacheStats()).toEqual({ size: 0, count: 0 });
        // 封面缓存是另一份，不动。
        expect(fs.existsSync(world.coverPaths('cover').dataPath)).toBe(true);
    });

    it('清空时转码那份失败了：记一条日志，不抛给调用方，目录照删', async () => {
        const world = buildStore(root);
        world.transcode.failToClear = true;
        await writeSong(world, 'a', 100, 1);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        await world.store.clearAudioCacheDirectory();

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toBe('[AudioCache] Failed to clear cache directory');
        expect(warn.mock.calls[0]?.[1]).toBeInstanceOf(Error);
        // 删目录和那两份清理是一起开始的，不因其中一份失败而停：等它删完。
        for (let i = 0; i < 100 && fs.existsSync(world.audioDirectory); i++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(fs.existsSync(world.audioDirectory)).toBe(false);
    });

    it('封面：写入、读回、删除，用量只数 .bin', async () => {
        const world = buildStore(root);
        expect(await world.store.getCoverCacheUsageBytes()).toBe(0);
        expect(await world.store.readCoverCacheEntry('cover')).toEqual({ found: false, data: null, mimeType: null });

        await world.store.writeCoverCacheEntry('cover', Buffer.from('cover-bytes'), 'image/webp');
        await world.store.writeCoverCacheEntry('thumb', new TextEncoder().encode('12345'), 'image/jpeg');

        expect(await world.store.readCoverCacheEntry('cover')).toEqual({ found: true, data: Buffer.from('cover-bytes'), mimeType: 'image/webp' });
        expect(await world.store.getCoverCacheUsageBytes()).toBe(16);
        expect(fs.readdirSync(world.coverDirectory).sort()).toEqual(keptFiles('cover', 'thumb'));

        await world.store.removeCoverCacheEntry('cover');
        expect(await world.store.readCoverCacheEntry('cover')).toEqual({ found: false, data: null, mimeType: null });
        expect(await world.store.getCoverCacheUsageBytes()).toBe(5);
        await world.store.removeCoverCacheEntry('never-written');
    });

    it('封面：空数据和非图片一律不收，收下的必须带 image/ 的 mimeType', async () => {
        const world = buildStore(root);

        await expect(world.store.writeCoverCacheEntry('empty', Buffer.alloc(0), 'image/png')).rejects.toThrow('empty cover payload');
        await expect(world.store.writeCoverCacheEntry('html', Buffer.from('x'), 'text/html')).rejects.toThrow('only accepts image payloads');
        await expect(world.store.writeCoverCacheEntry('none', Buffer.from('x'))).rejects.toThrow('only accepts image payloads');
        expect(fs.existsSync(world.coverDirectory) ? fs.readdirSync(world.coverDirectory) : []).toEqual([]);
    });

    it('封面：数据是空的，或 meta.json 对不上，读回算未命中并把两份文件都删掉', async () => {
        const world = buildStore(root);
        await world.store.writeCoverCacheEntry('cover', Buffer.from('cover-bytes'), 'image/webp');
        const { dataPath, metaPath } = world.coverPaths('cover');
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));

        const rewriteMeta = (patch: Record<string, unknown>) => fs.writeFileSync(metaPath, JSON.stringify({ ...meta, ...patch }), 'utf-8');
        for (const patch of [{ size: 999 }, { mimeType: 'text/html' }, { cacheKey: 'another' }, { mimeType: undefined }]) {
            rewriteMeta(patch);
            expect(await world.store.readCoverCacheEntry('cover'), JSON.stringify(patch)).toEqual({ found: false, data: null, mimeType: null });
            expect(fs.existsSync(dataPath), JSON.stringify(patch)).toBe(false);
            expect(fs.existsSync(metaPath), JSON.stringify(patch)).toBe(false);
            await world.store.writeCoverCacheEntry('cover', Buffer.from('cover-bytes'), 'image/webp');
        }

        fs.writeFileSync(metaPath, '{not json', 'utf-8');
        expect(await world.store.readCoverCacheEntry('cover')).toEqual({ found: false, data: null, mimeType: null });
        expect(fs.existsSync(dataPath)).toBe(false);

        await world.store.writeCoverCacheEntry('cover', Buffer.from('cover-bytes'), 'image/webp');
        fs.writeFileSync(dataPath, '');
        expect(await world.store.readCoverCacheEntry('cover')).toEqual({ found: false, data: null, mimeType: null });
        expect(fs.existsSync(metaPath)).toBe(false);
    });

    it('clearCoverCacheDirectory：封面缓存目录删掉，音频缓存不动', async () => {
        const world = buildStore(root);
        await writeSong(world, 'a', 100, 1);
        await world.store.writeCoverCacheEntry('cover', Buffer.from('cover'), 'image/jpeg');

        await world.store.clearCoverCacheDirectory();

        expect(fs.existsSync(world.coverDirectory)).toBe(false);
        expect(await world.store.getCoverCacheUsageBytes()).toBe(0);
        expect((await world.store.getAudioCacheStats()).count).toBe(1);
        await world.store.clearCoverCacheDirectory();
    });

    it('给音源模组用的两个入口：主窗口报过上限之前不动它，报过之后按报的上限清理', async () => {
        const world = buildStore(root);
        await writeSong(world, 'oldest', 1000, 1);
        await writeSong(world, 'middle', 1000, 2);
        await writeSong(world, 'newest', 1000, 3);

        expect(world.store.pruneMediaCacheForSource()).toBeUndefined();
        expect((await world.store.getAudioCacheStats()).count).toBe(3);

        await world.store.pruneMediaCacheForSource(2500);
        expect(audioFilesOf(world)).toEqual(keptFiles('middle', 'newest'));

        world.store.noteMediaCacheLimit(1500);
        world.store.noteMediaCacheLimit('not a number');
        await world.store.pruneMediaCacheForSource();
        expect(audioFilesOf(world)).toEqual(keptFiles('newest'));
    });
});

describe('main.cjs 接线', () => {
    const mainCjs = fs.readFileSync(path.resolve(__dirname, '../../../electron/main.cjs'), 'utf8');
    // 提示词现在由 AI 的 IPC 取用（Wave 4G：generate-theme 等随 electron/ai/aiIpc.cjs 搬走），main.cjs 只拿那边的宿主。
    const aiIpcCjs = fs.readFileSync(path.resolve(__dirname, '../../../electron/ai/aiIpc.cjs'), 'utf8');
    const storeCjs = fs.readFileSync(path.resolve(__dirname, '../../../electron/mediaCacheStore.cjs'), 'utf8');
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'folia-main-wiring-'));
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    /** `const { a, b } = …` 里取用的名字。 */
    const namesTaken = (source: string, pattern: RegExp): string[] => (
        source.match(pattern)?.[1] ?? ''
    ).split(',').map((name) => name.trim()).filter(Boolean);

    it('main.cjs 取用的名字都是两个模块和 store 真有的', () => {
        const promptNames = namesTaken(aiIpcCjs, /const \{([^}]*)\} = require\('\.\.\/themePrompt\.cjs'\);/);
        const storeNames = namesTaken(mainCjs, /const \{([^}]*)\} = createMediaCacheStore\(/);
        expect(promptNames).not.toHaveLength(0);
        expect(storeNames).not.toHaveLength(0);
        for (const name of promptNames) expect(themePrompt, name).toHaveProperty(name);
        expect(namesTaken(mainCjs, /const \{([^}]*)\} = require\('\.\/ai\/aiIpc\.cjs'\);/)).toEqual(['createAiHost']);
        expect(namesTaken(mainCjs, /const \{([^}]*)\} = require\('\.\/mediaCacheStore\.cjs'\);/)).toEqual(['createMediaCacheStore']);
        const store = buildStore(root).store as unknown as Record<string, unknown>;
        for (const name of storeNames) expect(store, name).toHaveProperty(name);
    });

    it('store 要的依赖，main.cjs 按同一个名字逐项交齐，不多不少，并且先于转码服务装配', () => {
        const wanted = [...(storeCjs.match(/const createMediaCacheStore = \(\{([\s\S]*?)\n\}\) => \{/)?.[1] ?? '').matchAll(/^ {4}([A-Za-z]+),$/gm)]
            .map((match) => match[1]);
        // 装配那一段里每个键：注释行不算，键后面的函数体（从第一个括号起）不算。
        const given = (mainCjs.match(/= createMediaCacheStore\(\{([\s\S]*?)\n\}\);/)?.[1] ?? '')
            .split('\n')
            .filter((line) => !/^\s*\/\//.test(line))
            .flatMap((line) => line.replace(/\(.*$/, '').split(','))
            .map((entry) => entry.trim().replace(/:$/, ''))
            .filter(Boolean);

        expect(wanted.length).toBeGreaterThan(0);
        expect([...given].sort()).toEqual([...wanted].sort());
        expect(mainCjs.indexOf('= createMediaCacheStore({')).toBeLessThan(mainCjs.indexOf('const transcodeService = createTranscodeService({'));
    });

    it('提示词和媒体缓存从两个模块取用，main.cjs 里不再有内联的那份', () => {
        expect(aiIpcCjs).toContain("require('../themePrompt.cjs')");
        expect(mainCjs).not.toContain('themePrompt.cjs');
        expect(mainCjs).toContain("require('./ai/aiIpc.cjs')");
        expect(mainCjs).toContain("require('./mediaCacheStore.cjs')");
        for (const name of ['getGeminiResponseSchema', 'buildThemeSystemPrompt', 'buildThemeSourcePrompt']) {
            expect(mainCjs, name).not.toMatch(new RegExp(`^function ${name}\\(`, 'm'));
            expect(aiIpcCjs, name).not.toMatch(new RegExp(`^function ${name}\\(`, 'm'));
        }
        for (const name of ['writeAudioCacheEntry', 'pruneMediaCache', 'readAudioCacheEntry', 'writeCoverCacheEntry', 'readCoverCacheEntry']) {
            expect(mainCjs, name).not.toMatch(new RegExp(`^async function ${name}\\(`, 'm'));
        }
    });

    it('转码服务每写完一份缓存，仍按整份媒体预算清理', () => {
        expect(mainCjs).toMatch(/createTranscodeService\(\{[^}]*onCacheWrite: pruneMediaCache,/);
    });

    it('缓存相关的 IPC 通道还接在同名的函数上', () => {
        const routes: Array<[string, string]> = [
            ['get-audio-cache', 'readAudioCacheEntry('],
            ['has-audio-cache', 'hasAudioCacheEntry('],
            ['save-audio-cache', 'writeAudioCacheEntry('],
            ['set-media-cache-limit', 'noteMediaCacheLimit('],
            ['get-audio-cache-usage', 'getAudioCacheUsageBytes('],
            ['get-audio-cache-stats', 'getAudioCacheStats('],
            ['clear-audio-cache', 'clearAudioCacheDirectory('],
            ['get-cover-cache', 'readCoverCacheEntry('],
            ['save-cover-cache', 'writeCoverCacheEntry('],
            ['remove-cover-cache', 'removeCoverCacheEntry('],
            ['get-cover-cache-usage', 'getCoverCacheUsageBytes('],
            ['clear-cover-cache', 'clearCoverCacheDirectory('],
        ];
        for (const [channel, call] of routes) {
            const handler = mainCjs.match(new RegExp(`ipcMain\\.handle\\('${channel}',[\\s\\S]*?\\n\\}\\);`))?.[0] ?? '';
            expect(handler, channel).toContain(call);
        }
        expect(mainCjs).toContain('requestCachePrune: (limitBytes) => pruneMediaCacheForSource(limitBytes),');
    });
});
