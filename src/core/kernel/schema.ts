// 内核 Schema 防线：原型污染 / 深度 / 循环引用拦截，Fail-Fast 校验器与安全 JSON 解析。
import { FoliaContractError, isSensitiveFieldPath, redactSensitiveText, suggestField, type FoliaErrorCode } from './errors.ts';

export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function isUnsafeKey(key: string): boolean {
    return FORBIDDEN_KEYS.has(key);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object') return false;
    const prototype = Object.getPrototypeOf(value) as object | null;
    return prototype === Object.prototype || prototype === null;
}

export function escapeJsonPointer(token: string): string {
    return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function joinPointer(base: string, token: string | number): string {
    return `${base}/${escapeJsonPointer(String(token))}`;
}

export interface FieldMeta {
    field: string;
    path?: string;
    fixExample?: string;
    hint?: string;
    recovery?: string;
}

interface RaiseDetail {
    message: string;
    received?: unknown;
    expected?: unknown;
    fixExample?: string;
    hint?: string;
    recovery?: string;
}

function raise(code: FoliaErrorCode, meta: FieldMeta, detail: RaiseDetail): never {
    throw new FoliaContractError({
        code,
        field: meta.field,
        path: meta.path ?? joinPointer('', meta.field),
        message: detail.message,
        received: detail.received,
        expected: detail.expected,
        fixExample: meta.fixExample ?? detail.fixExample,
        hint: detail.hint ?? meta.hint,
        recovery: detail.recovery ?? meta.recovery ?? 'Fix the input at the call site; retrying the same value cannot succeed.',
    });
}

// 格式化出错时的实参摘要：敏感字段或路径直接遮蔽，避免明文凭据进入错误消息。
function receivedText(value: unknown, meta?: Pick<FieldMeta, 'field' | 'path'>): string {
    if (meta !== undefined && isSensitiveFieldPath(meta.field, meta.path)) return '[REDACTED]';
    if (typeof value === 'string') {
        const safe = redactSensitiveText(value);
        return `string("${safe.length > 40 ? `${safe.slice(0, 40)}…` : safe}")`;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
    let rendered: string;
    try {
        rendered = String(value);
    } catch {
        try {
            rendered = Object.prototype.toString.call(value);
        } catch {
            rendered = '[unprintable]';
        }
    }
    return `${typeof value}(${rendered})`;
}

function exampleNumber(min: number, max: number): number {
    if (Number.isFinite(min)) return min;
    if (Number.isFinite(max)) return max;
    return 0;
}

export function assertFiniteRange(value: unknown, min: number, max: number, meta: FieldMeta): asserts value is number {
    const expected = `finite number in [${min}, ${max}]`;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        raise('INVALID_ARGUMENT', meta, {
            message: `${meta.field} must be a ${expected}; received ${receivedText(value, meta)}`, received: value, expected,
            fixExample: meta.fixExample ?? `{ "${meta.field}": ${exampleNumber(min, max)} }`,
            hint: 'NaN and Infinity are never valid; out-of-range values are rejected, not clamped silently.',
        });
    }
}

export function assertIntRange(value: unknown, min: number, max: number, meta: FieldMeta): asserts value is number {
    const expected = `integer in [${min}, ${max}]`;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        raise('INVALID_ARGUMENT', meta, {
            message: `${meta.field} must be an ${expected}; received ${receivedText(value, meta)}`, received: value, expected,
            fixExample: meta.fixExample ?? `{ "${meta.field}": ${Math.trunc(exampleNumber(min, max))} }`,
            hint: 'Use Math.trunc() or Math.round() before passing the value if the source is fractional.',
        });
    }
}

export function assertNonEmptyString(value: unknown, maxLen: number, meta: FieldMeta): asserts value is string {
    const expected = `non-blank string of at most ${maxLen} UTF-8 bytes`;
    if (typeof value !== 'string' || value.trim().length === 0 || new TextEncoder().encode(value).byteLength > maxLen) {
        raise('INVALID_ARGUMENT', meta, {
            message: `${meta.field} must be a ${expected}; received ${receivedText(value, meta)}`, received: value, expected,
            fixExample: meta.fixExample ?? `{ "${meta.field}": "<value>" }`,
            hint: typeof value === 'string' && value.trim().length > 0 ? 'The string exceeds the byte budget; trim it first.' : 'Whitespace-only strings are treated as empty.',
        });
    }
}

export function assertOneOf<T>(value: unknown, allowed: readonly T[], meta: FieldMeta): asserts value is T {
    if (!allowed.includes(value as T)) {
        const suggestion = typeof value === 'string' ? suggestField(value, allowed.filter((item) => typeof item === 'string').map(String)) : null;
        raise('INVALID_ARGUMENT', meta, {
            message: `${meta.field} must be one of ${JSON.stringify(allowed)}; received ${receivedText(value, meta)}`, received: value, expected: allowed,
            fixExample: meta.fixExample ?? `{ "${meta.field}": ${JSON.stringify(allowed[0])} }`,
            hint: suggestion === null ? 'No close match among the allowed values.' : `Did you mean "${suggestion}"?`,
        });
    }
}

export function assertMonotonicNonDecreasing(values: unknown, meta: FieldMeta): asserts values is readonly number[] {
    if (!Array.isArray(values)) {
        raise('INVALID_ARGUMENT', meta, {
            message: `${meta.field} must be an array of finite numbers; received ${receivedText(values, meta)}`, received: values,
            expected: 'array of finite numbers', fixExample: meta.fixExample ?? `{ "${meta.field}": [0, 1] }`,
        });
    }
    for (let index = 0; index < values.length; index += 1) {
        const current = values[index] as unknown;
        if (typeof current !== 'number' || !Number.isFinite(current)) {
            raise('INVALID_ARGUMENT', meta, {
                message: `${meta.field}[${index}] must be a finite number; received ${receivedText(current, meta)}`, received: current,
                expected: 'finite number', fixExample: meta.fixExample ?? `{ "${meta.field}": [0, 1] }`,
            });
        }
        const previous = index === 0 ? current : (values[index - 1] as number);
        if (current < previous) {
            const sensitive = isSensitiveFieldPath(meta.field, meta.path);
            throw new FoliaContractError({
                code: 'INVALID_ARGUMENT', field: `${meta.field}[${index}]`,
                path: joinPointer(meta.path ?? joinPointer('', meta.field), index),
                message: `${meta.field}[${index}] breaks monotonic non-decreasing order`, received: current,
                expected: sensitive ? 'monotonic non-decreasing numbers' : `>= ${previous}`,
                fixExample: meta.fixExample ?? (sensitive ? `{ "${meta.field}": "[REDACTED]" }` : `{ "${meta.field}": [${previous}, ${current}] }`),
                hint: 'Timelines and offsets must never move backwards.',
                recovery: meta.recovery ?? 'Sort the sequence or fix the producer that emitted a backwards step.',
            });
        }
    }
}

export interface CheckSafeKeysOptions {
    maxDepth?: number;
    allowedKeys?: readonly string[];
    path?: string;
}

// 递归拦截禁用键、深度超限与循环引用；allowedKeys 只约束根对象上的未知键。
export function checkSafeKeys(value: unknown, options: CheckSafeKeysOptions = {}): void {
    const maxDepth = options.maxDepth ?? 32;
    const basePath = options.path ?? '';
    const allowed = options.allowedKeys === undefined ? null : new Set(options.allowedKeys);
    const ancestors: object[] = [];

    const walk = (node: unknown, depth: number, path: string): void => {
        if (node === null || typeof node !== 'object') return;
        const level = depth + 1;
        if (level > maxDepth) {
            throw new FoliaContractError({
                code: 'DEPTH_EXCEEDED', field: 'depth', path: path || '/',
                message: `Input nesting exceeds maxDepth ${maxDepth} at ${path || '/'}`, received: `depth ${level}`, expected: `depth <= ${maxDepth}`,
                fixExample: 'Send a flat document or raise maxDepth deliberately.',
                hint: 'Hostile payloads use deep nesting to exhaust the stack; depth is counted per container.',
                recovery: 'Reject the payload upstream; do not parse it with a larger limit unless the producer is trusted.',
            });
        }
        if (ancestors.includes(node)) {
            throw new FoliaContractError({
                code: 'INVALID_SCHEMA', field: 'cycle', path: path || '/',
                message: `Circular reference detected at ${path || '/'}`, received: 'circular object', expected: 'acyclic JSON-compatible value',
                fixExample: 'Replace the back-reference with a plain id string.',
                hint: 'JSON has no notion of shared references; a cycle cannot be serialized.',
                recovery: 'Break the cycle before calling the kernel.',
            });
        }
        ancestors.push(node);
        try {
            const entries: Array<readonly [string, unknown]> = [];
            if (Array.isArray(node)) {
                for (let index = 0; index < node.length; index += 1) {
                    if (!(index in node)) continue;
                    entries.push([String(index), node[index]] as const);
                }
            } else {
                for (const key of Object.keys(node)) {
                    entries.push([key, (node as Record<string, unknown>)[key]] as const);
                }
            }
            for (const [key, child] of entries) {
                const childPath = joinPointer(path, key);
                if (isUnsafeKey(key)) {
                    throw new FoliaContractError({
                        code: 'PROTOTYPE_POLLUTION', field: key, path: childPath,
                        message: `Forbidden key "${key}" found at ${childPath}`, received: key, expected: 'keys other than __proto__ / constructor / prototype',
                        fixExample: '{"safe_key": <value>}',
                        hint: 'These keys can rewrite object prototypes or invoke constructors.',
                        recovery: 'Strip the key on the producer side; never sanitize by renaming it in place.',
                    });
                }
                if (allowed !== null && level === 1 && !Array.isArray(node) && !allowed.has(key)) {
                    const suggestion = suggestField(key, allowed);
                    throw new FoliaContractError({
                        code: 'INVALID_SCHEMA', field: key, path: childPath,
                        message: `Unknown field "${key}"${suggestion === null ? '' : `; did you mean "${suggestion}"?`}`, received: key, expected: Array.from(allowed),
                        fixExample: `{ "${suggestion ?? '<field>'}": <value> }`,
                        hint: suggestion === null ? `No allowed field is close to "${key}".` : `Did you mean "${suggestion}"?`,
                        recovery: 'Correct the spelling or add the field to the schema deliberately.',
                    });
                }
                walk(child, level, childPath);
            }
        } finally {
            ancestors.pop();
        }
    };

    walk(value, 0, basePath);
}

export interface SafeJsonParseOptions {
    maxBytes?: number;
    maxDepth?: number;
    path?: string;
}

const TEXT_ENCODER = new TextEncoder();

// 解析不可信 JSON：先卡字节数，再报半包/截断，最后做原型污染与深度检查。
export function safeJsonParse(raw: unknown, options: SafeJsonParseOptions = {}): unknown {
    const maxBytes = options.maxBytes ?? 1048576;
    const maxDepth = options.maxDepth ?? 32;
    const path = options.path ?? '';
    if (typeof raw !== 'string') {
        const rawPath = joinPointer(path, 'raw');
        throw new FoliaContractError({
            code: 'INVALID_ARGUMENT', field: 'raw', path: rawPath,
            message: `safeJsonParse expects a string; received ${receivedText(raw, { field: 'raw', path: rawPath })}`, received: raw, expected: 'string containing JSON',
            fixExample: 'safeJsonParse(JSON.stringify(payload))', hint: 'Pass the raw body as text; do not pre-parse it.',
            recovery: 'Fix the caller to hand over the untouched body.',
        });
    }
    const byteLength = TEXT_ENCODER.encode(raw).byteLength;
    if (byteLength > maxBytes) {
        throw new FoliaContractError({
            code: 'PAYLOAD_TOO_LARGE', field: 'raw', path: joinPointer(path, 'raw'),
            message: `Payload is ${byteLength} bytes, over the ${maxBytes} byte budget`, received: `${byteLength} bytes`, expected: `<= ${maxBytes} bytes`,
            fixExample: 'Stream the body or raise maxBytes for a trusted producer.',
            hint: 'Oversized payloads are rejected before parsing to avoid memory DoS.',
            recovery: 'Reject the request upstream; never parse an unbounded body.',
        });
    }
    if (raw.trim() === '') {
        throw new FoliaContractError({
            code: 'PARSE_ERROR', field: 'raw', path: joinPointer(path, 'raw'),
            message: 'Cannot parse empty JSON document', received: '"" (empty/whitespace)', expected: 'a complete JSON document',
            fixExample: '{}', hint: 'The producer wrote nothing; check the upstream request body.',
            recovery: 'Retry after the producer writes a full document.',
        });
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (cause) {
        throw new FoliaContractError({
            code: 'PARSE_ERROR', field: 'raw', path: joinPointer(path, 'raw'),
            message: `Malformed JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
            received: `${byteLength} bytes starting with "${raw.slice(0, 32)}"`, expected: 'a complete JSON document',
            fixExample: '{"a": 1}',
            hint: 'The body may be truncated or a partial write; verify the producer flushed the whole payload.',
            recovery: 'Retry the read after the writer finishes; never parse partial buffers.', cause,
        });
    }
    checkSafeKeys(parsed, { maxDepth, path });
    return parsed;
}
