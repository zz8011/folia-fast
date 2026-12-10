import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMiniXmlDomParser } from '../../../../src/core/data/miniXmlDom.ts';
import { FoliaContractError } from '../../../../src/core/kernel/index.ts';

const parse = (xml: string) => createMiniXmlDomParser().parseFromString(xml, 'application/xml');

const ITUNES_NS = 'http://music.apple.com/lyric-ttml-internal';
const TTM_NS = 'http://www.w3.org/ns/ttml#metadata';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

interface MainLocaleModule {
    APP_LOCALE_KEY: string;
    mainLocale: Record<string, Record<string, string>>;
    normalizeMainLocaleKey(value: unknown): string | null;
    createMainLocaleResolver(deps: { store: { get(key: string): unknown }; app: { getLocale?(): string; getPreferredSystemLanguages?(): string[] } }): {
        getMainLocaleKey(): string;
        getMainLocale(): Record<string, string>;
    };
}

// 第一方运行时代码禁止导入 axios / @xmldom/xmldom 的每一种写法：from、require()、import()、副作用导入 import 'axios'，连同子路径。
// 包名后面只认引号或斜杠：'axiosHooks'、'./axios' 这类本地名和别的包不算。from 和引号之间不留空白的压缩写法也算。
const forbiddenHttpImport = /\b(?:from\s*|require\s*\(\s*|import\s*\(\s*|import\s*)['"`](?:axios|@xmldom\/xmldom)(?:['"`]|\/)/;

describe('miniXmlDom', () => {
    it('resolves element and attribute namespaces along the parent chain', () => {
        const doc = parse(
            '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" itunes:timing="Word">'
            + '<body><div><p itunes:key="L1" ttm:agent="v2">hi</p></div></body></tt>'
        );

        const root = doc.documentElement!;
        expect(root.localName).toBe('tt');
        expect(root.namespaceURI).toBe('http://www.w3.org/ns/ttml');
        expect(root.getAttributeNS(ITUNES_NS, 'timing')).toBe('Word');

        const p = doc.getElementsByTagName('p')[0];
        expect(p.namespaceURI).toBe('http://www.w3.org/ns/ttml');
        expect(p.getAttributeNS(ITUNES_NS, 'key')).toBe('L1');
        expect(p.getAttribute('itunes:key')).toBe('L1');
        expect(p.getAttributeNS(TTM_NS, 'agent')).toBe('v2');
        expect(p.textContent).toBe('hi');
    });

    it('implements the 16 DOM interfaces the TTML parser relies on', () => {
        const doc = parse('<?xml version="1.0"?><!-- head --><root a="1" b="2"><child xml:id="c1"/>tail</root>');
        const root = doc.documentElement!;

        expect(root.nodeType).toBe(1);
        expect(root.nodeName).toBe('root');
        expect(root.tagName).toBe('root');
        expect(root.localName).toBe('root');
        expect(root.textContent).toBe('tail');
        expect(root.hasAttributes()).toBe(true);

        expect(root.attributes.length).toBe(2);
        expect(Array.from(root.attributes).map((attribute) => attribute.name)).toEqual(['a', 'b']);
        expect(root.attributes[0]).toMatchObject({ name: 'a', localName: 'a', prefix: null, namespaceURI: null, value: '1' });
        expect(root.getAttribute('a')).toBe('1');
        expect(root.getAttributeNS(null, 'b')).toBe('2');

        const child = root.childNodes[0];
        expect(child.nodeType).toBe(1);
        if (child.nodeType !== 1) throw new Error('expected an element child');
        expect(child.getAttributeNS(XML_NS, 'id')).toBe('c1');
        expect(child.attributes[0].prefix).toBe('xml');

        const tail = root.childNodes[1];
        expect(tail.nodeType).toBe(3);
        expect(tail.nodeName).toBe('#text');
        expect(tail.textContent).toBe('tail');

        expect(doc.getElementsByTagName('child').length).toBe(1);
        expect(root.getElementsByTagName('*').map((element) => element.localName)).toEqual(['child']);
    });

    it('keeps CDATA literal and decodes entities in a single pass', () => {
        const doc = parse('<r><![CDATA[a&lt;b]]>&#38;lt;&amp;</r>');
        expect(doc.documentElement!.textContent).toBe('a&lt;b&lt;&');
    });

    it('supports self-closing tags and namespace-scoped lookups', () => {
        const doc = parse('<tt xmlns:ttm="http://www.w3.org/ns/ttml#metadata"><head><ttm:agent type="person"/></head></tt>');
        const agents = doc.getElementsByTagNameNS(TTM_NS, 'agent');
        expect(agents).toHaveLength(1);
        expect(agents[0].prefix).toBe('ttm');
        expect(agents[0].getAttribute('type')).toBe('person');
    });

    it('sets attributes by local name or qualified name', () => {
        const doc = parse('<r><p>line</p></r>');
        const p = doc.getElementsByTagName('p')[0];
        p.setAttributeNS(ITUNES_NS, 'itunes:key', 'L1');
        p.setAttribute('begin', '0:00.500');
        expect(p.getAttributeNS(ITUNES_NS, 'key')).toBe('L1');
        expect(p.getAttribute('itunes:key')).toBe('L1');
        expect(p.getAttribute('begin')).toBe('0:00.500');
    });

    it('rejects DOCTYPE / ENTITY declarations fail-closed', () => {
        for (const source of ['<!DOCTYPE x [<!ENTITY y "z">]><r/>', '<r><!ENTITY y "z"></r>', '<?xml version="1.0"?><!DOCTYPE tt></tt>']) {
            expect(() => parse(source)).toThrowError(expect.objectContaining({ code: 'PARSE_ERROR' }) as Error);
        }
    });

    it('rejects unclosed markup and trailing content', () => {
        expect(() => parse('<r><child></r>')).toThrow(FoliaContractError);
        expect(() => parse('<r><!-- unclosed')).toThrow(FoliaContractError);
        expect(() => parse('<r><![CDATA[unclosed')).toThrow(FoliaContractError);
        expect(() => parse('<a/><b/>')).toThrow(FoliaContractError);
    });

    it('rejects oversized payloads and over-deep nesting', () => {
        expect(() => parse('a'.repeat(4 * 1024 * 1024 + 1))).toThrowError(expect.objectContaining({ code: 'PAYLOAD_TOO_LARGE' }) as Error);
        const deep = '<a>'.repeat(65) + '</a>'.repeat(65);
        expect(() => parse(deep)).toThrowError(expect.objectContaining({ code: 'DEPTH_EXCEEDED' }) as Error);
    });

    it('returns an empty document for blank input', () => {
        expect(parse('').documentElement).toBeNull();
        expect(parse('  \n ').documentElement).toBeNull();
    });

    it('never imports @xmldom/xmldom from the lyrics parser or package.json', () => {
        const parserSource = readFileSync(new URL('../../../../src/utils/lyrics/parserCore.ts', import.meta.url), 'utf8');
        const manifest = readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8');
        expect(parserSource).not.toContain('@xmldom/xmldom');
        expect(manifest).not.toContain('@xmldom/xmldom');
    });

    it('never imports axios or @xmldom/xmldom anywhere in first-party runtime code (src/, electron/, shared/)', () => {
        const root = fileURLToPath(new URL('../../../../', import.meta.url));
        for (const dir of ['src', 'electron', 'shared']) {
            const files = readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' }).filter((entry) => /\.(?:ts|tsx|cjs|mjs|js)$/.test(entry));
            expect(files.length).toBeGreaterThan(0);
            for (const file of files) {
                expect(readFileSync(path.join(root, dir, file), 'utf8'), `${dir}/${file}`).not.toMatch(forbiddenHttpImport);
            }
        }
    });

    it('the ratchet itself catches side-effect, subpath, dynamic and require imports, and lets look-alike names through', () => {
        const caught = [
            "import axios from 'axios';",
            'import { isAxiosError } from "axios";',
            "import 'axios';",
            "import 'axios/lib/core/Axios.js';",
            "import axios from 'axios/index.js';",
            "const axios = require('axios');",
            "require('axios/lib/core/Axios.js')",
            "const mod = await import('@xmldom/xmldom');",
            "export * from '@xmldom/xmldom/dom-parser';",
            "import { DOMParser } from '@xmldom/xmldom';",
            "import axios from'axios';",
        ];
        const allowed = [
            "import axiosHooks from './axiosHooks';",
            "import { get } from '../axios';",
            "const local = require('./axios.cjs');",
            "import { parse } from '@xmldom/xmldom-x';",
            "const name = 'axios';",
            "const from = 'axios';",
            '// 只是文字里提到 axios',
        ];
        for (const source of caught) expect(source, source).toMatch(forbiddenHttpImport);
        for (const source of allowed) expect(source, source).not.toMatch(forbiddenHttpImport);
    });
});

describe('electron/mainLocale.cjs', () => {
    const require = createRequire(import.meta.url);
    const module = require('../../../../electron/mainLocale.cjs') as MainLocaleModule;

    it('normalizes Chinese, English, Vietnamese and Indonesian BCP 47 tags', () => {
        expect(module.normalizeMainLocaleKey('zh-CN')).toBe('zh-CN');
        expect(module.normalizeMainLocaleKey('zh-TW')).toBe('zh-TW');
        expect(module.normalizeMainLocaleKey('zh-Hant-TW')).toBe('zh-TW');
        expect(module.normalizeMainLocaleKey('zh-HK')).toBe('zh-TW');
        expect(module.normalizeMainLocaleKey('zh')).toBe('zh-CN');
        expect(module.normalizeMainLocaleKey('en-US')).toBe('en');
        expect(module.normalizeMainLocaleKey('in')).toBe('in');
        expect(module.normalizeMainLocaleKey('id-ID')).toBe('in');
        expect(module.normalizeMainLocaleKey('vi-VN')).toBe('vi');
        expect(module.normalizeMainLocaleKey('ja')).toBeNull();
        expect(module.normalizeMainLocaleKey('')).toBeNull();
        expect(module.normalizeMainLocaleKey(undefined)).toBeNull();
    });

    it('ships five aligned locale dictionaries', () => {
        expect(Object.keys(module.mainLocale).sort()).toEqual(['en', 'in', 'vi', 'zh-CN', 'zh-TW']);
        for (const locale of Object.values(module.mainLocale)) {
            expect(locale.crashTitle).toBeTruthy();
            expect(locale.trayQuit).toBeTruthy();
        }
    });

    it('prefers the stored setting and falls back to system locale', () => {
        const stored = module.createMainLocaleResolver({ store: { get: () => 'vi' }, app: {} });
        expect(stored.getMainLocaleKey()).toBe('vi');
        expect(stored.getMainLocale().dockPause).toBe('Tạm dừng');

        const system = module.createMainLocaleResolver({
            store: { get: () => 'fr' },
            app: { getPreferredSystemLanguages: () => ['zh-TW'], getLocale: () => 'en-US' },
        });
        expect(system.getMainLocaleKey()).toBe('zh-TW');

        const appLocale = module.createMainLocaleResolver({ store: { get: () => undefined }, app: { getLocale: () => 'en-US' } });
        expect(appLocale.getMainLocaleKey()).toBe('en');

        const fallback = module.createMainLocaleResolver({ store: { get: () => 'fr' }, app: { getLocale: () => 'ja-JP' } });
        expect(fallback.getMainLocaleKey()).toBe('en');
    });
});
