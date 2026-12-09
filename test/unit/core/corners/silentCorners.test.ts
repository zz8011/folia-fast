import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FoliaContractError, md5Hex } from '@/core/kernel';
import { getCachedCoverUrl, saveCoverBlob } from '@/services/coverCache';
import { getCachedSongCoverUrl } from '@/services/onlineMusic/resourceCache';
import { SentenceLayout } from '@/utils/lyrics/sentenceLayout';
import type { SongResult } from '@/types';

// 静默失败角落的对抗回归：MD5 保真、零 blueimp-md5、缓存回写降级、Stage 载荷安全与 AI 报错脱敏。

const require = createRequire(import.meta.url);
const stageApi = require('../../../../electron/stageApi.cjs');
const aiTextClient = require('../../../../electron/aiTextClient.cjs');

vi.mock('@/services/coverCache', () => ({
    getCachedCoverUrl: vi.fn(),
    hasCachedCover: vi.fn(),
    saveCoverBlob: vi.fn(),
}));

// 所有 console 输出都会落到这里，供每个用例断言「密钥/凭据没有被打到日志里」。
let printed: string[] = [];

beforeEach(() => {
    printed = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
            printed.push(args.map(String).join(' '));
        });
    }
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------------------------
// 1. RFC 1321 MD5（src/core/kernel/md5.ts）
// ---------------------------------------------------------------------------------------------

const nodeMd5 = (text: string): string => createHash('md5').update(text, 'utf8').digest('hex');

const RFC_1321_VECTORS: Array<[string, string]> = [
    ['', 'd41d8cd98f00b204e9800998ecf8427e'],
    ['a', '0cc175b9c0f1b6a831c399e269772661'],
    ['abc', '900150983cd24fb0d6963f7d28e17f72'],
    ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
    ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
    ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 'd174ab98d277d9f5a5611c2c9f419d9f'],
    ['12345678901234567890123456789012345678901234567890123456789012345678901234567890', '57edf4a22be3c955ac49da2e2107b67a'],
];

describe('RFC 1321 MD5', () => {
    it('matches the authoritative vectors', () => {
        for (const [input, expected] of RFC_1321_VECTORS) {
            expect(md5Hex(input)).toBe(expected);
        }
    });

    it('agrees with node:crypto for UTF-8 and long inputs', () => {
        for (const input of ['中文歌词测试', 'emoji 🎵🎶', 'a'.repeat(10_000), 'The quick brown fox jumps over the lazy dog']) {
            expect(md5Hex(input)).toBe(nodeMd5(input));
        }
    });

    it('fails fast on non-string input with a contract error', () => {
        const nonStrings = [undefined, null, 123, 1.5, true, { text: 'x' }, ['a'], Symbol('s'), 10n];
        for (const value of nonStrings) {
            expect(() => md5Hex(value as unknown as string)).toThrow(FoliaContractError);
            try {
                md5Hex(value as unknown as string);
                throw new Error('expected md5Hex to throw');
            } catch (error) {
                expect(error).toBeInstanceOf(FoliaContractError);
                expect((error as FoliaContractError).code).toBe('INVALID_ARGUMENT');
            }
        }
    });
});

// ---------------------------------------------------------------------------------------------
// 2. 全仓零 blueimp-md5 / twgl.js 依赖守卫
// ---------------------------------------------------------------------------------------------

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const THIS_FILE = fileURLToPath(import.meta.url);
// 这些文件本身就是守卫：用例名/断言里必须出现被禁字样，扫描时跳过。
const GUARD_FILES = new Set([
    THIS_FILE,
    path.join(repoRoot, 'test', 'unit', 'visualizer', 'soraBackground.test.ts'),
]);
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.cjs', '.mjs', '.js', '.jsx']);
const SKIPPED_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.vite']);

const collectSourceFiles = (dir: string): string[] => {
    const files: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (SKIPPED_DIRS.has(entry.name)) continue;
            files.push(...collectSourceFiles(full));
        } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name)) && !GUARD_FILES.has(full)) {
            files.push(full);
        }
    }
    return files;
};

const ZERO_IMPORT_ROOTS = [path.join(repoRoot, 'src'), path.join(repoRoot, 'electron'), path.join(repoRoot, 'test')];

describe('zero banned dependency imports', () => {
    it('src/, electron/ and test/ carry no blueimp-md5 references', () => {
        const offenders = ZERO_IMPORT_ROOTS
            .flatMap(collectSourceFiles)
            .filter((file) => readFileSync(file, 'utf8').includes('blueimp-md5'));
        expect(offenders).toEqual([]);
    });

    it('src/, electron/ and test/ carry no twgl.js references', () => {
        const offenders = ZERO_IMPORT_ROOTS
            .flatMap(collectSourceFiles)
            .filter((file) => readFileSync(file, 'utf8').includes('twgl.js'));
        expect(offenders).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------
// 3. resourceCache 旧封面回写（超时 / 429 / 500 负例）
// ---------------------------------------------------------------------------------------------

const LEGACY_COVER_URL = 'https://legacy.example/cover.jpg';
const PRIMARY_COVER_KEY = 'cover_online:netease:123';
const legacySong = {
    id: 123,
    sourceRef: { kind: 'online', providerId: 'netease', mediaId: '123' },
} as unknown as SongResult;

describe('resourceCache legacy cover write-back negatives', () => {
    beforeEach(() => {
        vi.mocked(getCachedCoverUrl)
            .mockReset()
            .mockImplementation(async (key: string) => (key === PRIMARY_COVER_KEY ? null : LEGACY_COVER_URL));
        vi.mocked(saveCoverBlob).mockReset().mockResolvedValue(undefined);
        vi.spyOn(AbortSignal, 'timeout').mockReturnValue(new AbortController().signal);
    });

    it('keeps the legacy url and skips the write-back on HTTP 500', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })));

        await expect(getCachedSongCoverUrl(legacySong)).resolves.toBe(LEGACY_COVER_URL);
        expect(saveCoverBlob).not.toHaveBeenCalled();
        expect(printed.some((line) => line.includes('HTTP 500'))).toBe(true);
    });

    it('keeps the legacy url and skips the write-back on HTTP 429', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 429 })));

        await expect(getCachedSongCoverUrl(legacySong)).resolves.toBe(LEGACY_COVER_URL);
        expect(saveCoverBlob).not.toHaveBeenCalled();
        expect(printed.some((line) => line.includes('HTTP 429'))).toBe(true);
    });

    it('keeps the legacy url and does not throw when the fetch times out', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => {
            throw new DOMException('The operation timed out', 'TimeoutError');
        }));

        await expect(getCachedSongCoverUrl(legacySong)).resolves.toBe(LEGACY_COVER_URL);
        expect(saveCoverBlob).not.toHaveBeenCalled();
        expect(printed.some((line) => line.includes('Failed to write back legacy cover cache'))).toBe(true);
    });

    it('never lets a raw Error object leak an unredacted token into console.warn args', async () => {
        const secret = 'sk_live_abcdef123456';
        vi.stubGlobal('fetch', vi.fn(async () => {
            throw new Error(`fetch failed token=${secret}`);
        }));

        await expect(getCachedSongCoverUrl(legacySong)).resolves.toBe(LEGACY_COVER_URL);
        expect(printed.some((line) => line.includes('Failed to write back legacy cover cache'))).toBe(true);
        expect(printed.some((line) => line.includes(secret))).toBe(false);
    });

    it('writes the blob back under the primary key when the host answers ok', async () => {
        const blob = new Blob(['cover-bytes'], { type: 'image/jpeg' });
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => blob })));

        await expect(getCachedSongCoverUrl(legacySong)).resolves.toBe(LEGACY_COVER_URL);
        expect(saveCoverBlob).toHaveBeenCalledWith(PRIMARY_COVER_KEY, blob);
    });

    it('passes the 8000 ms AbortSignal.timeout signal straight into fetch', async () => {
        const signal = new AbortController().signal;
        const timeoutSpy = vi.mocked(AbortSignal.timeout).mockReturnValue(signal);
        let fetchInit: RequestInit | undefined;
        vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
            fetchInit = init;
            return { ok: false, status: 500 };
        }));

        await expect(getCachedSongCoverUrl(legacySong)).resolves.toBe(LEGACY_COVER_URL);
        expect(timeoutSpy).toHaveBeenCalledWith(8_000);
        expect(fetchInit?.signal).toBe(signal);
    });
});

// ---------------------------------------------------------------------------------------------
// 4. stageApi 原型污染与 33 层深 JSON 对抗（electron/stageApi.cjs）
// ---------------------------------------------------------------------------------------------

describe('stageApi payload safety', () => {
    const nest = (depth: number): Record<string, unknown> => {
        let value: Record<string, unknown> = { leaf: true };
        for (let level = 1; level < depth; level += 1) value = { next: value };
        return value;
    };

    const withUnsafeKey = (key: string): Record<string, unknown> => {
        const payload: Record<string, unknown> = { safe: true };
        Object.defineProperty(payload, key, {
            value: { polluted: true },
            enumerable: true,
            configurable: true,
            writable: true,
        });
        return payload;
    };

    const unsafeError = (value: unknown) => {
        try {
            stageApi.assertStageJsonPayloadSafe(value);
            return null;
        } catch (error) {
            return error as Error & { code?: string; statusCode?: number; details?: Record<string, unknown> };
        }
    };

    it('accepts a clean payload at the depth limit and returns it unchanged', () => {
        const payload = nest(32);
        expect(stageApi.assertStageJsonPayloadSafe(payload)).toBe(payload);
    });

    it('rejects 33 levels of nesting', () => {
        const error = unsafeError(nest(33));
        expect(error?.code).toBe('INVALID_STAGE_PAYLOAD_UNSAFE');
        expect(error?.statusCode).toBe(400);
        expect(error?.details?.reason).toBe('depth-exceeded');
    });

    it('rejects prototype-pollution keys wherever they appear', () => {
        for (const key of ['__proto__', 'constructor', 'prototype']) {
            const error = unsafeError(withUnsafeKey(key));
            expect(error?.code).toBe('INVALID_STAGE_PAYLOAD_UNSAFE');
            expect(error?.details?.reason).toBe('unsafe-key');
            expect(error?.details?.key).toBe(key);
        }
    });
});

// ---------------------------------------------------------------------------------------------
// 5. aiTextClient 半包 JSON / 空响应 / 429 报错（无凭据泄漏）
// ---------------------------------------------------------------------------------------------

const AI_KEY = ['sk', 'secret', 'key', '123456'].join('-');
const OPENAI_STORE = { get: (key: string) => ({ AI_PROVIDER: 'openai', OPENAI_API_KEY: AI_KEY })[key] };

describe('aiTextClient error diagnosis without credential leaks', () => {
    const ask = (customFetch: unknown) => aiTextClient.runAiJsonCompletion({
        store: OPENAI_STORE,
        task: 'theme',
        systemPrompt: 'system',
        sourcePrompt: 'source',
        customFetch,
        timeoutMs: 20_000,
    });

    it('diagnoses a half-packet JSON body with a redacted preview', async () => {
        const body = `{"choices":[{"message":{"content":"half ${AI_KEY}`;
        const customFetch = async () => ({ ok: true, status: 200, text: async () => body });

        const error = await ask(customFetch).catch((caught: unknown) => caught as Error & { code?: string; preview?: string });

        expect(error).toBeInstanceOf(Error);
        expect(error.name).toBe('AiJsonParseError');
        expect(error.code).toBe('AI_RESPONSE_JSON_PARSE_ERROR');
        expect(error.message).toContain('unparseable JSON');
        expect(error.message).not.toContain(AI_KEY);
        expect(error.preview).not.toContain(AI_KEY);
        expect(printed.filter((line) => line.includes(AI_KEY))).toEqual([]);
    });

    it('diagnoses an empty 2xx body instead of a bare SyntaxError', async () => {
        const customFetch = async () => ({ ok: true, status: 200, text: async () => '' });

        const error = await ask(customFetch).catch((caught: unknown) => caught as Error & { code?: string });

        expect(error.code).toBe('AI_RESPONSE_JSON_PARSE_ERROR');
        expect(error.message).toContain('empty body');
    });

    it('redacts the configured key out of a 429 error', async () => {
        const customFetch = async () => ({
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            text: async () => JSON.stringify({ error: { message: `rate limited for key ${AI_KEY}` } }),
        });

        const error = await ask(customFetch).catch((caught: unknown) => caught as Error);

        expect(error.message).toContain('rate limited for key');
        expect(error.message).toContain('***');
        expect(error.message).not.toContain(AI_KEY);
        expect(printed.filter((line) => line.includes(AI_KEY))).toEqual([]);
    });

    it('diagnoses a valid JSON "null" body as a structured error instead of a bare TypeError', async () => {
        const customFetch = async () => ({ ok: true, status: 200, text: async () => 'null' });

        const error = await ask(customFetch).catch((caught: unknown) => caught as Error & { code?: string; name?: string });

        expect(error.name).toBe('AiJsonParseError');
        expect(error.code).toBe('AI_RESPONSE_JSON_BODY_NOT_OBJECT');
        expect(error.message).toContain('non-object JSON body');
    });

    it('does not mount the unredacted SyntaxError as the JSON parse diagnostic cause', async () => {
        const body = `{"choices":[{"message":{"content":"half ${AI_KEY}`;
        const customFetch = async () => ({ ok: true, status: 200, text: async () => body });

        const error = await ask(customFetch).catch((caught: unknown) => caught as Error & { cause?: Error });

        expect(error.cause).toBeInstanceOf(Error);
        expect(error.cause!.message).not.toContain(AI_KEY);
    });
});

// ---------------------------------------------------------------------------------------------
// 6. stageApi 真实回环 HTTP：三个 JSON 入口对原型污染键与 "null" 顶层载荷返回 400
// ---------------------------------------------------------------------------------------------

describe('stageApi loopback rejects unsafe payloads', () => {
    const getFreePort = (): Promise<number> => new Promise((resolve, reject) => {
        const server = net.createServer();
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            if (!address || typeof address === 'string') {
                server.close();
                reject(new Error('Failed to resolve a free port.'));
                return;
            }
            server.close((error) => (error ? reject(error) : resolve(address.port)));
        });
        server.on('error', reject);
    });

    const createStore = () => {
        const values = new Map<string, unknown>();
        return {
            get: (key: string) => values.get(key),
            has: (key: string) => values.has(key),
            set: (key: string, value: unknown) => { values.set(key, value); },
        };
    };

    it('returns 400 INVALID_STAGE_PAYLOAD_UNSAFE for __proto__ and 400 for "null"', async () => {
        const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'folia-stage-corner-'));
        const port = await getFreePort();
        const store = createStore();
        store.set('port', port);
        const api = stageApi.createStageApi({
            app: { getPath: () => tempRoot },
            store,
            getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: () => undefined } }),
            stageModeEnabledSettingKey: 'enabled',
            stageModeSourceSettingKey: 'source',
            stageApiTokenSettingKey: 'token',
            stageApiPortSettingKey: 'port',
            defaultStageApiPort: port,
            connectionFilePath: null,
        });
        await api.setStageEnabled(true);
        const token = api.buildStageStatus().token as string;
        const post = (route: string, body: string) => fetch(`http://127.0.0.1:${port}${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body,
        });
        try {
            for (const route of ['/stage/player/search', '/stage/lyrics', '/stage/session']) {
                const response = await post(route, '{"__proto__":{"polluted":true}}');
                expect(response.status).toBe(400);
                expect(await response.json()).toMatchObject({ code: 'INVALID_STAGE_PAYLOAD_UNSAFE' });
            }
            const nullResponse = await post('/stage/session', 'null');
            expect(nullResponse.status).toBe(400);
        } finally {
            await api.stopStageServer();
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
});

// ---------------------------------------------------------------------------------------------
// 7. aiTextClient Gemini 报错脱敏与 sentenceLayout 分词器异常降级
// ---------------------------------------------------------------------------------------------

describe('aiTextClient Gemini redaction', () => {
    it('redacts the configured Gemini key out of a 429 error', async () => {
        const GEMINI_KEY = 'AIza-GEMINI_SECRET_KEY_12345678';
        const store = { get: (key: string) => ({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: GEMINI_KEY })[key] };
        const customFetch = async () => ({
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            text: async () => JSON.stringify({ error: { message: `quota exceeded for key ${GEMINI_KEY}` } }),
        });

        const error = await aiTextClient.runAiJsonCompletion({
            store,
            task: 'theme',
            systemPrompt: 'system',
            sourcePrompt: 'source',
            customFetch,
            timeoutMs: 20_000,
        }).catch((caught: unknown) => caught as Error);

        expect(error).toBeInstanceOf(Error);
        expect(error.message).toContain('quota exceeded for key');
        expect(error.message).not.toContain(GEMINI_KEY);
        expect(printed.filter((line) => line.includes(GEMINI_KEY))).toEqual([]);
    });
});

describe('sentenceLayout secondarySplit degrade', () => {
    it('degrades safely and warns once when Intl.Segmenter iteration throws', () => {
        const original = Intl.Segmenter;
        const FakeSegmenter = class {
            segment() {
                return {
                    [Symbol.iterator]() { throw new Error('segmenter iterator exploded'); },
                };
            }
        };
        Object.defineProperty(Intl, 'Segmenter', { value: FakeSegmenter, configurable: true, writable: true });
        try {
            const result = SentenceLayout.splitIntoSentences('abcd', 3);
            expect(result.length).toBeGreaterThan(0);
            expect(printed.filter((line) => line.includes('Intl.Segmenter degraded'))).toHaveLength(1);
        } finally {
            Object.defineProperty(Intl, 'Segmenter', { value: original, configurable: true, writable: true });
        }
    });
});
