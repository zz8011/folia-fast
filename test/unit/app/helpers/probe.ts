import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';

// test/unit/app/helpers/probe.ts — 把 hook 或组件挂进 jsdom 的最小夹具：记下 hook 每次渲染的返回值，组件给容器，都能重渲染、卸载。

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export interface HookProbe<T> {
    /** hook 每次渲染的返回值，按先后。 */
    seen: T[];
    last: () => T;
    rerender: () => void;
    unmount: () => void;
}

export const mountHook = <T>(useHook: () => T): HookProbe<T> => {
    const seen: T[] = [];
    const Probe = () => {
        seen.push(useHook());
        return null;
    };
    const root = createRoot(document.createElement('div'));
    act(() => { root.render(createElement(Probe)); });
    return {
        seen,
        last: () => seen[seen.length - 1],
        rerender: () => { act(() => { root.render(createElement(Probe)); }); },
        unmount: () => { act(() => { root.unmount(); }); },
    };
};

export interface View {
    container: HTMLElement;
    render: (element: ReactElement) => Promise<void>;
    unmount: () => Promise<void>;
}

/** 懒加载的子组件要等 chunk 解析，所以渲染与卸载都是异步的。 */
export const mountView = (): View => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    return {
        container,
        render: async element => { await act(async () => { root.render(element); }); },
        unmount: async () => {
            await act(async () => { root.unmount(); });
            container.remove();
        },
    };
};
