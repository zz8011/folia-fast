// electron/mediaCacheStore.cjs
// 媒体缓存的落盘与预算清理：原始音频和封面在各自的缓存目录里读写删；转码文件和音源模组自留的缓存经宿主交进来的入口，与它们算同一份预算。从 main.cjs 拆出，行为不变。
'use strict';

/**
 * 这个文件自己不 require 任何东西：宿主（main.cjs）把用到的都交进来，其中音源模组系统到 app ready 才建，
 * 所以和它有关的三项是每次调用时才去取的函数。
 */
const createMediaCacheStore = ({
    // 文件系统，以及两类缓存落在哪：各自的目录，一份缓存的数据文件和元数据文件的路径。
    fs,
    path,
    getAudioCacheDirectory,
    getAudioCachePaths,
    getCoverCacheDirectory,
    getCoverCachePaths,
    // 转码服务的缓存：转码文件和原始音频共用一份预算。
    getTranscodeCacheEntries,
    getPinnedTranscodeCacheKeys,
    removeTranscodeCacheEntry,
    clearTranscodeCache,
    // 音源模组自留的缓存（api.cache），同一份预算里的第三类文件。
    getSourceCacheEntries,
    removeSourceCacheEntry,
    clearSourceCaches,
    // audioCachePrune.cjs 的纯函数：上限怎么换算、该淘汰谁。
    createSourcePruneLimit,
    resolveCacheLimit,
    selectEvictions,
    sourceCacheEntries,
    sourceCacheEntryOf,
}) => {
    const fsp = fs.promises;

    async function ensureAudioCacheDirectory() {
        await fsp.mkdir(getAudioCacheDirectory(), { recursive: true });
    }

    async function hasAudioCacheEntry(cacheKey) {
        const { dataPath } = getAudioCachePaths(cacheKey);

        try {
            await fsp.access(dataPath, fs.constants.F_OK);
            return true;
        } catch {
            return false;
        }
    }

    async function readAudioCacheEntry(cacheKey) {
        const { dataPath, metaPath } = getAudioCachePaths(cacheKey);

        try {
            const [dataBuffer, rawMeta] = await Promise.all([
                fsp.readFile(dataPath),
                fsp.readFile(metaPath, 'utf-8').catch(() => null),
            ]);

            // Mark it as recently used, so pruning evicts by last play rather than by first download.
            // Access time would say this without a write, but Windows ships with atime updates off, so
            // the only field that survives a round trip is the one we set ourselves.
            const now = new Date();
            fsp.utimes(dataPath, now, now).catch(() => {});

            let mimeType = 'audio/mpeg';
            if (rawMeta) {
                try {
                    const parsedMeta = JSON.parse(rawMeta);
                    if (typeof parsedMeta.mimeType === 'string' && parsedMeta.mimeType.trim()) {
                        mimeType = parsedMeta.mimeType;
                    }
                } catch {
                    // Ignore malformed metadata and keep the default content type.
                }
            }

            return {
                found: true,
                data: dataBuffer,
                mimeType,
            };
        } catch {
            return {
                found: false,
                data: null,
                mimeType: null,
            };
        }
    }

    /**
      * Lists original cached files for shared pruning and storage statistics.
      */
    async function listAudioCacheEntries() {
        const audioDirectory = getAudioCacheDirectory();
        try {
            const names = (await fsp.readdir(audioDirectory)).filter((name) => name.endsWith('.bin'));
            return Promise.all(names.map(async (name) => {
                const stat = await fsp.stat(path.join(audioDirectory, name));
                return { name, size: stat.size, usedAt: stat.mtimeMs };
            }));
        } catch {
            return [];
        }
    }

    async function removeAudioCacheEntry(name) {
        if (!/^[a-zA-Z0-9_-]+\.bin$/.test(String(name || ''))) return;
        const base = path.join(getAudioCacheDirectory(), name.replace(/\.bin$/, ''));
        await Promise.allSettled([
            fsp.rm(`${base}.bin`, { force: true }),
            fsp.rm(`${base}.json`, { force: true }),
        ]);
    }

    /** Every file the media-cache budget counts: original audio, transcodes, and source mods' own. */
    async function listMediaCacheEntries() {
        const [audioEntries, transcodeEntries, sourceEntries] = await Promise.all([
            listAudioCacheEntries(),
            getTranscodeCacheEntries(),
            // What the running source mods keep in caches of their own (api.cache.provideEntries): one budget with the rest.
            getSourceCacheEntries(),
        ]);
        return [
            ...audioEntries.map(entry => ({ ...entry, name: `audio:${entry.name}` })),
            ...transcodeEntries.map(entry => ({ ...entry, name: `transcode:${entry.name}` })),
            ...sourceCacheEntries(sourceEntries),
        ];
    }

    /*
      * The media cache limit the main window last named, and a source mod's api.cache.requestPrune(limitBytes?) against it
      * (audioCachePrune.cjs createSourcePruneLimit: until the window has named one, a request without a limit is left alone).
      */
    const sourcePruneLimit = createSourcePruneLimit((limitBytes) => pruneMediaCache(limitBytes));
    const noteMediaCacheLimit = sourcePruneLimit.note;
    const pruneMediaCacheForSource = sourcePruneLimit.pruneForSource;

    /** Prunes original and transcoded audio and source mods' caches as one media-cache budget. */
    async function pruneMediaCache(limitBytes, protectedTranscodeEntry = null) {
        const resolvedLimit = resolveCacheLimit(limitBytes);
        if (resolvedLimit === Infinity) return;

        try {
            let entries = await listMediaCacheEntries();
            // Entries the renderer is streaming are unevictable but still spend the budget: a fully
            // buffered media element stops touching its file, so LRU alone would drop it mid-playback.
            const protectedNames = new Set(getPinnedTranscodeCacheKeys().map(key => `transcode:${key}`));
            if (protectedTranscodeEntry) protectedNames.add(`transcode:${protectedTranscodeEntry.cacheKey}`);
            const protectedEntries = entries.filter(entry => protectedNames.has(entry.name));
            let protectedBytes = protectedEntries.reduce((total, entry) => total + entry.size, 0);
            if (protectedTranscodeEntry && !protectedEntries.some(entry => entry.name === `transcode:${protectedTranscodeEntry.cacheKey}`)) {
                protectedBytes += protectedTranscodeEntry.size;
            }
            entries = entries.filter(entry => !protectedNames.has(entry.name));
            const effectiveLimit = protectedBytes > 0 ? Math.max(1, resolvedLimit - protectedBytes) : resolvedLimit;

            for (const name of selectEvictions(entries, effectiveLimit)) {
                if (name.startsWith('audio:')) await removeAudioCacheEntry(name.slice('audio:'.length));
                else if (name.startsWith('transcode:')) await removeTranscodeCacheEntry(name.slice('transcode:'.length));
                else {
                    const sourceEntry = sourceCacheEntryOf(name);
                    if (sourceEntry) await removeSourceCacheEntry(sourceEntry.modId, sourceEntry.id);
                }
            }
        } catch (error) {
            console.warn('[AudioCache] Failed to prune media cache directories', error);
        }
    }

    async function writeAudioCacheEntry(cacheKey, data, mimeType, limitBytes) {
        const { dataPath, metaPath } = getAudioCachePaths(cacheKey);
        await ensureAudioCacheDirectory();

        const buffer = Buffer.isBuffer(data)
            ? data
            : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);

        await Promise.all([
            fsp.writeFile(dataPath, buffer),
            fsp.writeFile(metaPath, JSON.stringify({
                cacheKey,
                mimeType: mimeType || 'audio/mpeg',
                size: buffer.byteLength,
                updatedAt: Date.now(),
            }), 'utf-8'),
        ]);

        await pruneMediaCache(limitBytes);
    }

    async function getAudioCacheUsageBytes() {
        try {
            return (await listMediaCacheEntries()).reduce((total, entry) => total + entry.size, 0);
        } catch {
            return 0;
        }
    }

    async function getAudioCacheStats() {
        try {
            const entries = await listMediaCacheEntries();

            return {
                size: entries.reduce((total, entry) => total + entry.size, 0),
                count: entries.length,
            };
        } catch {
            return {
                size: 0,
                count: 0,
            };
        }
    }

    async function clearAudioCacheDirectory() {
        try {
            await Promise.all([
                fsp.rm(getAudioCacheDirectory(), { recursive: true, force: true }),
                clearTranscodeCache(),
                clearSourceCaches(),
            ]);
        } catch (error) {
            console.warn('[AudioCache] Failed to clear cache directory', error);
        }
    }

    async function ensureCoverCacheDirectory() {
        await fsp.mkdir(getCoverCacheDirectory(), { recursive: true });
    }

    async function readCoverCacheEntry(cacheKey) {
        const { dataPath, metaPath } = getCoverCachePaths(cacheKey);
        try {
            const [dataBuffer, rawMeta] = await Promise.all([
                fsp.readFile(dataPath),
                fsp.readFile(metaPath, 'utf-8').catch(() => null),
            ]);
            if (dataBuffer.byteLength === 0) {
                await Promise.allSettled([fsp.rm(dataPath, { force: true }), fsp.rm(metaPath, { force: true })]);
                return { found: false, data: null, mimeType: null };
            }
            try {
                const parsedMeta = rawMeta ? JSON.parse(rawMeta) : null;
                const validMeta = parsedMeta
                    && parsedMeta.cacheKey === cacheKey
                    && typeof parsedMeta.mimeType === 'string'
                    && parsedMeta.mimeType.startsWith('image/')
                    && parsedMeta.size === dataBuffer.byteLength;
                if (!validMeta) throw new Error('Invalid cover cache metadata');
                return { found: true, data: dataBuffer, mimeType: parsedMeta.mimeType };
            } catch {
                await Promise.allSettled([fsp.rm(dataPath, { force: true }), fsp.rm(metaPath, { force: true })]);
                return { found: false, data: null, mimeType: null };
            }
        } catch {
            return { found: false, data: null, mimeType: null };
        }
    }

    async function writeCoverCacheEntry(cacheKey, data, mimeType) {
        const { dataPath, metaPath } = getCoverCachePaths(cacheKey);
        await ensureCoverCacheDirectory();
        const buffer = Buffer.isBuffer(data)
            ? data
            : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
        if (buffer.byteLength === 0) throw new Error('Cannot persist an empty cover payload');
        if (typeof mimeType !== 'string' || !mimeType.startsWith('image/')) {
            throw new Error('Cover cache only accepts image payloads');
        }
        await Promise.all([
            fsp.writeFile(dataPath, buffer),
            fsp.writeFile(metaPath, JSON.stringify({
                cacheKey,
                mimeType: mimeType || 'application/octet-stream',
                size: buffer.byteLength,
                updatedAt: Date.now(),
            }), 'utf-8'),
        ]);
    }

    async function removeCoverCacheEntry(cacheKey) {
        const { dataPath, metaPath } = getCoverCachePaths(cacheKey);
        await Promise.allSettled([fsp.rm(dataPath, { force: true }), fsp.rm(metaPath, { force: true })]);
    }

    async function getCoverCacheUsageBytes() {
        try {
            const entries = await fsp.readdir(getCoverCacheDirectory(), { withFileTypes: true });
            let total = 0;
            for (const entry of entries) {
                if (!entry.isFile() || !entry.name.endsWith('.bin')) continue;
                total += (await fsp.stat(path.join(getCoverCacheDirectory(), entry.name))).size;
            }
            return total;
        } catch {
            return 0;
        }
    }

    async function clearCoverCacheDirectory() {
        try {
            await fsp.rm(getCoverCacheDirectory(), { recursive: true, force: true });
        } catch (error) {
            console.warn('[CoverCache] Failed to clear cache directory', error);
        }
    }

    return {
        ensureAudioCacheDirectory,
        hasAudioCacheEntry,
        readAudioCacheEntry,
        listAudioCacheEntries,
        removeAudioCacheEntry,
        listMediaCacheEntries,
        noteMediaCacheLimit,
        pruneMediaCacheForSource,
        pruneMediaCache,
        writeAudioCacheEntry,
        getAudioCacheUsageBytes,
        getAudioCacheStats,
        clearAudioCacheDirectory,
        ensureCoverCacheDirectory,
        readCoverCacheEntry,
        writeCoverCacheEntry,
        removeCoverCacheEntry,
        getCoverCacheUsageBytes,
        clearCoverCacheDirectory,
    };
};

module.exports = { createMediaCacheStore };
