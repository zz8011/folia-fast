// 声明式契约注册表：注册即声明安全语义，invoke 统一做存在性、入参防线、前后态记录与错误归一。
import { FoliaContractError, suggestField, toFoliaError } from './errors.ts';
import { checkSafeKeys } from './schema.ts';
import { createTraceId, type FlightRecorder } from './log.ts';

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
        actions.set(action.name, action);
        return () => {
            actions.delete(action.name);
        };
    };

    const invoke = async <Output = unknown>(name: string, input?: unknown, ctx: ContractInvokeContext = {}): Promise<Output> => {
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
            recorder?.record({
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
            recorder?.record({
                trace_id: traceId, module: 'contract', event: 'invoke_rejected',
                state_before: input, err_code: error.code, cause: error, hint: error.hint, recovery: error.recovery,
            });
            throw error;
        }

        recorder?.record({
            trace_id: traceId, module: 'contract', event: 'invoke_start',
            state_before: validated,
        });
        try {
            const output = await action.handler(validated, { traceId, recorder });
            recorder?.record({
                trace_id: traceId, module: 'contract', event: 'invoke_ok',
                state_before: validated, state_after: output,
            });
            return output as Output;
        } catch (cause) {
            const error = toFoliaError(cause);
            recorder?.record({
                trace_id: traceId, module: 'contract', event: 'invoke_error',
                state_before: validated, state_after: null, err_code: error.code,
                cause: error, hint: error.hint, recovery: error.recovery,
            });
            throw error;
        }
    };

    return {
        register,
        names: () => Array.from(actions.keys()),
        has: (name: string) => actions.has(name),
        invoke,
    };
}
