'use strict';

// shared/ ships ESM only; the main process takes these with require(esm).
const { sanitizeDualTheme: sanitizeGeneratedDualTheme } = require('../../shared/themeSanitizer.mjs');
const { THEME_JSON_SCHEMA, THEME_JSON_SCHEMA_NAME, THEME_MAX_OUTPUT_TOKENS, buildThemeSourcePrompt, buildThemeSystemPrompt, getGeminiResponseSchema } = require('../themePrompt.cjs');
const {
    aiProviderLabel,
    runAiConnectionTest,
    runAiJsonCompletion,
    runGeminiThemeCompletion,
} = require('../aiTextClient.cjs');
const { registerAiModelDiscovery } = require('./modelDiscoveryIpc.cjs');
const {
    SEGMENTATION_GEMINI_SCHEMA,
    SEGMENTATION_JSON_SCHEMA,
    SEGMENTATION_MAX_OUTPUT_TOKENS,
    SEGMENTATION_SCHEMA_NAME,
    buildSegmentationSourcePrompt,
    buildSegmentationSystemPrompt,
    parseSegmentationResponse,
} = require('../../shared/lyricSegmentationPrompt.mjs');
const { createSenderGuardedHandler } = require('../ipcAccessGuard.cjs');

// electron/ai/aiIpc.cjs：AI 的 IPC（主题生成、歌词断句、连接测试、模型发现），以及它们共用的“按设置走系统代理”的 fetch。

function createAiHost(deps) {
    const { ipcMain, session, store, aiCredentials, isTrustedMainWindowContents, isFirstPartyWindowContents } = deps;

    async function ensureSystemProxySession() {
        const ses = session.defaultSession;
        await ses.setProxy({ mode: 'system' });
        await ses.forceReloadProxyConfig();
        await ses.closeAllConnections();
        return ses;
    }

    async function fetchWithOptionalSystemProxy(url, options, useSystemProxy) {
        if (!useSystemProxy) {
            return fetch(url, options);
        }

        const ses = await ensureSystemProxySession();
        const proxy = await ses.resolveProxy(typeof url === 'string' ? url : url.url);
        console.log('[AI Proxy] resolved proxy for request:', proxy);
        return ses.fetch(url, options);
    }

    // IPC 处理函数只给第一方窗口：别的来源直接拒（D605，登记在 dev/dedicatus/ipcChannels.mjs）。
    function firstParty(channel, handler) {
        return createSenderGuardedHandler({ channel, isTrusted: isFirstPartyWindowContents, handler });
    }

    function registerIpc() {
        // Integrate AI logic locally into Electron
        ipcMain.handle('generate-theme', firstParty('generate-theme', async (event, lyricsText, options = {}) => {
            try {
                const { isPureMusic = false, songTitle } = options;
                const provider = store.get('AI_PROVIDER') || 'gemini';
                const useSystemProxy = store.get('USE_SYSTEM_PROXY_FOR_AI') || false;
                const customFetch = (url, options) => fetchWithOptionalSystemProxy(url, options, useSystemProxy);
                const snippet = lyricsText.slice(0, 2000);

                let dualTheme = null;

                if (provider === 'openai') {
                    const systemPrompt = buildThemeSystemPrompt(true);
                    const sourcePrompt = buildThemeSourcePrompt(snippet, isPureMusic, songTitle);
                    const content = await runAiJsonCompletion({
                        store: aiCredentials.settingsView,
                        task: 'theme',
                        systemPrompt,
                        sourcePrompt,
                        schema: THEME_JSON_SCHEMA,
                        schemaName: THEME_JSON_SCHEMA_NAME,
                        customFetch,
                        answerTokens: THEME_MAX_OUTPUT_TOKENS,
                    });

                    let jsonStr = content.trim();
                    if (jsonStr.startsWith('```')) {
                        jsonStr = jsonStr.replace(/^```(json)?\n/, '').replace(/\n```$/, '');
                    }
                    dualTheme = sanitizeGeneratedDualTheme(JSON.parse(jsonStr));

                    const providerLabel = await aiProviderLabel(aiCredentials.settingsView);
                    dualTheme.light.provider = providerLabel;
                    dualTheme.dark.provider = providerLabel;

                } else {
                    const systemPrompt = buildThemeSystemPrompt(true);
                    const sourcePrompt = buildThemeSourcePrompt(snippet, isPureMusic, songTitle);
                    // The key is read through the credential store's view (decrypted in the main process only);
                    // runGeminiThemeCompletion throws when it is not configured.
                    dualTheme = sanitizeGeneratedDualTheme(await runGeminiThemeCompletion({
                        store: aiCredentials.settingsView,
                        systemPrompt,
                        sourcePrompt,
                        responseSchema: getGeminiResponseSchema(),
                        answerTokens: THEME_MAX_OUTPUT_TOKENS,
                        customFetch
                    }));

                    dualTheme.light.provider = 'Google Gemini (Local)';
                    dualTheme.dark.provider = 'Google Gemini (Local)';
                }

                dualTheme.light.fontStyle = 'sans';
                dualTheme.light.animationIntensity = 'normal';
                dualTheme.dark.fontStyle = 'sans';
                dualTheme.dark.animationIntensity = 'normal';
                return dualTheme;
            } catch (e) {
                console.error(e);
                throw new Error(e instanceof Error ? e.message : String(e));
            }
        }));

        registerAiModelDiscovery({ ipcMain, aiCredentials, store, isTrustedMainWindowContents, fetchWithOptionalSystemProxy });

        // "Test connection" button in AI settings: sends "hello" using the values currently in the form
        // (not the saved ones, nothing is persisted) over the same fetch/proxy path as real AI requests.
        // Never throws: a failed connection is returned as a displayable result, and the key is not echoed.
        ipcMain.handle('ai-test-connection', async (event, payload) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                return { ok: false, durationMs: 0, errorKind: 'invalid', error: 'Untrusted caller.' };
            }
            try {
                const useSystemProxy = payload && typeof payload === 'object' && typeof payload.useSystemProxy === 'boolean'
                    ? payload.useSystemProxy
                    : (store.get('USE_SYSTEM_PROXY_FOR_AI') || false);
                const customFetch = (url, options) => fetchWithOptionalSystemProxy(url, options, useSystemProxy);
                // An empty key field means "use the saved key": the renderer never receives it to send back.
                let testPayload = payload;
                if (payload && typeof payload === 'object'
                    && (payload.apiKey === undefined || payload.apiKey === null || typeof payload.apiKey === 'string')) {
                    const resolved = aiCredentials.resolveTestApiKey(payload.provider, payload.apiKey, payload.apiUrl);
                    if (resolved.error) {
                        return { ok: false, durationMs: 0, errorKind: 'config', error: resolved.error };
                    }
                    testPayload = { ...payload, apiKey: resolved.apiKey };
                }
                return await runAiConnectionTest(testPayload, { customFetch });
            } catch (e) {
                console.error('[ai-test] failed:', e instanceof Error ? e.message : String(e));
                return { ok: false, durationMs: 0, errorKind: 'network', error: 'Connection test failed unexpectedly.' };
            }
        });

        // Word-segments the current song's lyric lines with whichever model the user configured. Shares
        // its prompt with the web handlers and with the client's copy-to-a-model-site path through
        // shared/lyricSegmentationPrompt.mjs, so all four routes ask for exactly the same thing.
        ipcMain.handle('segment-lyrics', firstParty('segment-lyrics', async (event, lines) => {
            // Held outside the try so the failure path can print what the model actually said. Without it a
            // rejected response gives the user a stack trace and nothing to act on.
            let rawResponse = null;
            try {
                const sourceLines = Array.isArray(lines) ? lines.map((line) => String(line == null ? '' : line)) : [];
                if (sourceLines.length === 0) {
                    throw new Error('No lyric lines to segment');
                }

                const useSystemProxy = store.get('USE_SYSTEM_PROXY_FOR_AI') || false;
                const customFetch = (url, options) => fetchWithOptionalSystemProxy(url, options, useSystemProxy);
                console.log(`[segment-lyrics] segmenting ${sourceLines.length} lines`
                    + ` via ${store.get('AI_PROVIDER') || 'gemini'}${useSystemProxy ? ' (system proxy)' : ''}`);

                rawResponse = await runAiJsonCompletion({
                    store: aiCredentials.settingsView,
                    // Splitting text at word boundaries has nothing to reason about, and a reasoning model left
                    // to its own devices spends the whole budget thinking and returns nothing. The segmentation
                    // task is what tells each provider's adapter to switch reasoning off (on Gemini, the zero
                    // thinking budget of SEGMENTATION_GEMINI_GENERATION_CONFIG).
                    task: 'segmentation',
                    systemPrompt: buildSegmentationSystemPrompt(),
                    sourcePrompt: buildSegmentationSourcePrompt(sourceLines),
                    schema: SEGMENTATION_JSON_SCHEMA,
                    schemaName: SEGMENTATION_SCHEMA_NAME,
                    // Gemini takes its own dialect; see the generation config's comment for the measurements.
                    // Sending neither the schema nor the zero thinking budget is what made this take 40s.
                    geminiSchema: SEGMENTATION_GEMINI_SCHEMA,
                    customFetch,
                    answerTokens: SEGMENTATION_MAX_OUTPUT_TOKENS,
                });

                const { boundaries, rejections } = parseSegmentationResponse(rawResponse, sourceLines);
                if (rejections.length > 0) {
                    // Not fatal: those lines keep the default split. Logged because a model that mangles many
                    // lines is worth noticing, and the renderer only sees a count.
                    console.warn(`[segment-lyrics] ${rejections.length}/${sourceLines.length} lines rejected;`
                        + ` first: ${rejections[0]}`);
                }
                return boundaries;
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                console.error('[segment-lyrics] failed:', message);
                if (rawResponse) {
                    console.error('[segment-lyrics] raw model response:', String(rawResponse).slice(0, 4000));
                }
                throw new Error(message);
            }
        }));
    }

    return { registerIpc };
}

module.exports = { createAiHost };

