// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SoraBackground from '../../../src/components/visualizer/backgrounds/sora/SoraBackground';
import soraEntry from '../../../src/components/visualizer/backgrounds/sora/entry';
import { motionValue } from 'framer-motion';
import type { AudioBands, Theme } from '../../../src/types';

// test/unit/visualizer/soraBackground.test.ts

const gl = vi.hoisted(() => {
    const state = { compileOk: true, linkOk: true };
    const context = {
        VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
        ARRAY_BUFFER: 0x8892, STATIC_DRAW: 0x88e4, FLOAT: 0x1406, COLOR_BUFFER_BIT: 0x4000,
        BLEND: 0x0be2, ONE: 1, ONE_MINUS_SRC_ALPHA: 0x0303, POINTS: 0x0000,
        createShader: vi.fn(() => ({})), shaderSource: vi.fn(), compileShader: vi.fn(),
        getShaderParameter: vi.fn((_shader: unknown, pname: number) => (pname === 0x8b81 ? state.compileOk : state.linkOk)),
        getShaderInfoLog: vi.fn(() => 'compile failed'), deleteShader: vi.fn(),
        createProgram: vi.fn(() => ({})), attachShader: vi.fn(), linkProgram: vi.fn(),
        getProgramParameter: vi.fn(() => state.linkOk), getProgramInfoLog: vi.fn(() => ''), deleteProgram: vi.fn(),
        createBuffer: vi.fn(() => ({})), bindBuffer: vi.fn(), bufferData: vi.fn(),
        getAttribLocation: vi.fn(() => 0), enableVertexAttribArray: vi.fn(), vertexAttribPointer: vi.fn(),
        getUniformLocation: vi.fn(() => ({})),
        viewport: vi.fn(), clearColor: vi.fn(), clear: vi.fn(), enable: vi.fn(), blendFunc: vi.fn(),
        useProgram: vi.fn(), uniform2f: vi.fn(), uniform1f: vi.fn(), uniform3fv: vi.fn(),
        drawArrays: vi.fn(), deleteBuffer: vi.fn(),
    };
    return { state, context };
});

let root: Root;
let host: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
let resize: () => void;
let disconnect: ReturnType<typeof vi.fn>;
const theme = { primaryColor: '#ff0000', accentColor: '#00ff00' } as Theme;
const render = (paused: boolean, nextTheme = theme, strict = false) => act(() => {
    const component = createElement(SoraBackground, { theme: nextTheme, isDaylight: false, paused });
    root.render(strict ? createElement(StrictMode, null, component) : component);
});
const tick = (now: number) => act(() => {
    const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(now);
});
const collectTs = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectTs(full));
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
    }
    return out;
};

beforeEach(() => {
    vi.clearAllMocks(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    gl.state.compileOk = true; gl.state.linkOk = true;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => gl.context as any);
    frames = new Map(); let handle = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        frames.set(++handle, callback); return handle;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
        constructor(callback: () => void) { resize = callback; }
        observe() {} disconnect = disconnect;
    });
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(() => {
    act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
});

describe('Sora background scheduling', () => {
    it('honors the shared static mode even while playback continues', () => {
        act(() => root.render(soraEntry.render({
            theme, isDaylight: false, paused: false, staticMode: true,
            audioPower: motionValue(0), audioBands: {} as AudioBands,
        })));
        tick(100); tick(200);
        expect(gl.context.drawArrays).toHaveBeenCalledTimes(1); expect(frames.size).toBe(0);
    });

    it('draws once while paused, then redraws only for palette and size changes', () => {
        render(true); tick(100); expect(gl.context.drawArrays).toHaveBeenCalledTimes(1); expect(frames.size).toBe(0);
        tick(200); expect(gl.context.drawArrays).toHaveBeenCalledTimes(1);
        render(true, { ...theme, accentColor: '#0000ff' }); tick(300);
        expect(gl.context.drawArrays).toHaveBeenCalledTimes(2); expect(frames.size).toBe(0);
        act(() => { resize(); resize(); }); expect(frames.size).toBe(1); tick(400);
        expect(gl.context.drawArrays).toHaveBeenCalledTimes(3); expect(gl.context.createProgram).toHaveBeenCalledTimes(1);
    });

    it('stops on pause and resumes without advancing by the idle time', () => {
        render(false); tick(100); tick(200);
        expect(gl.context.uniform1f.mock.calls.at(-1)?.[1]).toBeCloseTo(0.1);
        render(true); tick(300); expect(frames.size).toBe(0);
        render(false); tick(10000);
        expect(gl.context.uniform1f.mock.calls.at(-1)?.[1]).toBeCloseTo(0.1);
        tick(10100); expect(gl.context.uniform1f.mock.calls.at(-1)?.[1]).toBeCloseTo(0.2);
    });

    it('releases observers, frames and GPU resources under StrictMode', () => {
        render(false, theme, true); expect(frames.size).toBe(1); tick(100);
        act(() => root.unmount()); expect(frames.size).toBe(0);
        expect(disconnect).toHaveBeenCalledTimes(2);
        expect(gl.context.deleteProgram).toHaveBeenCalledTimes(2); expect(gl.context.deleteBuffer).toHaveBeenCalledTimes(2);
        root = createRoot(host);
    });

    it('schedules nothing for a size notice that arrives after unmount', () => {
        render(false); tick(100); expect(frames.size).toBe(1);
        act(() => root.unmount()); act(() => { resize(); resize(); });
        expect(frames.size).toBe(0);
        expect(gl.context.drawArrays).toHaveBeenCalledTimes(1);
        root = createRoot(host);
    });

    it('draws nothing and cleans up the shader when a shader fails to compile', () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        gl.state.compileOk = false;
        render(false); tick(100);
        expect(gl.context.drawArrays).not.toHaveBeenCalled();
        expect(gl.context.deleteShader).toHaveBeenCalledTimes(2);
        expect(gl.context.createBuffer).not.toHaveBeenCalled();
    });

    it('leaves no twgl.js references in src/', () => {
        const srcDir = path.resolve(process.cwd(), 'src');
        const offenders = collectTs(srcDir).filter((file) => readFileSync(file, 'utf8').includes('twgl.js'));
        expect(offenders).toEqual([]);
    });
});
