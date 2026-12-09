// 内核事故拦截测试：原型污染、零文档纠错、凌晨三点日志、契约并发观测与零三方依赖守卫。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    CANONICAL_ERROR_TABLE,
    CONTRACT_VERSION,
    FoliaContractError,
    FORBIDDEN_KEYS,
    SAFETY_ANNOTATIONS,
    assertFiniteRange,
    assertIntRange,
    assertMonotonicNonDecreasing,
    assertNonEmptyString,
    assertOneOf,
    checkSafeKeys,
    createContractRegistry,
    createFlightRecorder,
    createTraceId,
    isPlainObject,
    isSensitiveFieldPath,
    isSensitiveKey,
    isUnsafeKey,
    levenshtein,
    redactSensitiveText,
    safeJsonParse,
    suggestField,
    toFoliaError,
} from '../../../../src/core/kernel/index.ts';
import type { FlightRecorder, LogRecord } from '../../../../src/core/kernel/index.ts';

function capture(run: () => unknown): FoliaContractError {
    try {
        run();
    } catch (error) {
        expect(error).toBeInstanceOf(FoliaContractError);
        return error as FoliaContractError;
    }
    throw new Error('expected a FoliaContractError to be thrown');
}

async function captureAsync(promise: Promise<unknown>): Promise<FoliaContractError> {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(FoliaContractError);
        return error as FoliaContractError;
    }
    throw new Error('expected a FoliaContractError rejection');
}

function throwingRecorder(): FlightRecorder {
    return {
        record(): Readonly<LogRecord> {
            throw new Error('recorder exploded');
        },
        dumpRecent: () => [],
        dumpByTrace: () => [],
        snapshotStats: () => Object.freeze({ capacity: 0, size: 0, written: 0, overwritten: 0, sink_errors: 0, last_ts_mono_ms: null }),
    };
}

function nestJson(levels: number): string {
    let document = '0';
    for (let index = 0; index < levels; index += 1) document = `{"a":${document}}`;
    return document;
}

describe('safety layer: prototype pollution and malformed payloads', () => {
    it('rejects __proto__ and constructor/prototype chains without polluting Object.prototype', () => {
        const protoPayload = capture(() => safeJsonParse('{"__proto__":{"polluted":true}}'));
        expect(protoPayload.code).toBe('PROTOTYPE_POLLUTION');
        expect(protoPayload.path).toBe('/__proto__');

        const constructorPayload = capture(() => safeJsonParse('{"constructor":{"prototype":{"x":1}}}'));
        expect(constructorPayload.code).toBe('PROTOTYPE_POLLUTION');
        expect(constructorPayload.path).toBe('/constructor');

        expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
        expect(FORBIDDEN_KEYS.has('__proto__')).toBe(true);
        expect(isUnsafeKey('prototype')).toBe(true);
        expect(isUnsafeKey('safe_key')).toBe(false);
    });

    it('rejects deep nesting, oversized payloads, truncated JSON and empty input', () => {
        expect(() => safeJsonParse(nestJson(32))).not.toThrow();
        const tooDeep = capture(() => safeJsonParse(nestJson(33)));
        expect(tooDeep.code).toBe('DEPTH_EXCEEDED');

        const oversized = capture(() => safeJsonParse(JSON.stringify({ a: 'x'.repeat(256) }), { maxBytes: 64 }));
        expect(oversized.code).toBe('PAYLOAD_TOO_LARGE');
        expect(oversized.expected).toBe('<= 64 bytes');

        const truncated = capture(() => safeJsonParse('{"a":1,'));
        expect(truncated.code).toBe('PARSE_ERROR');
        expect(truncated.hint).toContain('truncated');

        const empty = capture(() => safeJsonParse('   '));
        expect(empty.code).toBe('PARSE_ERROR');

        const wrongType = capture(() => safeJsonParse({ not: 'text' } as unknown));
        expect(wrongType.code).toBe('INVALID_ARGUMENT');
    });

    it('detects cycles and non-plain values instead of recursing forever', () => {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        expect(capture(() => checkSafeKeys(cyclic)).code).toBe('INVALID_SCHEMA');
        expect(isPlainObject({})).toBe(true);
        expect(isPlainObject(Object.create(null))).toBe(true);
        expect(isPlainObject(new Date())).toBe(false);
        expect(isPlainObject([])).toBe(false);
    });
});

describe('fail-fast validators: zero-doc spelling fix and explode-on-violation', () => {
    it('suggests the closest allowed field for an unknown key', () => {
        const error = capture(() => checkSafeKeys({ fpss: 60 }, { allowedKeys: ['fps', 'gain'] }));
        expect(error.code).toBe('INVALID_SCHEMA');
        expect(error.field).toBe('fpss');
        expect(error.fixExample).toContain('fps');
        expect(error.hint).toContain('fps');
        expect(levenshtein('fpss', 'fps')).toBe(1);
        expect(suggestField('gainn', ['fps', 'gain'])).toBe('gain');
        expect(suggestField('zzzz', ['fps', 'gain'])).toBeNull();
    });

    it('carries field, received, expected and fixExample on range violations', () => {
        const nanError = capture(() => assertFiniteRange(Number.NaN, 0, 1, { field: 'gain' }));
        expect(nanError.code).toBe('INVALID_ARGUMENT');
        expect(nanError.field).toBe('gain');
        expect(nanError.path).toBe('/gain');
        expect(nanError.received).toBeNaN();
        expect(String(nanError.expected)).toContain('[0, 1]');
        expect(nanError.fixExample).toContain('"gain"');

        const infinityError = capture(() => assertFiniteRange(Number.POSITIVE_INFINITY, 0, 1, { field: 'gain' }));
        expect(infinityError.received).toBe(Number.POSITIVE_INFINITY);

        const rangeError = capture(() => assertFiniteRange(-1, 0, 1, { field: 'gain' }));
        expect(rangeError.received).toBe(-1);
        expect(rangeError.hint).toContain('out-of-range');
    });

    it('validates integers, strings, enums and monotonic sequences with precise paths', () => {
        expect(capture(() => assertIntRange(1.5, 0, 10, { field: 'fps' })).code).toBe('INVALID_ARGUMENT');
        expect(capture(() => assertNonEmptyString('   ', 32, { field: 'title' })).code).toBe('INVALID_ARGUMENT');
        expect(capture(() => assertNonEmptyString('x'.repeat(33), 32, { field: 'title' })).code).toBe('INVALID_ARGUMENT');
        const enumError = capture(() => assertOneOf('quik', ['quick', 'slow'], { field: 'mode' }));
        expect(enumError.hint).toContain('quick');
        const orderError = capture(() => assertMonotonicNonDecreasing([0, 5, 3], { field: 'timeline' }));
        expect(orderError.path).toBe('/timeline/2');
        expect(orderError.received).toBe(3);
        expect(orderError.expected).toBe('>= 5');
        expect(() => assertMonotonicNonDecreasing([0, 0, 5], { field: 'timeline' })).not.toThrow();
    });

    it('renders the canonical table immutably with all twelve codes', () => {
        expect(Object.isFrozen(CANONICAL_ERROR_TABLE)).toBe(true);
        expect(Object.keys(CANONICAL_ERROR_TABLE)).toHaveLength(12);
        expect(CANONICAL_ERROR_TABLE.INVALID_ARGUMENT).toMatchObject({ code: 'INVALID_ARGUMENT', httpStatus: 400, exitCode: 2 });
        expect(CANONICAL_ERROR_TABLE.PROTOTYPE_POLLUTION.code).toBe('PROTOTYPE_POLLUTION');
        expect(CANONICAL_ERROR_TABLE.RESOURCE_DISPOSED.httpStatus).toBe(410);
        expect(Object.isFrozen(CANONICAL_ERROR_TABLE.TIMEOUT)).toBe(true);
    });

    it('normalizes raw errors and non-error throws deterministically', () => {
        const fromError = toFoliaError(new Error('socket closed'));
        expect(fromError).toBeInstanceOf(FoliaContractError);
        expect(fromError.code).toBe('INTERNAL_INVARIANT');
        expect(fromError.cause).toBeInstanceOf(Error);

        const fromString = toFoliaError('boom');
        expect(fromString.code).toBe('INTERNAL_INVARIANT');
        expect(fromString.message).toContain('boom');

        const original = new FoliaContractError({ code: 'TIMEOUT' });
        expect(toFoliaError(original)).toBe(original);
        expect(toFoliaError(null, { code: 'PARSE_ERROR' }).code).toBe('PARSE_ERROR');
    });
});

describe('3am logging: redaction, monotonic clock and bounded ring buffer', () => {
    it('never leaks bearer tokens or credential pairs into recorded text', () => {
        expect(redactSensitiveText('Authorization: Bearer secret_token_12345')).not.toContain('secret_token_12345');
        expect(redactSensitiveText('https://x.test/?token=abc123&x=1')).not.toContain('abc123');
        expect(redactSensitiveText('cookie=session=deadbeef; path=/')).not.toContain('deadbeef');
        expect(redactSensitiveText('api_key=sk-live-999')).not.toContain('sk-live-999');
        expect(redactSensitiveText('x-oss-signature=abcdef123456')).not.toContain('abcdef123456');

        const recorder = createFlightRecorder({ capacity: 8 });
        recorder.record({ module: 'net', event: 'http.fail', hint: 'Authorization: Bearer secret_token_12345' });
        expect(JSON.stringify(recorder.dumpRecent())).not.toContain('secret_token_12345');
        expect(recorder.dumpRecent()[0].hint).toContain('[REDACTED]');
    });

    it('keeps ts_mono_ms non-decreasing when the injected clock rewinds', () => {
        const ticks = [1000, 800, 950];
        let cursor = 0;
        const recorder = createFlightRecorder({ capacity: 8, clock: () => ticks[Math.min(cursor++, ticks.length - 1)] });
        recorder.record({ module: 'm', event: 'a' });
        recorder.record({ module: 'm', event: 'b' });
        recorder.record({ module: 'm', event: 'c' });
        const stamps = recorder.dumpRecent().map((entry) => entry.ts_mono_ms);
        expect(stamps).toEqual([1000, 1000, 1000]);
        for (let index = 1; index < stamps.length; index += 1) expect(stamps[index]).toBeGreaterThanOrEqual(stamps[index - 1]);
        expect(recorder.snapshotStats().last_ts_mono_ms).toBe(1000);
    });

    it('stays bounded across 10,000 writes and dumps only the newest slice', () => {
        const recorder = createFlightRecorder({ capacity: 64 });
        for (let index = 0; index < 10000; index += 1) {
            recorder.record({ module: 'loop', event: `e${index}`, state_before: { index } });
            expect(recorder.snapshotStats().size).toBeLessThanOrEqual(64);
        }
        const stats = recorder.snapshotStats();
        expect(stats.capacity).toBe(64);
        expect(stats.size).toBe(64);
        expect(stats.written).toBe(10000);
        expect(stats.overwritten).toBe(10000 - 64);
        expect(recorder.dumpRecent(5).map((entry) => entry.event)).toEqual(['e9995', 'e9996', 'e9997', 'e9998', 'e9999']);
        expect(recorder.dumpRecent(10000)).toHaveLength(64);
    });

    it('reconstructs a full state-transition chain by trace_id', () => {
        const recorder = createFlightRecorder({ capacity: 32 });
        recorder.record({ trace_id: 'tr-alpha', module: 'player', event: 'start', state_before: { step: 0 } });
        recorder.record({ trace_id: 'tr-beta', module: 'player', event: 'other', state_before: { step: 9 } });
        recorder.record({ trace_id: 'tr-alpha', module: 'player', event: 'step', state_before: { step: 0 }, state_after: { step: 1 } });
        recorder.record({ trace_id: 'tr-alpha', module: 'player', event: 'finish', state_before: { step: 1 }, state_after: { step: 2 } });
        const chain = recorder.dumpByTrace('tr-alpha');
        expect(chain.map((entry) => entry.event)).toEqual(['start', 'step', 'finish']);
        expect(chain.map((entry) => entry.ts_mono_ms)).toEqual([...chain.map((entry) => entry.ts_mono_ms)].sort((a, b) => a - b));
        expect(chain[1].state_after).toEqual({ step: 1 });
        expect(recorder.dumpByTrace('tr-missing')).toEqual([]);
        expect(recorder.dumpByTrace('')).toEqual([]);
    });

    it('validates recorder configuration and entry shape with structured errors', () => {
        expect(capture(() => createFlightRecorder({ capacity: 0 })).code).toBe('INVALID_ARGUMENT');
        expect(capture(() => createFlightRecorder({ capacity: 1.5 })).code).toBe('INVALID_ARGUMENT');
        const recorder = createFlightRecorder({ capacity: 4 });
        expect(capture(() => recorder.record({ module: '', event: 'x' })).field).toBe('module');
        expect(createTraceId()).toMatch(/^[0-9a-f]{16}$/);
        expect(createTraceId()).not.toBe(createTraceId());
    });
});

describe('credential redaction: zero plaintext leak across log and error paths', () => {
    it('recognizes sensitive key names without misfiring on business keys', () => {
        for (const key of ['password', 'passwd', 'pwd', 'token', 'access_token', 'sessionToken', 'cookie', 'api_key', 'x-oss-signature', 'secret', 'authorization', 'signature', 'session', 'credential']) {
            expect(isSensitiveKey(key)).toBe(true);
        }
        for (const key of ['phone', 'module', 'event', 'trace_id', 'fps', 'state_before', 'state_after', 'err_code']) {
            expect(isSensitiveKey(key)).toBe(false);
        }
    });

    it('keeps recorder snapshots and sink free of password/cookie/token plaintext', () => {
        const sunk: unknown[] = [];
        const recorder = createFlightRecorder({ capacity: 8, sink: (entry) => sunk.push(entry) });
        recorder.record({ module: 'auth', event: 'login', state_before: { password: 'hunter2', cookie: 'MUSIC_U=x', token: 't_val' } });
        const dumped = JSON.stringify(recorder.dumpRecent());
        const sunkJson = JSON.stringify(sunk);
        for (const secret of ['hunter2', 'MUSIC_U=x', 't_val']) {
            expect(dumped).not.toContain(secret);
            expect(sunkJson).not.toContain(secret);
        }
        expect(dumped).toContain('[REDACTED]');
    });

    it('preserves phone but strips password and cookie across registry invoke_start/invoke_ok', async () => {
        const recorder = createFlightRecorder({ capacity: 16 });
        const registry = createContractRegistry();
        registry.register({
            name: 'auth.login',
            safety: ['readOnly'],
            validate: (input) => input,
            handler: async () => ({ ok: true, cookie: 'MUSIC_U=a; __csrf=b' }),
        });
        await registry.invoke('auth.login', { phone: '13800000000', password: 'pw_secret' }, { recorder });
        const text = JSON.stringify(recorder.dumpRecent());
        expect(text).toContain('13800000000');
        for (const secret of ['pw_secret', 'MUSIC_U=a', '__csrf=b']) expect(text).not.toContain(secret);
    });

    it('redacts plaintext in toFoliaError message and received', () => {
        const json = JSON.stringify(toFoliaError({ headers: { cookie: 'MUSIC_U=x' }, token: 'tok_raw' }).toJSON());
        expect(json).not.toContain('MUSIC_U=x');
        expect(json).not.toContain('tok_raw');
    });

    it('redacts structured received on FoliaContractError.toJSON', () => {
        const error = new FoliaContractError({ code: 'INVALID_ARGUMENT', received: { password: 'hunter2' } });
        expect(JSON.stringify(error.toJSON().received)).not.toContain('hunter2');
    });

    it('redacts every text variant in redactSensitiveText and FoliaContractError.toJSON', () => {
        const variants: Array<{ text: string; secrets: string[] }> = [
            { text: '{"token":"tok123"}', secrets: ['tok123'] },
            { text: '{"password": "pw123"}', secrets: ['pw123'] },
            { text: 'auth_token=at123', secrets: ['at123'] },
            { text: 'sessionToken=st123', secrets: ['st123'] },
            { text: 'access_token=acc123', secrets: ['acc123'] },
            { text: 'Authorization: Basic dXNlcjpwYXNz', secrets: ['dXNlcjpwYXNz'] },
            { text: 'Cookie: MUSIC_U=a; __csrf=b', secrets: ['MUSIC_U=a', '__csrf=b'] },
        ];
        for (const { text, secrets } of variants) {
            const redacted = redactSensitiveText(text);
            const errorJson = JSON.stringify(new FoliaContractError({ message: text }).toJSON());
            for (const secret of secrets) {
                expect(redacted).not.toContain(secret);
                expect(errorJson).not.toContain(secret);
            }
        }
    });

    it('matches sensitive segments across field and nested path delimiters', () => {
        expect(isSensitiveFieldPath('password')).toBe(true);
        expect(isSensitiveFieldPath('value', 'auth.token')).toBe(true);
        expect(isSensitiveFieldPath('value', '/headers/cookie')).toBe(true);
        expect(isSensitiveFieldPath('value', 'headers["authorization"]')).toBe(true);
        expect(isSensitiveFieldPath('value', "items[0]['api_key']")).toBe(true);
        expect(isSensitiveFieldPath('phone', '/user/phone')).toBe(false);
        expect(isSensitiveFieldPath(null, undefined)).toBe(false);
    });

    it('redacts sensitive validation failures across registry invoke, recorder, sink and error serialization', async () => {
        const sunk: unknown[] = [];
        const recorder = createFlightRecorder({ capacity: 16, sink: (entry) => sunk.push(entry) });
        const registry = createContractRegistry();
        registry.register<{ password: string; auth?: { token: string } }, { ok: boolean }>({
            name: 'auth.login',
            safety: ['readOnly'],
            validate: (input) => {
                const body = input as { password: unknown; auth?: { token: unknown } };
                assertNonEmptyString(body.password, 8, { field: 'password' });
                if (body.auth !== undefined) {
                    assertNonEmptyString(body.auth.token, 8, { field: 'token', path: 'auth.token' });
                }
                return body as { password: string; auth?: { token: string } };
            },
            handler: () => ({ ok: true }),
        });

        const passwordSecret = 'pw_secret_too_long_value';
        const passwordErr = await captureAsync(registry.invoke('auth.login', { password: passwordSecret }, { recorder }));
        expect(passwordErr.message).not.toContain(passwordSecret);
        expect(passwordErr.message).toContain('[REDACTED]');
        expect(passwordErr.toJSON().received).toBe('[REDACTED]');
        expect(JSON.stringify(passwordErr.toJSON())).not.toContain(passwordSecret);

        const nestedSecret = 'tok_nested_secret_too_long';
        const nestedErr = await captureAsync(registry.invoke('auth.login', { password: 'ok', auth: { token: nestedSecret } }, { recorder }));
        expect(nestedErr.message).not.toContain(nestedSecret);
        expect(nestedErr.message).toContain('[REDACTED]');
        expect(nestedErr.toJSON().received).toBe('[REDACTED]');
        expect(JSON.stringify(nestedErr.toJSON())).not.toContain(nestedSecret);

        const dumped = JSON.stringify(recorder.dumpRecent());
        const sunkText = JSON.stringify(sunk);
        expect(sunk.length).toBeGreaterThanOrEqual(2);
        for (const secret of [passwordSecret, nestedSecret]) {
            expect(dumped).not.toContain(secret);
            expect(sunkText).not.toContain(secret);
            for (const entry of sunk) expect(JSON.stringify(entry)).not.toContain(secret);
        }
    });

    it('redacts received on FoliaContractError.toJSON whenever field or path is sensitive', () => {
        const stringError = new FoliaContractError({
            code: 'INVALID_ARGUMENT',
            field: 'token',
            path: 'headers.cookie',
            received: 'tok_raw_998877',
            message: 'invalid token',
        });
        expect(stringError.toJSON().received).toBe('[REDACTED]');
        expect(JSON.stringify(stringError.toJSON())).not.toContain('tok_raw_998877');

        const numberError = new FoliaContractError({
            code: 'INVALID_ARGUMENT',
            field: 'value',
            path: 'headers.cookie',
            received: 99887766,
            message: 'invalid cookie',
        });
        expect(numberError.toJSON().received).toBe('[REDACTED]');
        expect(JSON.stringify(numberError.toJSON())).not.toContain('99887766');

        const objectError = new FoliaContractError({
            code: 'INVALID_ARGUMENT',
            field: 'secret',
            path: '/auth/secret',
            received: { raw: 'obj_secret_value' },
            message: 'invalid secret',
        });
        expect(objectError.toJSON().received).toBe('[REDACTED]');
        expect(JSON.stringify(objectError.toJSON())).not.toContain('obj_secret_value');
    });

    it('redacts non-string sensitive values in FoliaContractError preview and FlightRecorder snapshots', () => {
        const sunk: unknown[] = [];
        const recorder = createFlightRecorder({ capacity: 8, sink: (entry) => sunk.push(entry) });
        const error = new FoliaContractError({
            code: 'INVALID_ARGUMENT',
            field: 'payload',
            received: { password: 123456789 },
        });
        const errorJson = JSON.stringify(error.toJSON());
        expect(errorJson).not.toContain('123456789');
        expect(String(error.toJSON().received)).toContain('[REDACTED]');

        recorder.record({ module: 'auth', event: 'login', state_before: { password: 123456789 } });
        const dumped = JSON.stringify(recorder.dumpRecent());
        const sunkJson = JSON.stringify(sunk);
        expect(dumped).not.toContain('123456789');
        expect(sunkJson).not.toContain('123456789');
        expect(dumped).toContain('[REDACTED]');
        expect(sunkJson).toContain('[REDACTED]');
    });
});

describe('contract registry: concurrent invokes stay observable, never silent', () => {
    function buildRegistry() {
        const recorder = createFlightRecorder({ capacity: 256 });
        const registry = createContractRegistry();
        registry.register<{ v: number }, { doubled: number }>({
            name: 'echo',
            safety: ['readOnly', 'idempotent'],
            validate: (input) => {
                assertIntRange((input as { v: number }).v, 0, 100, { field: 'v' });
                return input as { v: number };
            },
            handler: async (validated) => ({ doubled: validated.v * 2 }),
        });
        registry.register({
            name: 'invalid',
            safety: ['readOnly'],
            validate: (input) => {
                assertFiniteRange((input as { v: number }).v, 0, 1, { field: 'v' });
                return input;
            },
            handler: () => 'unreachable',
        });
        registry.register({
            name: 'failRaw',
            safety: ['openWorld'],
            validate: (input) => input,
            handler: () => {
                throw new Error('backend exploded');
            },
        });
        registry.register({
            name: 'throwString',
            safety: [],
            validate: (input) => input,
            handler: () => {
                throw 'kaboom';
            },
        });
        return { registry, recorder };
    }

    it('keeps every failure as FoliaContractError and records before/after/err_code', async () => {
        const { registry, recorder } = buildRegistry();
        const tasks: Array<Promise<unknown>> = [];
        for (let index = 0; index < 5; index += 1) tasks.push(registry.invoke('echo', { v: index }, { recorder }));
        for (let index = 0; index < 5; index += 1) tasks.push(registry.invoke('missingAction', {}, { recorder }));
        for (let index = 0; index < 5; index += 1) tasks.push(registry.invoke('invalid', { v: -1 }, { recorder }));
        for (let index = 0; index < 5; index += 1) tasks.push(registry.invoke('failRaw', {}, { recorder }));
        const settled = await Promise.allSettled(tasks);

        const fulfilled = settled.filter((entry) => entry.status === 'fulfilled');
        const rejected = settled.filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
        expect(fulfilled).toHaveLength(5);
        expect(rejected).toHaveLength(15);
        for (const entry of rejected) expect(entry.reason).toBeInstanceOf(FoliaContractError);

        const codes = rejected.map((entry) => (entry.reason as FoliaContractError).code).sort();
        expect(codes.filter((code) => code === 'INVALID_ARGUMENT')).toHaveLength(10);
        expect(codes.filter((code) => code === 'INTERNAL_INVARIANT')).toHaveLength(5);

        const records = recorder.dumpRecent();
        expect(records).toHaveLength(30);
        const keys = ['cause', 'err_code', 'event', 'hint', 'module', 'recovery', 'state_after', 'state_before', 'trace_id', 'ts_mono_ms'];
        for (const entry of records) expect(Object.keys(entry).sort()).toEqual(keys);

        const errorEntries = records.filter((entry) => entry.event === 'invoke_rejected' || entry.event === 'invoke_error');
        expect(errorEntries).toHaveLength(15);
        for (const entry of errorEntries) {
            expect(typeof entry.err_code).toBe('string');
            expect(entry.state_before).toBeDefined();
            expect(entry.cause).not.toBeNull();
        }
        const okEntries = records.filter((entry) => entry.event === 'invoke_ok');
        expect(okEntries).toHaveLength(5);
        for (const entry of okEntries) {
            expect(entry.err_code).toBeNull();
            expect(entry.state_after).toEqual({ doubled: (entry.state_before as { v: number }).v * 2 });
        }
        expect(recorder.snapshotStats().written).toBe(30);
    });

    it('suggests action names, preserves structured validation errors and guards registration', async () => {
        const { registry, recorder } = buildRegistry();
        const typo = await captureAsync(registry.invoke('echoo', { v: 1 }, { recorder }));
        expect(typo.code).toBe('INVALID_ARGUMENT');
        expect(typo.hint).toContain('echo');
        expect(typo.fixExample).toContain('echo');

        const stringThrow = await captureAsync(registry.invoke('throwString', {}, { recorder }));
        expect(stringThrow.code).toBe('INTERNAL_INVARIANT');
        expect(stringThrow.message).toContain('kaboom');

        const structured = new FoliaContractError({ code: 'CAPABILITY_UNSUPPORTED', field: 'codec' });
        registry.register({
            name: 'guarded',
            safety: ['readOnly'],
            validate: () => {
                throw structured;
            },
            handler: () => 'unreachable',
        });
        expect(await captureAsync(registry.invoke('guarded', {}))).toBe(structured);

        expect(capture(() => registry.register({ name: 'echo', safety: [], validate: () => ({}), handler: () => ({}) })).code).toBe('STATE_CONFLICT');
        expect(capture(() => registry.register({ name: ' spaced ', safety: [], validate: () => ({}), handler: () => ({}) })).code).toBe('INVALID_ARGUMENT');
        expect(capture(() => registry.register({ name: 'noHandler', safety: ['readOnly'], validate: () => ({}) } as never)).code).toBe('INVALID_ARGUMENT');
        expect(registry.names()).toContain('echo');
        expect(registry.has('guarded')).toBe(true);
    });

    it('blocks prototype-polluted inputs before the handler runs', async () => {
        const { registry } = buildRegistry();
        const polluted = JSON.parse('{"__proto__":{"v":1}}') as unknown;
        const error = await captureAsync(registry.invoke('echo', polluted));
        expect(error.code).toBe('PROTOTYPE_POLLUTION');
        expect((Object.prototype as Record<string, unknown>).v).toBeUndefined();
        expect(CONTRACT_VERSION).toBe('folia-contract/2.0');
        expect(Object.isFrozen(SAFETY_ANNOTATIONS)).toBe(true);
        expect(SAFETY_ANNOTATIONS.destructive).toBe('destructive');
    });
});

describe('P2 debt regression: non-contract escapes, mutation kills and hardening', () => {
    it('renders objects without a callable toString in receivedText without a bare TypeError', () => {
        const error = capture(() => assertIntRange(Object.create(null), 0, 10, { field: 'x' }));
        expect(error.code).toBe('INVALID_ARGUMENT');
        expect(error.message).toContain('[object Object]');
    });

    it('renders revoked proxies and throwing Symbol.toStringTag getters without a bare TypeError', () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        const proxyError = capture(() => assertIntRange(proxy, 0, 10, { field: 'x' }));
        expect(proxyError.code).toBe('INVALID_ARGUMENT');
        expect(proxyError.message).toContain('[unprintable]');

        const tagBomb = {};
        Object.defineProperty(tagBomb, Symbol.toStringTag, { get() { throw new Error('toStringTag exploded'); } });
        const tagError = capture(() => assertIntRange(tagBomb, 0, 10, { field: 'x' }));
        expect(tagError.code).toBe('INVALID_ARGUMENT');
        expect(tagError.message).toContain('[unprintable]');
    });

    it('rejects non-string or blank action names with a structured error before lookup', async () => {
        const registry = createContractRegistry();
        registry.register({ name: 'ok', safety: [], validate: (input) => input, handler: () => ({}) });
        for (const bad of [undefined, null, 42, {}, '   ']) {
            const error = await captureAsync(registry.invoke(bad as never, {}, {}));
            expect(error.code).toBe('INVALID_ARGUMENT');
            expect(error.field).toBe('name');
        }
    });

    it('does not let a throwing payload mask the unknown-action contract error', async () => {
        const registry = createContractRegistry();
        const payload: Record<string, unknown> = {};
        Object.defineProperty(payload, 'boom', {
            enumerable: true,
            get() { throw new Error('getter exploded'); },
        });
        const error = await captureAsync(registry.invoke('missing', payload, { recorder: createFlightRecorder() }));
        expect(error.code).toBe('INVALID_ARGUMENT');
        expect(error.field).toBe('action');
        expect(error.message).toContain('missing');
    });

    it('keeps the original validation error when the recorder throws', async () => {
        const registry = createContractRegistry();
        registry.register({
            name: 'validated',
            safety: ['readOnly'],
            validate: () => { throw new FoliaContractError({ code: 'INVALID_ARGUMENT', field: 'x', path: '/x' }); },
            handler: () => 'unreachable',
        });
        const error = await captureAsync(registry.invoke('validated', {}, { recorder: throwingRecorder() }));
        expect(error.code).toBe('INVALID_ARGUMENT');
        expect(error.field).toBe('x');
    });

    it('keeps the original handler error when the recorder throws', async () => {
        const registry = createContractRegistry();
        registry.register({
            name: 'boom',
            safety: [],
            validate: (input) => input,
            handler: () => { throw new Error('backend down'); },
        });
        const error = await captureAsync(registry.invoke('boom', {}, { recorder: throwingRecorder() }));
        expect(error.code).toBe('INTERNAL_INVARIANT');
        expect(error.cause).toBeInstanceOf(Error);
    });

    it('resolves a committed invoke when the return snapshot throws', async () => {
        let sideEffects = 0;
        const recorder = createFlightRecorder({ capacity: 16 });
        const registry = createContractRegistry();
        registry.register<unknown, { done: boolean }>({
            name: 'commit.getter',
            safety: ['destructive'],
            validate: (input) => input,
            handler: () => {
                sideEffects += 1;
                const output: Record<string, unknown> = { done: true };
                Object.defineProperty(output, 'boom', { enumerable: true, get() { throw new Error('getter exploded'); } });
                return output as unknown as { done: boolean };
            },
        });
        const output = await registry.invoke<{ done: boolean }>('commit.getter', {}, { recorder });
        expect(output.done).toBe(true);
        expect(sideEffects).toBe(1);
        expect(recorder.dumpRecent().some((entry) => entry.event === 'invoke_error')).toBe(false);
    });

    it('resolves a committed invoke when the return value is a revoked proxy', async () => {
        let sideEffects = 0;
        const recorder = createFlightRecorder({ capacity: 16 });
        const registry = createContractRegistry();
        registry.register<unknown, { ok: boolean; nested: unknown }>({
            name: 'commit.proxy',
            safety: ['destructive'],
            validate: (input) => input,
            handler: () => {
                sideEffects += 1;
                const { proxy, revoke } = Proxy.revocable({ done: true }, {});
                revoke();
                return { ok: true, nested: proxy };
            },
        });
        await expect(registry.invoke('commit.proxy', {}, { recorder })).resolves.toBeDefined();
        expect(sideEffects).toBe(1);
        expect(recorder.dumpRecent().some((entry) => entry.event === 'invoke_error')).toBe(false);
    });

    it('does not let an old disposer delete a re-registered action', async () => {
        const registry = createContractRegistry();
        let calledB = false;
        const disposeA = registry.register({ name: 'shared', safety: ['readOnly'], validate: (input) => input, handler: () => 'A' });
        disposeA();
        registry.register({ name: 'shared', safety: ['readOnly'], validate: (input) => input, handler: () => { calledB = true; return 'B'; } });
        disposeA();
        expect(registry.has('shared')).toBe(true);
        await registry.invoke('shared');
        expect(calledB).toBe(true);
    });

    it('counts UTF-8 bytes rather than characters for safeJsonParse limits', () => {
        const payload = JSON.stringify({ text: '中文'.repeat(22) });
        expect(payload.length).toBeLessThanOrEqual(64);
        const error = capture(() => safeJsonParse(payload, { maxBytes: 64 }));
        expect(error.code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('keeps recording when the FlightRecorder sink throws', () => {
        const recorder = createFlightRecorder({ capacity: 4, sink: () => { throw new Error('sink down'); } });
        const entry = recorder.record({ module: 'm', event: 'e' });
        expect(entry.module).toBe('m');
        expect(recorder.dumpRecent()).toHaveLength(1);
        expect(recorder.snapshotStats().sink_errors).toBe(1);
    });

    it('redacts plaintext from FoliaContractError.toJSON without the log layer', () => {
        const error = new FoliaContractError({ code: 'INVALID_ARGUMENT', field: 'token', received: 'tok_m10_received', message: 'token=token_secret_m10' });
        expect(error.toJSON().received).toBe('[REDACTED]');
        const json = JSON.stringify(error.toJSON());
        expect(json).not.toContain('tok_m10_received');
        expect(json).not.toContain('token_secret_m10');
    });

    it('freezes FoliaContractError instances against reassignment', () => {
        const error = new FoliaContractError({ code: 'TIMEOUT' });
        expect(Object.isFrozen(error)).toBe(true);
        expect(() => { (error as { code: string }).code = 'X'; }).toThrow(TypeError);
    });

    it('isolates recorded snapshots from later in-place mutation of caller objects', () => {
        const recorder = createFlightRecorder({ capacity: 4 });
        const nested = { count: 1 };
        recorder.record({ module: 'm', event: 'e', state_before: { nested } });
        nested.count = 99;
        const snap = recorder.dumpRecent()[0].state_before as { nested: { count: number } };
        expect(snap.nested.count).toBe(1);
    });

    it('walks sparse arrays by index without throwing on holes', () => {
        expect(() => checkSafeKeys(new Array(2))).not.toThrow();
        const sparse = new Array(3) as unknown[];
        sparse[1] = { token: 'x' };
        expect(() => checkSafeKeys(sparse)).not.toThrow();
    });

    it('captures state_before once before the handler can mutate the validated input', async () => {
        const recorder = createFlightRecorder({ capacity: 16 });
        const registry = createContractRegistry();
        registry.register<{ count: number }, { done: boolean }>({
            name: 'mutate',
            safety: ['readOnly'],
            validate: (input) => input as { count: number },
            handler: (validated) => {
                validated.count = 99;
                return { done: true };
            },
        });
        await registry.invoke('mutate', { count: 1 }, { recorder });
        const start = recorder.dumpRecent().find((entry) => entry.event === 'invoke_start');
        const ok = recorder.dumpRecent().find((entry) => entry.event === 'invoke_ok');
        expect(start).toBeDefined();
        expect(ok).toBeDefined();
        expect((start!.state_before as { count: number }).count).toBe(1);
        expect((ok!.state_before as { count: number }).count).toBe(1);
        expect((ok!.state_after as { done: boolean }).done).toBe(true);
    });

    it('keeps invoke_error state_before at the pre-call snapshot when the handler mutates then throws', async () => {
        const recorder = createFlightRecorder({ capacity: 16 });
        const registry = createContractRegistry();
        registry.register<{ count: number }, unknown>({
            name: 'mutate.throw',
            safety: ['readOnly'],
            validate: (input) => input as { count: number },
            handler: (validated) => {
                validated.count = 99;
                throw new Error('handler exploded');
            },
        });
        await captureAsync(registry.invoke('mutate.throw', { count: 1 }, { recorder }));
        const error = recorder.dumpRecent().find((entry) => entry.event === 'invoke_error');
        expect(error).toBeDefined();
        expect((error!.state_before as { count: number }).count).toBe(1);
    });

    it('preserves redacted stack and a bounded cause chain on Error snapshots', () => {
        const recorder = createFlightRecorder({ capacity: 8 });
        const inner = new Error('inner token=tok_cause_secret');
        const outer = new Error('outer', { cause: inner });
        outer.stack = 'Error: outer\n    at fake (x.js:1:1) cookie=stack_secret';
        recorder.record({ module: 'm', event: 'e', cause: outer });
        const snap = recorder.dumpRecent()[0].cause as { name: string; message: string; stack: string; cause: { message: string } };
        expect(snap.name).toBe('Error');
        expect(snap.stack).toContain('[REDACTED]');
        expect(snap.stack).not.toContain('stack_secret');
        expect(snap.cause.message).not.toContain('tok_cause_secret');
        expect(snap.cause.message).toContain('[REDACTED]');
    });

    it('bounds deeply nested Error cause chains at the snapshot depth limit', () => {
        let cause: Error = new Error('leaf');
        for (let index = 0; index < 8; index += 1) cause = new Error(`level${index}`, { cause });
        const recorder = createFlightRecorder({ capacity: 4 });
        recorder.record({ module: 'm', event: 'e', cause });
        let node: unknown = recorder.dumpRecent()[0].cause;
        let depth = 0;
        while (typeof node === 'object' && node !== null && 'cause' in node) {
            node = (node as { cause: unknown }).cause;
            depth += 1;
        }
        expect(depth).toBe(4);
        expect(node).toBe('[MaxDepth]');
    });

    it('freezes nested snapshot objects so consumers cannot mutate history', () => {
        const recorder = createFlightRecorder({ capacity: 4 });
        recorder.record({ module: 'm', event: 'e', state_before: { count: 1, nested: { x: 2 }, list: [1, 2, 3] } });
        const state = recorder.dumpRecent()[0].state_before as { count: number; nested: { x: number }; list: number[] };
        expect(Object.isFrozen(state)).toBe(true);
        expect(Object.isFrozen(state.nested)).toBe(true);
        expect(Object.isFrozen(state.list)).toBe(true);
        expect(() => { state.count = 99; }).toThrow(TypeError);
    });

    it('preserves a JSON-parsed __proto__ key without rewriting the snapshot prototype', () => {
        const payload = JSON.parse('{"__proto__":{"polluted":1}}') as Record<string, unknown>;
        const recorder = createFlightRecorder({ capacity: 4 });
        recorder.record({ module: 'm', event: 'e', state_before: payload });
        const snap = recorder.dumpRecent()[0].state_before as Record<string, unknown>;
        expect(Object.getPrototypeOf(snap)).toBe(Object.prototype);
        expect(Object.keys(snap)).toContain('__proto__');
        expect(JSON.stringify(snap)).toContain('"__proto__"');
    });

    it('preserves a JSON-parsed __proto__ key in FoliaContractError.toJSON preview', () => {
        const error = new FoliaContractError({ code: 'INVALID_ARGUMENT', received: JSON.parse('{"__proto__":{"polluted":1}}') });
        const received = error.toJSON().received as string;
        expect(received).toContain('"__proto__"');
    });

    it('redacts non-string JSON credentials, single-quoted pairs and semicolon cookie assignments', () => {
        expect(redactSensitiveText('{"token":12345678}')).not.toContain('12345678');
        expect(redactSensitiveText('{"password":true}')).toBe('{"password": "[REDACTED]"}');
        expect(redactSensitiveText("{'token': 'abc123', 'password': 'pw9'}")).not.toContain('abc123');
        expect(redactSensitiveText("{'token': 'abc123', 'password': 'pw9'}")).not.toContain('pw9');
        expect(redactSensitiveText('cookie=MUSIC_U=a; __csrf=b; other=c')).toBe('cookie=[REDACTED]');
    });

    it('redacts non-Error sensitive objects in the toFoliaError fallback', () => {
        const error = toFoliaError({ token: 'raw_token_secret' });
        expect(error.message).not.toContain('raw_token_secret');
        expect(JSON.stringify(error.toJSON())).not.toContain('raw_token_secret');
    });
});

describe('zero third-party dependency guard', () => {
    const kernelDir = path.resolve(import.meta.dirname, '../../../../src/core/kernel');
    const files = ['errors.ts', 'schema.ts', 'log.ts', 'contract.ts', 'index.ts'];
    const specifierPattern = /(?:from\s*|import\s*\(\s*|import\s*)(['"])([^'"]+)\1/g;

    it.each(files)('%s imports only relative .ts modules or node: builtins', (file) => {
        const source = readFileSync(path.join(kernelDir, file), 'utf8');
        const specifiers = Array.from(source.matchAll(specifierPattern), (match) => match[2]);
        for (const specifier of specifiers) {
            const isRelative = specifier.startsWith('./') || specifier.startsWith('../');
            expect(isRelative || specifier.startsWith('node:'), `${file} imports ${specifier}`).toBe(true);
            if (isRelative) expect(specifier.endsWith('.ts'), `${file} must import with .ts suffix: ${specifier}`).toBe(true);
        }
        expect(source).not.toMatch(/\brequire\s*\(/);
        expect(source).not.toMatch(/\bconsole\.(log|info|warn|error|debug)\s*\(/);
    });
});
