// 内核错误契约：错误码单一来源、结构化契约错误、字段拼写纠错与任意抛出物归一。

function errorTuple<C extends string>(code: C, httpStatus: number, exitCode: number, legacyCode: string) {
    return Object.freeze({ code, httpStatus, exitCode, legacyCode });
}

export const CANONICAL_ERROR_TABLE = Object.freeze({
    INVALID_ARGUMENT: errorTuple('INVALID_ARGUMENT', 400, 2, 'E_INVALID_ARGUMENT'),
    INVALID_SCHEMA: errorTuple('INVALID_SCHEMA', 400, 3, 'E_INVALID_SCHEMA'),
    PROTOTYPE_POLLUTION: errorTuple('PROTOTYPE_POLLUTION', 400, 4, 'E_PROTOTYPE_POLLUTION'),
    PAYLOAD_TOO_LARGE: errorTuple('PAYLOAD_TOO_LARGE', 413, 5, 'E_PAYLOAD_TOO_LARGE'),
    DEPTH_EXCEEDED: errorTuple('DEPTH_EXCEEDED', 400, 6, 'E_DEPTH_EXCEEDED'),
    TIMEOUT: errorTuple('TIMEOUT', 504, 7, 'E_TIMEOUT'),
    NETWORK_ERROR: errorTuple('NETWORK_ERROR', 502, 8, 'E_NETWORK_ERROR'),
    PARSE_ERROR: errorTuple('PARSE_ERROR', 400, 9, 'E_PARSE_ERROR'),
    STATE_CONFLICT: errorTuple('STATE_CONFLICT', 409, 10, 'E_STATE_CONFLICT'),
    CAPABILITY_UNSUPPORTED: errorTuple('CAPABILITY_UNSUPPORTED', 501, 11, 'E_CAPABILITY_UNSUPPORTED'),
    RESOURCE_DISPOSED: errorTuple('RESOURCE_DISPOSED', 410, 12, 'E_RESOURCE_DISPOSED'),
    INTERNAL_INVARIANT: errorTuple('INTERNAL_INVARIANT', 500, 13, 'E_INTERNAL_INVARIANT'),
});

export type FoliaErrorCode = keyof typeof CANONICAL_ERROR_TABLE;
export type ErrorTuple = (typeof CANONICAL_ERROR_TABLE)[FoliaErrorCode];

export interface FoliaContractErrorOptions {
    code?: FoliaErrorCode;
    message?: string;
    field?: string;
    path?: string;
    received?: unknown;
    expected?: unknown;
    fixExample?: string;
    hint?: string;
    recovery?: string;
    cause?: unknown;
}

const MAX_PREVIEW = 120;
const MAX_MESSAGE = 512;

function truncate(text: string, max: number): string {
    return text.length <= max ? text : `${text.slice(0, max)}…(${text.length} chars)`;
}

// 统一凭据脱敏真值：errors.ts 与 log.ts 共用同一套键名识别与文本脱敏，杜绝双份漂移。
const SENSITIVE_KEY_WORDS = [
    'token', 'cookie', 'password', 'passwd', 'pwd', 'secret',
    'authorization', 'signature', 'session', 'credential',
] as const;

const API_KEY_PATTERN = /api[_-]?key/;

// 不区分大小写识别敏感键名：token/cookie/password 等作为词段或后缀出现即命中，普通业务键不误伤。
export function isSensitiveKey(key: string): boolean {
    if (typeof key !== 'string') return false;
    const lower = key.toLowerCase();
    if (API_KEY_PATTERN.test(lower)) return true;
    return SENSITIVE_KEY_WORDS.some((word) => lower.includes(word));
}

const FIELD_PATH_SEGMENT_PATTERN = /[.[\]/'"]+/;

// 字段与路径敏感判定：按路径分隔符拆段后复用敏感键匹配，任一段命中即视为敏感。
export function isSensitiveFieldPath(field?: string | null, path?: string | null): boolean {
    for (const candidate of [field, path]) {
        if (typeof candidate !== 'string' || candidate.length === 0) continue;
        for (const segment of candidate.split(FIELD_PATH_SEGMENT_PATTERN)) {
            if (segment.length > 0 && isSensitiveKey(segment)) return true;
        }
    }
    return false;
}

const AUTH_SCHEME_PATTERN = /\b(Authorization\s*:\s*)?(Bearer|Basic)\s+[A-Za-z0-9_.~+/=-]+/gi;
const COOKIE_HEADER_PATTERN = /\b(Set-Cookie|Cookie)\s*:\s*("(?:\\.|[^"\\])*"|[^\r\n]*)/gi;
const COOKIE_ASSIGNMENT_PATTERN = /\b(cookie)\s*=\s*("(?:\\.|[^"\\])*"|[^\r\n]*)/gi;
const JSON_PAIR_PATTERN = /"((?:\\.|[^"\\])*)"\s*:\s*"((?:\\.|[^"\\])*)"/g;
const JSON_NONSTRING_PAIR_PATTERN = /"((?:\\.|[^"\\])*)"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)\b/g;
const SINGLE_QUOTED_PAIR_PATTERN = /'((?:\\.|[^'\\])*)'\s*:\s*'((?:\\.|[^'\\])*)'/g;
const KEY_VALUE_PATTERN = /([A-Za-z][A-Za-z0-9_-]*)\s*([=:])(?!\/\/)\s*("[^"]*"|'[^']*'|[^\s,;&}]+)/g;

// 文本脱敏：遮蔽 Bearer/Basic 凭据、Cookie 整段、JSON 引号写法（含非字符串值）、单引号写法与 key=value 赋值。
export function redactSensitiveText(text: string): string {
    if (typeof text !== 'string' || text.length === 0) return '';
    let output = text;
    output = output.replace(AUTH_SCHEME_PATTERN, '$1$2 [REDACTED]');
    output = output.replace(COOKIE_HEADER_PATTERN, '$1: [REDACTED]');
    output = output.replace(COOKIE_ASSIGNMENT_PATTERN, '$1=[REDACTED]');
    output = output.replace(JSON_PAIR_PATTERN, (match, key: string) =>
        (isSensitiveKey(key) ? `"${key}": "[REDACTED]"` : match));
    output = output.replace(JSON_NONSTRING_PAIR_PATTERN, (match, key: string) =>
        (isSensitiveKey(key) ? `"${key}": "[REDACTED]"` : match));
    output = output.replace(SINGLE_QUOTED_PAIR_PATTERN, (match, key: string) =>
        (isSensitiveKey(key) ? `'${key}': '[REDACTED]'` : match));
    output = output.replace(KEY_VALUE_PATTERN, (match, key: string, separator: string) =>
        (isSensitiveKey(key) ? `${key}${separator}[REDACTED]` : match));
    return output;
}

// 预览值结构脱敏：递归对象/数组（保留防环），敏感键名直接替换，普通字符串跑文本脱敏，最后再兜底一遍。
function sanitizePreview(value: unknown, seen: WeakSet<object>): unknown {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string') return redactSensitiveText(value);
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return `${value}n`;
    if (typeof value === 'function') return '[function]';
    if (typeof value === 'symbol') return '[symbol]';
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
        if (Array.isArray(value)) return value.map((item) => sanitizePreview(item, seen));
        const plain: Record<string, unknown> = {};
        for (const key of Object.keys(value)) {
            const rendered = isSensitiveKey(key) ? '[REDACTED]' : sanitizePreview((value as Record<string, unknown>)[key], seen);
            Object.defineProperty(plain, key, { value: rendered, enumerable: true, configurable: true, writable: true });
        }
        return plain;
    } finally {
        seen.delete(value);
    }
}

// JSON.stringify 的 TS 声明只写 string，运行时对不可序列化的值会返回 undefined，这里显式保留真实的可空类型。
function stringifyMaybeUndefined(value: unknown): string | undefined {
    return JSON.stringify(value);
}

function previewValue(value: unknown): unknown {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string') return truncate(redactSensitiveText(value), MAX_PREVIEW);
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return `${value}n`;
    if (typeof value === 'function') return '[function]';
    if (typeof value === 'symbol') return '[symbol]';
    try {
        const sanitized = sanitizePreview(value, new WeakSet());
        const json = stringifyMaybeUndefined(sanitized);
        return truncate(redactSensitiveText(json ?? '[unserializable]'), MAX_PREVIEW);
    } catch {
        return '[unserializable]';
    }
}

// 结构化契约错误：调用方拿到它就能直接定位字段、取值、期望与修复方式。
export class FoliaContractError extends Error {
    readonly code: FoliaErrorCode;
    readonly httpStatus: number;
    readonly exitCode: number;
    readonly legacyCode: string;
    readonly field: string | null;
    readonly path: string | null;
    readonly received: unknown;
    readonly expected: unknown;
    readonly fixExample: string | null;
    readonly hint: string | null;
    readonly recovery: string | null;
    readonly cause: unknown;

    constructor(options: FoliaContractErrorOptions = {}) {
        const code = options.code ?? 'INTERNAL_INVARIANT';
        const tuple = CANONICAL_ERROR_TABLE[code];
        super(options.message ?? `${code} (HTTP ${tuple.httpStatus} / exit ${tuple.exitCode} / ${tuple.legacyCode})`);
        this.name = 'FoliaContractError';
        this.code = code;
        this.httpStatus = tuple.httpStatus;
        this.exitCode = tuple.exitCode;
        this.legacyCode = tuple.legacyCode;
        this.field = options.field ?? null;
        this.path = options.path ?? null;
        this.received = options.received;
        this.expected = options.expected;
        this.fixExample = options.fixExample ?? null;
        this.hint = options.hint ?? null;
        this.recovery = options.recovery ?? null;
        this.cause = options.cause;
        Object.freeze(this);
    }

    // 安全序列化：截断超长原始值并脱敏，绝不会把凭据整段写进日志或响应。
    toJSON(): Record<string, unknown> {
        const cause = this.cause;
        return {
            name: this.name,
            code: this.code,
            httpStatus: this.httpStatus,
            exitCode: this.exitCode,
            legacyCode: this.legacyCode,
            message: truncate(redactSensitiveText(this.message), MAX_MESSAGE),
            field: this.field,
            path: this.path,
            received: isSensitiveFieldPath(this.field, this.path) ? '[REDACTED]' : previewValue(this.received),
            expected: previewValue(this.expected),
            fixExample: this.fixExample === null ? null : truncate(redactSensitiveText(this.fixExample), MAX_MESSAGE),
            hint: this.hint === null ? null : truncate(redactSensitiveText(this.hint), MAX_MESSAGE),
            recovery: this.recovery === null ? null : truncate(redactSensitiveText(this.recovery), MAX_MESSAGE),
            cause: cause instanceof Error
                ? { name: cause.name, message: truncate(redactSensitiveText(cause.message), MAX_MESSAGE) }
                : previewValue(cause),
        };
    }
}

export function levenshtein(a: string, b: string): number {
    if (a === b) return 0;
    if (a.length === 0) return b.length;
    if (b.length === 0) return a.length;
    let previous: number[] = Array.from({ length: b.length + 1 }, (_unused, index) => index);
    for (let i = 1; i <= a.length; i += 1) {
        const current: number[] = [i];
        for (let j = 1; j <= b.length; j += 1) {
            current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        previous = current;
    }
    return previous[b.length];
}

// 未知键纠错：编辑距离不超过 2 才算可信建议，否则宁可说“没有相近项”。
export function suggestField(input: string, candidates: Iterable<string>): string | null {
    const target = input.toLowerCase();
    let best: string | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
        const distance = levenshtein(target, candidate.toLowerCase());
        if (distance < bestDistance) {
            bestDistance = distance;
            best = candidate;
        }
        if (distance === 0) break;
    }
    return best !== null && bestDistance <= 2 ? best : null;
}

export interface FoliaErrorFallback {
    code?: FoliaErrorCode;
    field?: string;
    path?: string;
    hint?: string;
    recovery?: string;
}

// 任意裸 Error / 字符串 / 对象抛出物都确定性归一，永不返回 null 或静默吞错。
export function toFoliaError(error: unknown, fallback: FoliaErrorFallback = {}): FoliaContractError {
    if (error instanceof FoliaContractError) return error;
    const code = fallback.code ?? 'INTERNAL_INVARIANT';
    if (error instanceof Error) {
        return new FoliaContractError({
            code,
            field: fallback.field,
            path: fallback.path,
            received: error.name,
            expected: 'a FoliaContractError',
            hint: fallback.hint ?? 'A non-contract error escaped an internal boundary.',
            recovery: fallback.recovery ?? 'Inspect the cause stack and convert this call site to throw FoliaContractError.',
            message: truncate(redactSensitiveText(error.message || error.name), MAX_MESSAGE),
            cause: error,
        });
    }
    const rendered = isSensitiveFieldPath(fallback.field, fallback.path)
        ? 'Non-Error thrown: [REDACTED]'
        : typeof error === 'string'
            ? `Non-Error thrown: ${truncate(redactSensitiveText(error), MAX_PREVIEW)}`
            : `Non-Error thrown: ${String(previewValue(error))}`;
    return new FoliaContractError({
        code,
        field: fallback.field,
        path: fallback.path,
        received: error,
        expected: 'a FoliaContractError',
        hint: fallback.hint ?? 'Code threw a non-Error value, which loses stack and error-code context.',
        recovery: fallback.recovery ?? 'Throw an Error (preferably FoliaContractError) at the original site.',
        message: rendered,
    });
}
