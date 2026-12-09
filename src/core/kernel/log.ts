// 结构化日志内核：固定十字段信封、脱敏、单调时钟与定长飞行记录器。
import { FoliaContractError, isSensitiveKey, redactSensitiveText } from './errors.ts';

export interface LogRecord {
    ts_mono_ms: number;
    trace_id: string;
    module: string;
    event: string;
    state_before: unknown;
    state_after: unknown;
    err_code: string | null;
    cause: unknown;
    hint: string | null;
    recovery: string | null;
}

export interface LogInput {
    trace_id?: string;
    module: string;
    event: string;
    state_before?: unknown;
    state_after?: unknown;
    err_code?: string | null;
    cause?: unknown;
    hint?: string | null;
    recovery?: string | null;
}

const MAX_TEXT = 2000;

function truncateText(text: string): string {
    return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT)}…(${text.length} chars)`;
}

function safeText(value: string): string {
    return truncateText(redactSensitiveText(value));
}

export function createTraceId(): string {
    const cryptoApi = (globalThis as { crypto?: typeof globalThis.crypto }).crypto;
    if (cryptoApi !== undefined && typeof cryptoApi.getRandomValues === 'function') {
        const bytes = new Uint8Array(8);
        cryptoApi.getRandomValues(bytes);
        let output = '';
        for (const byte of bytes) output += byte.toString(16).padStart(2, '0');
        return output;
    }
    return Math.random().toString(16).slice(2, 18).padEnd(16, '0');
}

const MAX_SNAPSHOT_DEPTH = 4;
const MAX_SNAPSHOT_ITEMS = 32;

// 状态快照：写入时深拷贝并脱敏，后续调用方改动对象不会污染历史记录；嵌套结构递归冻结防改写。
function snapshotValue(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string') return safeText(value);
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return `${value}n`;
    if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;
    const object = value;
    if (seen.has(object)) return '[Circular]';
    if (depth >= MAX_SNAPSHOT_DEPTH) return '[MaxDepth]';
    seen.add(object);
    try {
        if (object instanceof Error) {
            const plain: Record<string, unknown> = {
                name: object.name,
                message: safeText(object.message),
            };
            if (typeof object.stack === 'string') plain.stack = safeText(object.stack);
            if (object.cause !== undefined && object.cause !== null) plain.cause = snapshotValue(object.cause, depth + 1, seen);
            return Object.freeze(plain);
        }
        if (Array.isArray(object)) {
            const items = object.slice(0, MAX_SNAPSHOT_ITEMS).map((item) => snapshotValue(item, depth + 1, seen));
            return Object.freeze(items);
        }
        const plain: Record<string, unknown> = {};
        let count = 0;
        for (const key of Object.keys(object)) {
            if (count >= MAX_SNAPSHOT_ITEMS) break;
            count += 1;
            const rendered = isSensitiveKey(key) ? '[REDACTED]' : snapshotValue((object as Record<string, unknown>)[key], depth + 1, seen);
            Object.defineProperty(plain, key, { value: rendered, enumerable: true, configurable: true, writable: true });
        }
        return Object.freeze(plain);
    } finally {
        seen.delete(object);
    }
}

export interface FlightRecorderOptions {
    capacity?: number;
    clock?: () => number;
    sink?: (record: Readonly<LogRecord>) => void;
}

export interface FlightRecorderStats {
    capacity: number;
    size: number;
    written: number;
    overwritten: number;
    sink_errors: number;
    last_ts_mono_ms: number | null;
}

export interface FlightRecorder {
    record(input: LogInput): Readonly<LogRecord>;
    dumpRecent(limit?: number): ReadonlyArray<Readonly<LogRecord>>;
    dumpByTrace(traceId: string): ReadonlyArray<Readonly<LogRecord>>;
    snapshotStats(): Readonly<FlightRecorderStats>;
}

// 定长环形缓冲：O(1) 写入、容量硬化，时钟回拨时用 max(last, now) 保持非递减。
export function createFlightRecorder(options: FlightRecorderOptions = {}): FlightRecorder {
    const capacity = options.capacity ?? 512;
    if (!Number.isInteger(capacity) || capacity <= 0) {
        throw new FoliaContractError({
            code: 'INVALID_ARGUMENT', field: 'capacity', path: '/capacity',
            message: `FlightRecorder capacity must be a positive integer; received ${String(capacity)}`, received: capacity, expected: 'positive integer',
            fixExample: 'createFlightRecorder({ capacity: 512 })',
            hint: 'A zero or fractional capacity would silently drop every record.',
            recovery: 'Pick a bounded positive capacity; 512 is the default.',
        });
    }
    const clock = options.clock ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    const sink = options.sink;
    const buffer: Array<Readonly<LogRecord> | undefined> = new Array<Readonly<LogRecord> | undefined>(capacity);
    let head = 0;
    let size = 0;
    let written = 0;
    let overwritten = 0;
    let sinkErrors = 0;
    let lastTs = Number.NEGATIVE_INFINITY;

    const record = (input: LogInput): Readonly<LogRecord> => {
        // 运行时防御：JS 调用方可能传入 null/非对象，类型层表达不了，先落到 unknown 再判定。
        const candidate: unknown = input;
        if (candidate === null || typeof candidate !== 'object') {
            throw new FoliaContractError({
                code: 'INVALID_ARGUMENT', field: 'input', path: '/input',
                message: 'FlightRecorder.record expects a structured entry', received: input, expected: 'LogInput object',
                fixExample: "recorder.record({ module: 'player', event: 'play.start' })",
            });
        }
        if (typeof input.module !== 'string' || input.module.trim() === '' || typeof input.event !== 'string' || input.event.trim() === '') {
            throw new FoliaContractError({
                code: 'INVALID_ARGUMENT', field: 'module', path: '/module',
                message: 'Log entries require non-blank module and event',
                received: { module: input.module, event: input.event }, expected: 'non-blank module and event strings',
                fixExample: "recorder.record({ module: 'player', event: 'play.start' })",
                hint: 'Without module and event a log line cannot be triaged at 3am.',
            });
        }
        const nowRaw = clock();
        const now = Number.isFinite(nowRaw) ? nowRaw : lastTs === Number.NEGATIVE_INFINITY ? 0 : lastTs;
        const ts = Math.max(lastTs, now);
        lastTs = ts;
        const traceId = typeof input.trace_id === 'string' && input.trace_id.length > 0 ? input.trace_id : createTraceId();
        const entry: Readonly<LogRecord> = Object.freeze({
            ts_mono_ms: ts,
            trace_id: traceId,
            module: safeText(input.module),
            event: safeText(input.event),
            state_before: snapshotValue(input.state_before),
            state_after: snapshotValue(input.state_after),
            err_code: input.err_code === null || input.err_code === undefined ? null : safeText(input.err_code),
            cause: snapshotValue(input.cause),
            hint: input.hint === null || input.hint === undefined ? null : safeText(input.hint),
            recovery: input.recovery === null || input.recovery === undefined ? null : safeText(input.recovery),
        });
        if (size === capacity) overwritten += 1;
        else size += 1;
        buffer[head] = entry;
        head = (head + 1) % capacity;
        written += 1;
        if (sink !== undefined) {
            try {
                sink(entry);
            } catch {
                sinkErrors += 1;
            }
        }
        return entry;
    };

    const dumpRecent = (limit = capacity): ReadonlyArray<Readonly<LogRecord>> => {
        const take = Number.isFinite(limit) ? Math.max(0, Math.min(Math.trunc(limit), size)) : size;
        const output: Array<Readonly<LogRecord>> = [];
        for (let index = size - take; index < size; index += 1) {
            const slot = (((head - size + index) % capacity) + capacity) % capacity;
            const entry = buffer[slot];
            if (entry !== undefined) output.push(entry);
        }
        return output;
    };

    const dumpByTrace = (traceId: string): ReadonlyArray<Readonly<LogRecord>> => {
        if (typeof traceId !== 'string' || traceId.length === 0) return [];
        return dumpRecent(capacity).filter((entry) => entry.trace_id === traceId);
    };

    const snapshotStats = (): Readonly<FlightRecorderStats> =>
        Object.freeze({
            capacity,
            size,
            written,
            overwritten,
            sink_errors: sinkErrors,
            last_ts_mono_ms: lastTs === Number.NEGATIVE_INFINITY ? null : lastTs,
        });

    return { record, dumpRecent, dumpByTrace, snapshotStats };
}
