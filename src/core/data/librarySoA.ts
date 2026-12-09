// src/core/data/librarySoA.ts
// SoA 列存曲库：位掩码过滤、几何扩容、紧凑字符串表与中英双语倒排 BM25 索引。零第三方依赖。
import { FoliaContractError, checkSafeKeys, type FoliaErrorCode } from '../kernel/index.ts';

const UINT32_MAX = 0xffffffff;
const FLOAT32_MAX = 3.4028234663852886e38;
const MAX_STRING_BYTES = 4096;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const ASCII_TOKEN_PATTERN = /[a-z0-9]+/g;

/** 紧凑字符串表：单条拼接缓冲 + 偏移表，避免每行一个散落字符串对象。 */
export class CompactStringTable {
    private buf = '';
    private offsets: number[] = [0];

    get size(): number {
        return this.offsets.length - 1;
    }

    append(text: string): void {
        this.buf += text;
        this.offsets.push(this.buf.length);
    }

    get(row: number): string {
        return this.buf.slice(this.offsets[row], this.offsets[row + 1]);
    }
}

function fail(field: string, message: string, fixExample: string, code: FoliaErrorCode = 'INVALID_ARGUMENT'): never {
    throw new FoliaContractError({ code, field, message, fixExample });
}

function assertUint32(value: unknown, field: string): asserts value is number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
        fail(field, `${field} must be an integer in [0, 4294967295]`, `{ "${field}": 1 }`);
    }
}

function assertFloat(value: unknown, field: string, min: number, max: number): asserts value is number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        fail(field, `${field} must be a finite number in [${min}, ${max}]`, `{ "${field}": 120 }`);
    }
}

function assertPositive(value: unknown, field: string, max: number): asserts value is number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max) {
        fail(field, `${field} must be a finite number in (0, ${max}]`, `{ "${field}": 120 }`);
    }
}

function assertString(value: unknown, field: string, allowEmpty: boolean): asserts value is string {
    if (typeof value !== 'string' || (!allowEmpty && value.trim().length === 0)) {
        fail(field, `${field} must be ${allowEmpty ? 'a string' : 'a non-blank string'}`, `{ "${field}": "text" }`);
    }
    if (new TextEncoder().encode(value).byteLength > MAX_STRING_BYTES) {
        throw new FoliaContractError({
            code: 'PAYLOAD_TOO_LARGE',
            field,
            message: `${field} exceeds the ${MAX_STRING_BYTES} UTF-8 byte budget`,
            fixExample: 'Shorten the string.',
        });
    }
}

function isCjkCodePoint(cp: number): boolean {
    return (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff);
}

// 中英双语分词：ASCII 词元 + CJK 单字与相邻二元组，查询与建索引共用同一实现。
export function tokenizeText(text: string): string[] {
    const tokens: string[] = [];
    const lower = text.toLowerCase();
    const ascii = lower.match(ASCII_TOKEN_PATTERN);
    if (ascii !== null) tokens.push(...ascii);
    const chars = Array.from(lower);
    for (let i = 0; i < chars.length; i += 1) {
        const cp = chars[i].codePointAt(0) ?? 0;
        if (!isCjkCodePoint(cp)) continue;
        tokens.push(chars[i]);
        if (i + 1 < chars.length) {
            const nextCp = chars[i + 1].codePointAt(0) ?? 0;
            if (isCjkCodePoint(nextCp)) tokens.push(chars[i] + chars[i + 1]);
        }
    }
    return tokens;
}

export interface LibrarySoAOptions {
    capacity?: number;
}

export interface TrackInput {
    id: number;
    title: string;
    artist: string;
    album: string;
    durationSec: number;
    bpm: number;
    gainDb: number;
    tagMask?: number;
    addedAtSec: number;
}

export interface LibraryQuery {
    requiredMask?: number;
    excludedMask?: number;
    minBpm?: number;
    maxBpm?: number;
    minDurationSec?: number;
    maxDurationSec?: number;
    text?: string;
}

function optionalFloat(value: unknown, field: string): number | undefined {
    if (value === undefined) return undefined;
    assertFloat(value, field, 0, FLOAT32_MAX);
    return value;
}

function validateQuery(filter: unknown): asserts filter is LibraryQuery {
    if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) {
        fail('filter', 'filter must be a query object', 'query({ requiredMask: 0 })');
    }
    checkSafeKeys(filter);
    const q = filter as Record<string, unknown>;
    if (q.requiredMask !== undefined) assertUint32(q.requiredMask, 'requiredMask');
    if (q.excludedMask !== undefined) assertUint32(q.excludedMask, 'excludedMask');
    if (q.text !== undefined && typeof q.text !== 'string') {
        fail('text', 'text must be a string', 'query({ text: "love" })');
    }
    const minBpm = optionalFloat(q.minBpm, 'minBpm');
    const maxBpm = optionalFloat(q.maxBpm, 'maxBpm');
    if (minBpm !== undefined && maxBpm !== undefined && minBpm > maxBpm) {
        fail('minBpm', `minBpm must be <= maxBpm (${maxBpm})`, 'query({ minBpm: 90, maxBpm: 180 })');
    }
    const minDur = optionalFloat(q.minDurationSec, 'minDurationSec');
    const maxDur = optionalFloat(q.maxDurationSec, 'maxDurationSec');
    if (minDur !== undefined && maxDur !== undefined && minDur > maxDur) {
        fail('minDurationSec', `minDurationSec must be <= maxDurationSec (${maxDur})`, 'query({ minDurationSec: 120, maxDurationSec: 300 })');
    }
}

function grow<T extends Uint32Array | Float32Array | Float64Array>(src: T, next: number): T {
    const dst = new (src.constructor as new (size: number) => T)(next);
    dst.set(src);
    return dst;
}

export class LibrarySoA {
    ids: Uint32Array;
    durationsSec: Float32Array;
    bpms: Float32Array;
    gainsDb: Float32Array;
    tagMasks: Uint32Array;
    addedAtSec: Float64Array;
    titles: CompactStringTable;
    artists: CompactStringTable;
    albums: CompactStringTable;

    private sizeValue = 0;
    private idsSorted = true;
    private seenIds = new Set<number>();
    private capacity: number;
    private index: Map<string, Uint32Array> | null = null;
    private docLengths: Uint32Array | null = null;
    private avgDocLen = 0;
    private candRows: Uint32Array;
    private candScores: Float64Array;
    private seenEpoch: Uint32Array;
    private queryEpoch = 0;

    constructor(options: LibrarySoAOptions = {}) {
        const requested = options.capacity ?? 1024;
        if (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 0) {
            fail('capacity', 'capacity must be a non-negative integer', 'createLibrarySoA({ capacity: 1024 })');
        }
        this.capacity = Math.max(requested, 1);
        this.ids = new Uint32Array(this.capacity);
        this.durationsSec = new Float32Array(this.capacity);
        this.bpms = new Float32Array(this.capacity);
        this.gainsDb = new Float32Array(this.capacity);
        this.tagMasks = new Uint32Array(this.capacity);
        this.addedAtSec = new Float64Array(this.capacity);
        this.titles = new CompactStringTable();
        this.artists = new CompactStringTable();
        this.albums = new CompactStringTable();
        this.candRows = new Uint32Array(this.capacity);
        this.candScores = new Float64Array(this.capacity);
        this.seenEpoch = new Uint32Array(this.capacity);
    }

    get size(): number {
        return this.sizeValue;
    }

    addTrack(input: TrackInput): number {
        if (this.index !== null) {
            fail('index', 'Cannot add tracks after buildIndex; the inverted index would go stale', 'Call buildIndex() only after all addTrack() calls.', 'STATE_CONFLICT');
        }
        checkSafeKeys(input);
        assertUint32(input.id, 'id');
        if (this.seenIds.has(input.id)) fail('id', `id ${input.id} is already registered in this library`, 'Use a unique track id.', 'STATE_CONFLICT');
        assertString(input.title, 'title', false);
        assertString(input.artist, 'artist', true);
        assertString(input.album, 'album', true);
        assertFloat(input.durationSec, 'durationSec', 0, FLOAT32_MAX);
        assertPositive(input.bpm, 'bpm', FLOAT32_MAX);
        assertFloat(input.gainDb, 'gainDb', -FLOAT32_MAX, FLOAT32_MAX);
        assertUint32(input.tagMask ?? 0, 'tagMask');
        assertFloat(input.addedAtSec, 'addedAtSec', 0, Number.MAX_VALUE);

        this.ensureCapacity(this.sizeValue + 1);
        const row = this.sizeValue;
        if (row > 0 && input.id < this.ids[row - 1]) this.idsSorted = false;
        this.ids[row] = input.id;
        this.durationsSec[row] = input.durationSec;
        this.bpms[row] = input.bpm;
        this.gainsDb[row] = input.gainDb;
        this.tagMasks[row] = input.tagMask ?? 0;
        this.addedAtSec[row] = input.addedAtSec;
        this.titles.append(input.title);
        this.artists.append(input.artist);
        this.albums.append(input.album);
        this.seenIds.add(input.id);
        this.sizeValue += 1;
        return row;
    }

    buildIndex(): void {
        if (this.index !== null) return;
        const n = this.sizeValue;
        const docLengths = new Uint32Array(n);
        const accum = new Map<string, number[]>();
        let totalLen = 0;
        for (let row = 0; row < n; row += 1) {
            const doc = `${this.titles.get(row)} ${this.artists.get(row)} ${this.albums.get(row)}`;
            const tokens = tokenizeText(doc);
            docLengths[row] = tokens.length;
            totalLen += tokens.length;
            const tf = new Map<string, number>();
            for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
            for (const [token, count] of tf) {
                let list = accum.get(token);
                if (list === undefined) {
                    list = [];
                    accum.set(token, list);
                }
                list.push(row, count);
            }
        }
        this.docLengths = docLengths;
        this.avgDocLen = n === 0 ? 0 : totalLen / n;
        const index = new Map<string, Uint32Array>();
        for (const [token, list] of accum) index.set(token, Uint32Array.from(list));
        this.index = index;
    }

    // 过滤查询：文本走倒排候选，数值/位掩码走列扫描；结果按 id 升序。
    query(filter: LibraryQuery, out?: Uint32Array): Uint32Array {
        validateQuery(filter);
        const n = this.sizeValue;
        const required = filter.requiredMask ?? 0;
        const excluded = filter.excludedMask ?? 0;
        const minBpm = filter.minBpm ?? 0;
        const maxBpm = filter.maxBpm ?? Number.POSITIVE_INFINITY;
        const minDur = filter.minDurationSec ?? 0;
        const maxDur = filter.maxDurationSec ?? Number.POSITIVE_INFINITY;
        const text = typeof filter.text === 'string' && filter.text.trim() !== '' ? filter.text.trim() : null;

        const tagMasks = this.tagMasks;
        const bpms = this.bpms;
        const durationsSec = this.durationsSec;
        let count: number;
        if (text !== null) {
            const candCount = this.scoreCandidates(text);
            count = 0;
            for (let i = 0; i < candCount; i += 1) {
                const row = this.candRows[i];
                const mask = tagMasks[row];
                if (((mask & required) >>> 0) !== (required >>> 0)) continue;
                if ((mask & excluded) !== 0) continue;
                const bpm = bpms[row];
                if (bpm < minBpm || bpm > maxBpm) continue;
                const dur = durationsSec[row];
                if (dur < minDur || dur > maxDur) continue;
                this.candRows[count] = row;
                count += 1;
            }
        } else {
            // 纯位掩码列裁剪：无 bpm/duration 过滤时热循环只读 tagMasks，不碰 bpms/durationsSec。
            const rangeScan = filter.minBpm !== undefined || filter.maxBpm !== undefined || filter.minDurationSec !== undefined || filter.maxDurationSec !== undefined;
            count = 0;
            for (let row = 0; row < n; row += 1) {
                const mask = tagMasks[row];
                if (((mask & required) >>> 0) !== (required >>> 0)) continue;
                if ((mask & excluded) !== 0) continue;
                if (rangeScan) {
                    const bpm = bpms[row];
                    if (bpm < minBpm || bpm > maxBpm) continue;
                    const dur = durationsSec[row];
                    if (dur < minDur || dur > maxDur) continue;
                }
                this.candRows[count] = row;
                count += 1;
            }
        }

        if (out !== undefined && out.length < count) {
            fail('out', `out must have length >= ${count}`, `const out = new Uint32Array(${count})`);
        }
        const result = out ?? new Uint32Array(count);
        for (let i = 0; i < count; i += 1) result[i] = this.ids[this.candRows[i]];
        if (count > 1 && (text !== null || !this.idsSorted)) result.subarray(0, count).sort();
        return out !== undefined ? result.subarray(0, count) : result;
    }

    // 纯文本 BM25 排名检索：分数降序、平手按 id 升序。
    search(text: string, limit?: number): Uint32Array {
        assertString(text, 'text', false);
        if (limit !== undefined) assertUint32(limit, 'limit');
        const candCount = this.scoreCandidates(text);
        const ranked = this.candRows.subarray(0, candCount);
        ranked.sort((a, b) => {
            const sa = this.candScores[a];
            const sb = this.candScores[b];
            return sb - sa || this.ids[a] - this.ids[b];
        });
        const outCount = limit === undefined ? candCount : Math.min(limit, candCount);
        const result = new Uint32Array(outCount);
        for (let i = 0; i < outCount; i += 1) result[i] = this.ids[this.candRows[i]];
        return result;
    }

    private ensureCapacity(rows: number): void {
        if (rows <= this.capacity) return;
        let next = this.capacity;
        while (next < rows) next *= 2;
        this.capacity = next;
        this.ids = grow(this.ids, next);
        this.durationsSec = grow(this.durationsSec, next);
        this.bpms = grow(this.bpms, next);
        this.gainsDb = grow(this.gainsDb, next);
        this.tagMasks = grow(this.tagMasks, next);
        this.addedAtSec = grow(this.addedAtSec, next);
        this.candRows = grow(this.candRows, next);
        this.candScores = grow(this.candScores, next);
        this.seenEpoch = grow(this.seenEpoch, next);
    }

    private ensureIndex(): Map<string, Uint32Array> {
        if (this.index === null) this.buildIndex();
        const index = this.index;
        if (index === null) fail('index', 'Inverted index is unavailable after buildIndex', 'Call buildIndex() before text queries.', 'INTERNAL_INVARIANT');
        return index;
    }

    // BM25 打分并把候选行写入 candRows；epoch 标记去重，查询期 0 堆分配。
    private scoreCandidates(text: string): number {
        const index = this.ensureIndex();
        const docLengths = this.docLengths;
        if (docLengths === null) fail('docLengths', 'Document lengths are missing; buildIndex must run first', 'Call buildIndex() before text queries.', 'INTERNAL_INVARIANT');
        const n = this.sizeValue;
        this.queryEpoch += 1;
        if (this.queryEpoch > UINT32_MAX - 1) {
            this.seenEpoch.fill(0);
            this.queryEpoch = 1;
        }
        const epoch = this.queryEpoch;
        let candCount = 0;
        for (const token of tokenizeText(text)) {
            const postings = index.get(token);
            if (postings === undefined) continue;
            const df = postings.length >>> 1;
            const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
            for (let k = 0; k < postings.length; k += 2) {
                const row = postings[k];
                const tf = postings[k + 1];
                if (this.seenEpoch[row] !== epoch) {
                    this.seenEpoch[row] = epoch;
                    this.candRows[candCount] = row;
                    candCount += 1;
                    this.candScores[row] = 0;
                }
                const dl = docLengths[row];
                const denominator = tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / this.avgDocLen);
                this.candScores[row] += idf * ((tf * (BM25_K1 + 1)) / denominator);
            }
        }
        return candCount;
    }
}

export function createLibrarySoA(options: LibrarySoAOptions = {}): LibrarySoA {
    return new LibrarySoA(options);
}
