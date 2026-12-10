import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import * as esm from '../../../shared/themeSanitizer.mjs';

// test/unit/shared/themeSanitizer.test.ts
// 主题清洗只有 shared/themeSanitizer.mjs 一份：无服务函数和 Worker 按 ESM import，Electron 主进程按 CommonJS require（require(esm)）。
// require(esm) 只交出它静态认得出的具名导出，所以第一条断言守住「换了导出写法，桌面端拿到的却是一堆 undefined」。

type Sanitized = Record<string, unknown>;

const cjs = createRequire(import.meta.url)('../../../shared/themeSanitizer.mjs') as typeof esm;

describe('themeSanitizer across module systems', () => {
    it('hands the main process every export the ESM side has', () => {
        expect(Object.keys(cjs).sort()).toEqual(Object.keys(esm).sort());
    });
});

describe('sanitizeDualTheme', () => {
    it('expands a short hex color and drops what is not a hex color', () => {
        const [viaEsm, viaCjs] = [esm, cjs].map((module) => module.sanitizeDualTheme({
            light: { name: 'Sea', backgroundColor: '#0af', accentColor: 'red', primaryColor: 42 },
        }));

        for (const dual of [viaEsm, viaCjs] as Sanitized[]) {
            expect(dual.light).toMatchObject({ name: 'Sea', backgroundColor: '#00aaff', accentColor: '#2563eb', primaryColor: '#111827' });
            // 没给 dark 就整套回到兜底主题，不是半套。
            expect(dual.dark).toEqual(esm.FALLBACK_AI_DUAL_THEME.dark);
        }
        expect(viaCjs).toEqual(viaEsm);
    });

    it('keeps only words with text and gives each a valid color', () => {
        const dual = esm.sanitizeDualTheme({
            light: { wordColors: [{ word: '  海  ', color: '#abc' }, { word: '   ' }, { color: '#fff' }, 'sea', { word: '风', color: 'blue' }] },
        });

        expect(dual.light.wordColors).toEqual([{ word: '海', color: '#aabbcc' }, { word: '风', color: '#2563eb' }]);
    });

    it('falls back to the given theme field by field, and rejects anything that is not an object', () => {
        const fallback = { ...esm.FALLBACK_AI_DUAL_THEME.dark, name: 'Night' };
        const theme = esm.sanitizeTheme({ name: '   ', fontStyle: 'serif', animationIntensity: 'chaotic', lyricsIcons: ['  🎵 ', '', 'mic'], provider: '  ' }, fallback);

        expect(theme).toMatchObject({
            name: 'Night',
            backgroundColor: '#0f172a',
            fontStyle: 'serif',
            animationIntensity: 'chaotic',
            lyricsIcons: ['🎵', 'mic'],
            provider: 'AI',
        });
        for (const input of [null, 'light', 7, []]) {
            expect(esm.sanitizeTheme(input, fallback)).toMatchObject({ name: 'Night', fontStyle: 'sans' });
        }
    });
});
