// 声明式契约注册表：注册即声明安全语义，invoke 统一做存在性、入参防线、前后态记录与错误归一。
import { FoliaContractError, suggestField, toFoliaError } from './errors.ts';
import { checkSafeKeys } from './schema.ts';
import { createTraceId, type FlightRecorder, type LogInput, type LogRecord } from './log.ts';

export const CONTRACT_VERSION = 'folia-contract/2.0' as const;

export const SAFETY_ANNOTATIONS = Object.freeze({
    readOnly: 'readOnly',
    destructive: 'destructive',
    idempotent: 'idempotent',
    openWorld: 'openWorld',
} as const);

export type SafetyAnnotation = (typeof SAFETY_ANNOTATIONS)[keyof typeof SAFETY_ANNOTATIONS];

export interface ActionContext {
    traceId: string;
    recorder?: FlightRecorder;
}

export interface ActionDefinition<Input = unknown, Output = unknown> {
    name: string;
    safety: readonly SafetyAnnotation[];
    validate(input: unknown): Input;
    handler(validated: Input, ctx: ActionContext): Output | Promise<Output>;
}

export interface ContractInvokeContext {
    traceId?: string;
    recorder?: FlightRecorder;
}

export interface ContractRegistry {
    register<Input, Output>(action: ActionDefinition<Input, Output>): () => void;
    names(): string[];
    has(name: string): boolean;
    invoke<Output = unknown>(name: string, input?: unknown, ctx?: ContractInvokeContext): Promise<Output>;
}

const SAFETY_VALUES: ReadonlySet<string> = new Set(Object.values(SAFETY_ANNOTATIONS));

function invalidActionMeta(field: string, received: unknown, expected: unknown, fixExample: string, hint: string): FoliaContractError {
    return new FoliaContractError({
        code: 'INVALID_ARGUMENT',
        field,
        path: `/${field}`,
        message: `Invalid action definition: ${field}`,
        received,
        expected,
        fixExample,
        hint,
        recovery: 'Fix the registration at boot; a malformed action must never become callable.',
    });
}

// 记录失败（载荷含 throwing getter / revoked Proxy / sink 异常）绝不能掩盖原始契约错误或成功结果。
function safeRecord(recorder: FlightRecorder | undefined, input: LogInput): Readonly<LogRecord> | undefined {
    if (recorder === undefined) return undefined;
    try {
        return recorder.record(input);
    } catch {
        return undefined;
    }
}

export function createContractRegistry(): ContractRegistry {
    const actions = new Map<string, ActionDefinition>();

    const register = <Input, Output>(action: ActionDefinition<Input, Output>): (() => void) => {
        // 运行时防御：JS 调用方可能传入 null/非对象，类型层表达不了，先落到 unknown 再判定。
        const candidate: unknown = action;
        if (candidate === null || typeof candidate !== 'object') {
            throw invalidActionMeta('action', action, 'ActionDefinition object', 'registry.register({ name, safety, validate, handler })', 'register() received a non-object.');
        }
        if (typeof action.name !== 'string' || action.name.length === 0 || action.name.trim() !== action.name) {
            throw invalidActionMeta('name', action.name, 'non-blank string without surrounding whitespace', "registry.register({ name: 'player.play', ... })", 'Action names are the public lookup key; whitespace makes invocation ambiguous.');
        }
        if (!Array.isArray(action.safety) || action.safety.some((item: unknown) => typeof item !== 'string' || !SAFETY_VALUES.has(item))) {
            throw invalidActionMeta('safety', action.safety, Object.values(SAFETY_ANNOTATIONS), "safety: ['readOnly', 'idempotent']", 'Every action must declare its safety annotations.');
        }
        if (typeof action.validate !== 'function' || typeof action.handler !== 'function') {
            throw invalidActionMeta('handler', { validate: typeof action.validate, handler: typeof action.handler }, 'validate and handler functions', 'validate: (input) => input, handler: async (validated) => validated', 'Missing validate or handler means the action cannot be guarded or executed.');
        }
        if (actions.has(action.name)) {
            throw new FoliaContractError({
                code: 'STATE_CONFLICT',
                field: 'name',
                path: '/name',
                message: `Action "${action.name}" is already registered`,
                received: action.name,
                expected: 'an unused action name',
                fixExample: `registry.register({ name: '${action.name}.v2', ... })`,
                hint: 'Registration is append-only; silently overwriting would change live behavior.',
                recovery: 'Choose a distinct name or unregister the old action first.',
            });
        }
        const entry = action;
        const registeredName = action.name;
        actions.set(registeredName, entry);
        return () => {
            if (actions.get(registeredName) === entry) actions.delete(registeredName);
        };
    };

    const invoke = async <Output = unknown>(name: string, input?: unknown, ctx: ContractInvokeContext = {}): Promise<Output> => {
        // 入口防线：非法名直接结构化拒绝，绝不流入 suggestField 触发裸 TypeError。
        if (typeof name !== 'string' || name.trim().length === 0) {
            throw new FoliaContractError({
                code: 'INVALID_ARGUMENT',
                field: 'name',
                path: '/name',
                message: 'invoke expects a non-blank action name string',
                received: name,
                expected: 'non-blank string action name',
                fixExample: "registry.invoke('player.play', input)",
                hint: 'Non-string or blank names are rejected before lookup; dispatch never guesses silently.',
                recovery: 'Pass the exact registered name as the first argument.',
            });
        }
        const traceId = typeof ctx.traceId === 'string' && ctx.traceId.length > 0 ? ctx.traceId : createTraceId();
        const recorder = ctx.recorder;
        const action = actions.get(name);
        if (action === undefined) {
            const suggestion = suggestField(name, actions.keys());
            const error = new FoliaContractError({
                code: 'INVALID_ARGUMENT',
                field: 'action',
                path: '/action',
                message: `Unknown action "${name}"`,
                received: name,
                expected: Array.from(actions.keys()),
                fixExample: suggestion === null ? "registry.invoke('<registered action>', input)" : `registry.invoke('${suggestion}', input)`,
                hint: suggestion === null ? 'No registered action is close to this name.' : `Did you mean "${suggestion}"?`,
                recovery: 'Register the action or correct the name; dispatch never guesses silently.',
            });
            safeRecord(recorder, {
                trace_id: traceId, module: 'contract', event: 'invoke_rejected',
                state_before: input, err_code: error.code, cause: error, hint: error.hint, recovery: error.recovery,
            });
            throw error;
        }

        let validated: unknown;
        try {
            checkSafeKeys(input, { maxDepth: 32, path: '' });
            validated = await action.validate(input);
        } catch (cause) {
            const error = toFoliaError(cause, { code: 'INVALID_ARGUMENT', path: '/input' });
            safeRecord(recorder, {
                trace_id: traceId, module: 'contract', event: 'invoke_rejected',
                state_before: input, err_code: error.code, cause: error, hint: error.hint, recovery: error.recovery,
            });
            throw error;
        }

        // invoke_start 一次性捕获不可变初态快照，invoke_ok / invoke_error 复用，避免 handler 原地改写入参污染日志。
        const startEntry = safeRecord(recorder, {
            trace_id: traceId, module: 'contract', event: 'invoke_start',
            state_before: validated,
        });
        const stateBefore = startEntry === undefined ? null : startEntry.state_before;

        let output: unknown;
        try {
            output = await action.handler(validated, { traceId, recorder });
        } catch (cause) {
            const error = toFoliaError(cause);
            safeRecord(recorder, {
                trace_id: traceId, module: 'contract', event: 'invoke_error',
                state_before: stateBefore, state_after: null, err_code: error.code,
                cause: error, hint: error.hint, recovery: error.recovery,
            });
            throw error;
        }
        // invoke_ok 记录移到 handler try 之外：返回值快照抛错也不能把成功调用误判成失败。
        safeRecord(recorder, {
            trace_id: traceId, module: 'contract', event: 'invoke_ok',
            state_before: stateBefore, state_after: output,
        });
        return output as Output;
    };

    return {
        register,
        names: () => Array.from(actions.keys()),
        has: (name: string) => actions.has(name),
        invoke,
    };
}
