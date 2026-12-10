import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// test/unit/electron/aiIpc.test.ts：AI 的 IPC（主题生成、歌词断句、连接测试）搬出 main.cjs 后的三条边界：
// 谁能调、密钥只从主进程的凭据视图里读、“按设置走系统代理”的那条 fetch。模型的回答一律用假的 fetch 顶上，不碰网络。

const require = createRequire(import.meta.url);
const { createAiHost } = require('../../../electron/ai/aiIpc.cjs');
const { SEGMENTATION_MAX_OUTPUT_TOKENS } = require('../../../shared/lyricSegmentationPrompt.mjs');

type Sender = { id: number } | null;
type IpcEvent = { sender: Sender };
type Settings = Record<string, unknown>;
type Theme = { light: Record<string, unknown>; dark: Record<string, unknown> };
type Headers = Record<string, string>;

const MAIN: Sender = { id: 1 };
// 遥控窗口也是第一方窗口，但不是主窗口：只认主窗口的通道要拒它。
const REMOTE: Sender = { id: 2 };
const OUTSIDER: Sender = { id: 3 };
const SYSTEM_PROXY_STEPS = ['setProxy {"mode":"system"}', 'forceReloadProxyConfig', 'closeAllConnections', 'resolveProxy'];

const json = (value: unknown, status = 200) => Response.json(value, { status });
const geminiAnswer = (text: string) => json({ candidates: [{ content: { parts: [{ text }] } }] });
const openAiAnswer = (content: string) => json({ choices: [{ finish_reason: 'stop', message: { content } }] });

const build = (settings: Settings = {}, credentials: Record<string, unknown> = {}) => {
    const handlers = new Map<string, (event: IpcEvent, ...args: unknown[]) => unknown>();
    const sessionCalls: string[] = [];
    const ses = {
        setProxy: vi.fn(async (config: unknown) => { sessionCalls.push(`setProxy ${JSON.stringify(config)}`); }),
        forceReloadProxyConfig: vi.fn(async () => { sessionCalls.push('forceReloadProxyConfig'); }),
        closeAllConnections: vi.fn(async () => { sessionCalls.push('closeAllConnections'); }),
        resolveProxy: vi.fn(async (url: string) => {
            sessionCalls.push('resolveProxy');
            return url.includes('generativelanguage.googleapis.com') ? 'PROXY proxy.local:8080' : 'DIRECT';
        }),
        fetch: vi.fn().mockImplementation(async () => geminiAnswer('Hello there')),
    };
    const view = { get: (name: string) => settings[name] };
    // 与 aiCredentialStore 的同名人同一个样子：表单上填了的按表单，空着的用存下来的那把。
    const resolveTestApiKey = vi.fn((provider: string, typed = '') => {
        if (typed) {
            return { apiKey: typed };
        }
        const saved = settings[`${provider.toUpperCase()}_API_KEY`];
        return saved ? { apiKey: saved } : { error: `${provider.toUpperCase()}_API_KEY is not configured in settings` };
    });
    const host = createAiHost({
        ipcMain: { handle: (channel: string, handler: (event: IpcEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, handler); } },
        session: { defaultSession: ses },
        store: view,
        aiCredentials: { settingsView: view, resolveTestApiKey, ...credentials },
        isTrustedMainWindowContents: (sender: Sender) => sender === MAIN,
        isFirstPartyWindowContents: (event: IpcEvent) => event.sender === MAIN || event.sender === REMOTE,
    });
    host.registerIpc();
    const invoke = (channel: string, sender: Sender, ...args: unknown[]) =>
        (handlers.get(channel) as (event: IpcEvent, ...rest: unknown[]) => unknown)({ sender }, ...args);
    return { handlers, invoke, ses, sessionCalls, resolveTestApiKey };
};

/** 全局的 fetch 换成假的：按顺序吐出 `answers`，并记下每次请求。 */
const stubFetch = (...answers: Array<() => Response>) => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        // 请求本身由 vitest 留底（mock.calls），这里只按顺序吐出预先备好的回答。
        void url;
        void init;
        return answers.shift()!();
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
};
type SentRequest = { headers: Headers; body: string };
type SentBody = { messages: Array<{ content: string }>; generationConfig: Record<string, unknown>; contents: unknown };
const sentAt = (fetchMock: ReturnType<typeof vi.fn>, call: number) => fetchMock.mock.calls[call][1] as SentRequest;
const headerOf = (fetchMock: ReturnType<typeof vi.fn>, call: number, name: string) => sentAt(fetchMock, call).headers[name];
const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call: number) => JSON.parse(sentAt(fetchMock, call).body) as SentBody;

beforeEach(() => {
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
        vi.spyOn(console, level).mockImplementation(() => {});
    }
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('AI 的 IPC', () => {
    it('四条通道都登记了', () => {
        expect([...build().handlers.keys()].sort()).toEqual(['ai-list-models', 'ai-test-connection', 'generate-theme', 'segment-lyrics']);
    });

    // 守卫包在处理函数外面，拒的时候是同步抛出的：处理函数根本没被调到。
    it('主题生成和歌词断句：外来的窗口在碰到密钥和网络之前就被拒', () => {
        const fetchMock = stubFetch();
        const { invoke, ses } = build({ GEMINI_API_KEY: 'test-secret' });

        expect(() => invoke('generate-theme', OUTSIDER, '一段歌词')).toThrow('Untrusted renderer attempted to call the generate-theme channel.');
        expect(() => invoke('segment-lyrics', OUTSIDER, ['一行歌词'])).toThrow('Untrusted renderer attempted to call the segment-lyrics channel.');
        expect(() => invoke('generate-theme', null, '一段歌词')).toThrow('Untrusted renderer');
        expect(fetchMock).not.toHaveBeenCalled();
        expect(ses.fetch).not.toHaveBeenCalled();
    });

    it('主题生成和歌词断句是第一方窗口都能调的：遥控窗口过得去守卫，卡在没配密钥上', async () => {
        const fetchMock = stubFetch();
        const { invoke } = build();

        await expect(invoke('generate-theme', REMOTE, '一段歌词')).rejects.toThrow('GEMINI_API_KEY is not configured in settings');
        await expect(invoke('segment-lyrics', REMOTE, ['一行歌词'])).rejects.toThrow('GEMINI_API_KEY is not configured in settings');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('主题生成（Gemini）：密钥跟着请求头出去，回答清洗成主题，样式和 provider 由主进程写定', async () => {
        const fetchMock = stubFetch(() => geminiAnswer(JSON.stringify({
            light: { name: 'Sea', backgroundColor: '#0af', fontStyle: 'serif', animationIntensity: 'chaotic' },
            dark: { fontStyle: 'mono' },
        })));
        const { invoke } = build({ GEMINI_API_KEY: 'test-secret' });

        const theme = await invoke('generate-theme', REMOTE, '一段歌词') as Theme;

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0]).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/[^:]+:generateContent$/);
        expect(headerOf(fetchMock, 0, 'x-goog-api-key')).toBe('test-secret');
        expect(theme.light).toMatchObject({ name: 'Sea', backgroundColor: '#00aaff', fontStyle: 'sans', animationIntensity: 'normal' });
        expect(theme.light.provider).toBe('Google Gemini (Local)');
        expect(theme.dark).toMatchObject({ fontStyle: 'sans', animationIntensity: 'normal', provider: 'Google Gemini (Local)' });
    });

    it('主题生成（OpenAI 兼容线路）：围掉代码围栏再解析，provider 写的是协议名而不是主机名', async () => {
        const fetchMock = stubFetch(() => openAiAnswer('```json\n{"light":{"name":"Sky","backgroundColor":"#0af"},"dark":{}}\n```'));
        const { invoke } = build({ AI_PROVIDER: 'openai', OPENAI_API_KEY: 'test-secret' });

        const theme = await invoke('generate-theme', MAIN, '一段歌词') as Theme;

        expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/chat/completions');
        expect(headerOf(fetchMock, 0, 'Authorization')).toBe('Bearer test-secret');
        expect(theme.light).toMatchObject({ name: 'Sky', backgroundColor: '#00aaff', provider: 'OpenAI Compatible (Local)' });
        expect(theme.dark.provider).toBe('OpenAI Compatible (Local)');
    });

    it('主题生成：只拿歌词的前 2000 个字符去问', async () => {
        const fetchMock = stubFetch(() => openAiAnswer('{}'));
        const { invoke } = build({ AI_PROVIDER: 'openai', OPENAI_API_KEY: 'test-secret' });

        await invoke('generate-theme', MAIN, '词'.repeat(2500));

        const asked = String(bodyOf(fetchMock, 0).messages[1].content);
        expect(asked).toContain('词'.repeat(2000));
        expect(asked).not.toContain('词'.repeat(2001));
    });

    it('歌词断句：没有歌词、没配密钥、模型答的行数不对或不成话，各报一句能看懂的话', async () => {
        const fetchMock = stubFetch(
            () => geminiAnswer(JSON.stringify({ lines: [['只有一行']] })),
            () => geminiAnswer('这不是 JSON'),
        );
        const { invoke } = build({ GEMINI_API_KEY: 'test-secret' });

        await expect(invoke('segment-lyrics', MAIN, [])).rejects.toThrow('No lyric lines to segment');
        expect(fetchMock).not.toHaveBeenCalled();
        await expect(invoke('segment-lyrics', MAIN, ['第一行', '第二行'])).rejects.toThrow('Segmentation response had 1 lines, expected 2');
        await expect(invoke('segment-lyrics', MAIN, ['第一行'])).rejects.toThrow('Segmentation response was not valid JSON');

        const noKey = build();
        await expect(noKey.invoke('segment-lyrics', MAIN, ['一行歌词'])).rejects.toThrow('GEMINI_API_KEY is not configured in settings');
    });

    it('歌词断句：关掉思考、按行去问，交还的边界逐行对得上原文', async () => {
        const fetchMock = stubFetch(() => geminiAnswer(JSON.stringify({ lines: [['我仍', '然想你'], ['第二行']] })));
        const { invoke } = build({ GEMINI_API_KEY: 'test-secret' });

        // 模型切的边界只要拼起来还是原文，就照它给的交还。
        expect(await invoke('segment-lyrics', MAIN, ['我仍然想你', '第二行'])).toEqual([['我仍', '然想你'], ['第二行']]);

        const body = bodyOf(fetchMock, 0);
        expect(body.generationConfig).toMatchObject({
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingBudget: 0 },
            maxOutputTokens: SEGMENTATION_MAX_OUTPUT_TOKENS,
        });
        const asked = (body.contents as Array<{ parts: Array<{ text: string }> }>)[0].parts[0].text;
        expect(asked).toContain('Segment these 2 lyric lines.\n\n1. 我仍然想你\n2. 第二行');
    });

    it('连接测试：不是主窗口来的一律答固定的一句，不碰凭据，也不发请求', async () => {
        const fetchMock = stubFetch();
        const { invoke, resolveTestApiKey, ses } = build({ GEMINI_API_KEY: 'saved-secret' });

        for (const sender of [REMOTE, OUTSIDER, null]) {
            expect(await invoke('ai-test-connection', sender, { provider: 'gemini', apiKey: 'test-secret' }))
                .toEqual({ ok: false, durationMs: 0, errorKind: 'invalid', error: 'Untrusted caller.' });
        }
        expect(resolveTestApiKey).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(ses.fetch).not.toHaveBeenCalled();
    });

    it('连接测试：密钥栏空着就用存下来的那把，没存的答 config', async () => {
        const fetchMock = stubFetch(() => geminiAnswer('Hello there'), () => geminiAnswer('Hi'));
        const { invoke, resolveTestApiKey } = build({ GEMINI_API_KEY: 'saved-secret' });

        expect(await invoke('ai-test-connection', MAIN, { provider: 'gemini', apiKey: '' })).toMatchObject({ ok: true, text: 'Hello there' });
        expect(resolveTestApiKey).toHaveBeenCalledWith('gemini', '', undefined);
        expect(headerOf(fetchMock, 0, 'x-goog-api-key')).toBe('saved-secret');

        expect(await invoke('ai-test-connection', MAIN, { provider: 'gemini', apiKey: 'typed-secret' })).toMatchObject({ ok: true, text: 'Hi' });
        expect(headerOf(fetchMock, 1, 'x-goog-api-key')).toBe('typed-secret');

        const nothingSaved = build();
        expect(await nothingSaved.invoke('ai-test-connection', MAIN, { provider: 'gemini', apiKey: '' }))
            .toEqual({ ok: false, durationMs: 0, errorKind: 'config', error: 'GEMINI_API_KEY is not configured in settings' });
    });

    it('连接测试：绝不抛——半路炸了也答一句固定的话，不带出错误里的内容', async () => {
        stubFetch();
        const { invoke } = build({}, {
            resolveTestApiKey: vi.fn(() => { throw new Error('secret detail'); }),
        });

        expect(await invoke('ai-test-connection', MAIN, { provider: 'gemini', apiKey: '' }))
            .toEqual({ ok: false, durationMs: 0, errorKind: 'network', error: 'Connection test failed unexpectedly.' });
    });
});

describe('按设置走系统代理的 fetch', () => {
    it('开了：先把会话切到系统代理、重读代理配置、断开旧连接，再解析这次请求的代理并发出去', async () => {
        const fetchMock = stubFetch();
        const { invoke, ses, sessionCalls } = build({ USE_SYSTEM_PROXY_FOR_AI: true });

        expect(await invoke('ai-test-connection', MAIN, { provider: 'gemini', apiKey: 'test-secret' })).toMatchObject({ ok: true, text: 'Hello there' });

        expect(sessionCalls).toEqual(SYSTEM_PROXY_STEPS);
        expect(ses.resolveProxy.mock.calls[0][0]).toMatch(/:generateContent$/);
        expect(ses.fetch).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('没开：走普通的 fetch，会话一点都不动', async () => {
        const fetchMock = stubFetch();
        const { invoke, ses, sessionCalls } = build();

        await invoke('ai-test-connection', MAIN, { provider: 'gemini', apiKey: 'test-secret' });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(sessionCalls).toEqual([]);
        expect(ses.fetch).not.toHaveBeenCalled();
    });

    it('连接测试：表单上现选的优先于存下来的设置，没现选才看设置', async () => {
        stubFetch(() => geminiAnswer('Hello there'), () => geminiAnswer('Hello there'));

        const savedOn = build({ USE_SYSTEM_PROXY_FOR_AI: true });
        await savedOn.invoke('ai-test-connection', MAIN, { provider: 'gemini', apiKey: 'test-secret', useSystemProxy: false });
        expect(savedOn.sessionCalls).toEqual([]);

        const savedOff = build();
        await savedOff.invoke('ai-test-connection', MAIN, { provider: 'gemini', apiKey: 'test-secret', useSystemProxy: true });
        expect(savedOff.sessionCalls).toEqual(SYSTEM_PROXY_STEPS);
    });

    it('主题生成和歌词断句也认这个设置', async () => {
        stubFetch();
        const { invoke, ses, sessionCalls } = build({ GEMINI_API_KEY: 'test-secret', USE_SYSTEM_PROXY_FOR_AI: true });

        // 会话那头的假回答不成话，两条都会报错；这里只看请求是从哪条路出去的。
        await (invoke('generate-theme', MAIN, '一段歌词') as Promise<unknown>).catch(() => null);
        await (invoke('segment-lyrics', MAIN, ['一行歌词']) as Promise<unknown>).catch(() => null);

        expect(ses.fetch).toHaveBeenCalledTimes(2);
        expect(sessionCalls).toEqual([...SYSTEM_PROXY_STEPS, ...SYSTEM_PROXY_STEPS]);
    });
});

describe('main.cjs 接线', () => {
    const mainCjs = readFileSync(path.resolve(__dirname, '../../../electron/main.cjs'), 'utf8');

    it('AI 的四条通道已搬走，main.cjs 把 ipcMain、会话、设置和凭据交给宿主', () => {
        expect(mainCjs).toContain("const { createAiHost } = require('./ai/aiIpc.cjs');");
        expect(mainCjs).toContain('const aiHost = createAiHost({\n  ipcMain,\n  session,\n  store,\n  aiCredentials,\n  isTrustedMainWindowContents,\n  isFirstPartyWindowContents,\n});\naiHost.registerIpc();');
        for (const channel of ['generate-theme', 'ai-test-connection', 'segment-lyrics']) {
            expect(mainCjs).not.toContain(`ipcMain.handle('${channel}'`);
        }
        expect(mainCjs).not.toMatch(/registerAiModelDiscovery\(/);
        expect(mainCjs).not.toMatch(/function (ensureSystemProxySession|fetchWithOptionalSystemProxy)\(/);
        // 歌词代理不属于这一簇，还留在 main.cjs。
        expect(mainCjs).toContain("ipcMain.handle('lyric-proxy-fetch'");
    });
});
