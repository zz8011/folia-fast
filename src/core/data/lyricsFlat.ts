// src/core/data/lyricsFlat.ts
// 扁平 Float64Array 歌词时间轴 + 单调游标 + 零依赖 LRC/TTML 扫描器。零第三方依赖、零 DOMParser。
import { FoliaContractError, type FoliaErrorCode } from '../kernel/index.ts';

const TEXT_ENCODER = new TextEncoder();
const MAX_LRC_BYTES = 1024 * 1024;
const MAX_TTML_BYTES = 1024 * 1024;
const LRC_TIME_PATTERN = /\[(\d{1,3}):(\d{1,2})(?:\.(\d{2,3}))?\]/g;
const TTML_TIME_HMS = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d{1,3})?)$/;
const TTML_TIME_MINUTES = /^(\d+):(\d{1,2}(?:\.\d{1,3})?)$/;

export interface LyricLine {
    startMs: number;
    endMs: number;
    text: string;
}

export interface LyricsFlat {
    readonly startMs: Float64Array;
    readonly endMs: Float64Array;
    readonly lineIndex: Uint32Array;
    readonly texts: readonly string[];
    readonly length: number;
}

export interface LyricCursor {
    readonly flat: LyricsFlat;
    locate(timeMs: number): number;
    reset(): void;
}

function fail(field: string, message: string, fixExample: string, code: FoliaErrorCode = 'INVALID_ARGUMENT'): never {
    throw new FoliaContractError({ code, field, message, fixExample });
}

function assertNonBlank(value: unknown, field: string): asserts value is string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        fail(field, `${field} must be a non-blank string`, `{ "${field}": "text" }`);
    }
}

function assertBytes(value: string, maxBytes: number, field: string): void {
    const bytes = TEXT_ENCODER.encode(value).byteLength;
    if (bytes > maxBytes) {
        throw new FoliaContractError({
            code: 'PAYLOAD_TOO_LARGE',
            field,
            message: `${field} exceeds the ${maxBytes} byte budget`,
            fixExample: 'Split the input or raise the byte budget.',
        });
    }
}

function assertTimestamp(value: unknown, field: string): asserts value is number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        fail(field, `${field} must be a finite non-negative millisecond timestamp`, `{ "${field}": 1000 }`);
    }
}

// 对乱序输入稳定排序（排序键 startMs + 原始下标），NaN/Inf/负时间戳直接结构化拒绝。
export function createLyricsFlat(lines: readonly LyricLine[]): LyricsFlat {
    const n = lines.length;
    for (let i = 0; i < n; i += 1) {
        const raw = lines[i] as unknown;
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            fail(`lines[${i}]`, `lines[${i}] must be a lyric line object`, '{ startMs: 0, endMs: 1000, text: "词" }');
        }
        const line = raw as Record<string, unknown>;
        const startMs = line.startMs;
        const endMs = line.endMs;
        assertTimestamp(startMs, `lines[${i}].startMs`);
        assertTimestamp(endMs, `lines[${i}].endMs`);
        if (typeof line.text !== 'string') {
            fail(`lines[${i}].text`, `lines[${i}].text must be a string`, '{ text: "词" }');
        }
        if (endMs < startMs) {
            fail(`lines[${i}].endMs`, `lines[${i}].endMs must be >= startMs (${startMs})`, '{ startMs: 0, endMs: 1000, text: "词" }');
        }
    }
    const order = new Array<number>(n);
    for (let i = 0; i < n; i += 1) order[i] = i;
    order.sort((a, b) => lines[a].startMs - lines[b].startMs || a - b);
    const startMs = new Float64Array(n);
    const endMs = new Float64Array(n);
    const lineIndex = new Uint32Array(n);
    const texts = new Array<string>(n);
    for (let i = 0; i < n; i += 1) {
        const src = order[i];
        startMs[i] = lines[src].startMs;
        endMs[i] = lines[src].endMs;
        lineIndex[i] = src;
        texts[i] = lines[src].text;
    }
    return { startMs, endMs, lineIndex, texts, length: n };
}

// 双模式定位：顺序播放单调增量 O(1) 均摊，回拨/seek 退化二分 O(log N)，永不错位。
export function createLyricCursor(flat: LyricsFlat): LyricCursor {
    const { startMs } = flat;
    const n = flat.length;
    let pointer = 0;

    const locate = (timeMs: number): number => {
        if (!Number.isFinite(timeMs)) {
            fail('timeMs', 'timeMs must be a finite millisecond timestamp', 'cursor.locate(1000)');
        }
        if (n === 0 || timeMs < 0) {
            pointer = 0;
            return -1;
        }
        if (timeMs >= startMs[pointer]) {
            while (pointer + 1 < n && startMs[pointer + 1] <= timeMs) pointer += 1;
            return pointer;
        }
        let lo = 0;
        let hi = n;
        let found = -1;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (startMs[mid] <= timeMs) {
                found = mid;
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        pointer = found === -1 ? 0 : found;
        return found;
    };

    return {
        flat,
        locate,
        reset: () => {
            pointer = 0;
        },
    };
}

// 解析 LRC 时间戳：mm:ss.xx（厘秒）与 mm:ss.xxx（毫秒），秒数越界即结构化拒绝。
function parseLrcStamp(stamp: string): number {
    const body = stamp.slice(1, -1);
    const colon = body.indexOf(':');
    const minutes = Number(body.slice(0, colon));
    const rest = body.slice(colon + 1);
    const dot = rest.indexOf('.');
    const seconds = Number(dot === -1 ? rest : rest.slice(0, dot));
    const fracText = dot === -1 ? '' : rest.slice(dot + 1);
    if (!Number.isInteger(minutes) || minutes < 0) fail('lrcText', `${stamp} has invalid minutes`, '[00:01.00]词', 'PARSE_ERROR');
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 59) fail('lrcText', `${stamp} has seconds outside [0, 59]`, '[00:01.00]词', 'PARSE_ERROR');
    let fracMs = 0;
    if (fracText.length === 2) fracMs = Number(fracText) * 10;
    else if (fracText.length === 3) fracMs = Number(fracText);
    else if (fracText.length !== 0) fail('lrcText', `${stamp} needs 2-digit centiseconds or 3-digit milliseconds`, '[00:01.00]词', 'PARSE_ERROR');
    return minutes * 60000 + seconds * 1000 + fracMs;
}

// 零依赖 LRC 扫描器：多时间戳行展开、元数据行跳过、字节上限与非法时间戳校验。
export function parseLrcToFlat(lrcText: string): LyricsFlat {
    assertNonBlank(lrcText, 'lrcText');
    assertBytes(lrcText, MAX_LRC_BYTES, 'lrcText');
    const lines: LyricLine[] = [];
    for (const raw of lrcText.split(/\r?\n/)) {
        if (raw.trim() === '') continue;
        const stamps = raw.match(LRC_TIME_PATTERN);
        if (stamps === null || stamps.length === 0) continue;
        const text = raw.replace(LRC_TIME_PATTERN, '').trim();
        if (text === '') continue;
        for (const stamp of stamps) {
            const startMs = parseLrcStamp(stamp);
            lines.push({ startMs, endMs: startMs, text });
        }
    }
    if (lines.length === 0) {
        fail('lrcText', 'LRC must contain at least one [mm:ss.xx] lyric line', '[00:01.00]第一句', 'PARSE_ERROR');
    }
    const flat = createLyricsFlat(lines);
    // LRC 没有行结束时间：用下一行开始时间回填 endMs，最后一行保持点状。
    for (let i = 0; i < flat.length - 1; i += 1) flat.endMs[i] = flat.startMs[i + 1];
    return flat;
}

function parseSecondsFraction(text: string): number {
    const dot = text.indexOf('.');
    const seconds = Number(dot === -1 ? text : text.slice(0, dot));
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 59) {
        fail('xmlText', `${text} has a seconds component outside [0, 59]`, 'begin="00:01.500"', 'PARSE_ERROR');
    }
    if (dot === -1) return seconds * 1000;
    const digits = text.slice(dot + 1).slice(0, 3);
    return seconds * 1000 + Number(digits) * (10 ** (3 - digits.length));
}

// 解析 TTML 时间：hh:mm:ss.mmm / mm:ss.mmm / 12.5s / 12500ms，拒绝负值与越界。
function parseTtmlTime(value: string): number {
    const v = value.trim();
    const lower = v.toLowerCase();
    let ms: number;
    if (lower.endsWith('ms')) {
        ms = Number(v.slice(0, -2));
    } else if (lower.endsWith('s')) {
        ms = Number(v.slice(0, -1)) * 1000;
    } else {
        const hms = v.match(TTML_TIME_HMS);
        if (hms !== null) {
            const hours = Number(hms[1]);
            const minutes = Number(hms[2]);
            if (minutes > 59) fail('xmlText', `${v} has minutes outside [0, 59]`, 'begin="01:02:03.500"', 'PARSE_ERROR');
            ms = hours * 3600000 + minutes * 60000 + parseSecondsFraction(hms[3]);
        } else {
            const mm = v.match(TTML_TIME_MINUTES);
            if (mm === null) fail('xmlText', `${v} is not a TTML time (hh:mm:ss.mmm / mm:ss.mmm / 12.5s / 12500ms)`, 'begin="12.5s"', 'PARSE_ERROR');
            ms = Number(mm[1]) * 60000 + parseSecondsFraction(mm[2]);
        }
    }
    if (!Number.isFinite(ms) || ms < 0) fail('xmlText', `${value} is not a finite non-negative TTML time`, 'begin="12.5s"', 'PARSE_ERROR');
    return ms;
}

function readAttr(tag: string, name: string): string | null {
    const match = tag.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i'));
    return match === null ? null : match[1];
}

function stripXmlTags(text: string): string {
    let out = '';
    let i = 0;
    while (i < text.length) {
        if (text[i] === '<') {
            const close = text.indexOf('>', i);
            if (close === -1) {
                out += text.slice(i);
                break;
            }
            i = close + 1;
        } else {
            out += text[i];
            i += 1;
        }
    }
    return out;
}

function codePointFromReference(digits: string, radix: number): string {
    const value = Number.parseInt(digits, radix);
    if (!Number.isFinite(value) || value < 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
        fail('xmlText', `&#${digits}; is not a valid Unicode character reference`, '&#x4E2D;', 'PARSE_ERROR');
    }
    return String.fromCodePoint(value);
}

// 实体反转义：数值引用优先，&lt;/&gt; 等先解，&amp; 最后解，避免 &amp;lt; 被二次拆解成 <。
function decodeXmlEntities(text: string): string {
    let out = text;
    out = out.replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => codePointFromReference(hex, 16));
    out = out.replace(/&#([0-9]+);/g, (_match, dec: string) => codePointFromReference(dec, 10));
    out = out.replace(/&lt;/g, '<');
    out = out.replace(/&gt;/g, '>');
    out = out.replace(/&quot;/g, '"');
    out = out.replace(/&apos;/g, "'");
    out = out.replace(/&amp;/g, '&');
    return out;
}

// 纯状态机/词法扫描的零依赖 TTML 解析：拒 DTD/ENTITY（XXE 防线）、拒超长/未闭合/越界。
export function parseTtmlToFlat(xmlText: string): LyricsFlat {
    assertNonBlank(xmlText, 'xmlText');
    assertBytes(xmlText, MAX_TTML_BYTES, 'xmlText');
    const upper = xmlText.toUpperCase();
    if (upper.includes('<!DOCTYPE') || upper.includes('<!ENTITY')) {
        fail('xmlText', 'TTML must not contain <!DOCTYPE / <!ENTITY (XXE defense)', 'Remove DTD declarations before parsing.', 'PARSE_ERROR');
    }
    const lines: LyricLine[] = [];
    let pos = 0;
    while (pos < xmlText.length) {
        const open = xmlText.indexOf('<p', pos);
        if (open === -1) break;
        const tagEnd = xmlText.indexOf('>', open);
        if (tagEnd === -1) fail('xmlText', 'TTML <p> tag must close with >', '<p begin="0s" end="1s">词</p>', 'PARSE_ERROR');
        const tag = xmlText.slice(open, tagEnd + 1);
        if (tag.trimEnd().endsWith('/>')) {
            pos = tagEnd + 1;
            continue;
        }
        const close = xmlText.indexOf('</p>', tagEnd + 1);
        if (close === -1) fail('xmlText', 'TTML <p> element must be closed by </p>', '<p begin="0s" end="1s">词</p>', 'PARSE_ERROR');
        const begin = readAttr(tag, 'begin');
        const end = readAttr(tag, 'end');
        if (begin === null || end === null) {
            fail('xmlText', 'TTML <p> must carry begin="..." and end="..."', '<p begin="0s" end="1s">词</p>', 'PARSE_ERROR');
        }
        const beginMs = parseTtmlTime(begin);
        const endMs = parseTtmlTime(end);
        if (endMs < beginMs) fail('xmlText', `end time (${end}) must be >= begin time (${begin})`, '<p begin="0s" end="1s">词</p>', 'PARSE_ERROR');
        const text = decodeXmlEntities(stripXmlTags(xmlText.slice(tagEnd + 1, close))).trim();
        if (text !== '') lines.push({ startMs: beginMs, endMs: endMs, text });
        pos = close + 4;
    }
    if (lines.length === 0) {
        fail('xmlText', 'TTML must contain at least one <p begin="..." end="..."> line', '<p begin="0s" end="1s">词</p>', 'PARSE_ERROR');
    }
    return createLyricsFlat(lines);
}
