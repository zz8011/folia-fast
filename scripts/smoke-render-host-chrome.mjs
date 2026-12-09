#!/usr/bin/env node
// scripts/smoke-render-host-chrome.mjs
// 真 Headless Chrome WebGL2/WebGPU + WEBGL_lose_context + createFoliaCoreRuntime 实机冒烟闭环（CNV-FOLIA-PR2-02）。
import { rolldown } from 'rolldown';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TIMEOUT_MS = 30_000;
const CANVAS_SIZE = 64;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveChrome() {
    const candidates = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
    for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
    }
    throw new Error('no Chrome binary found; set CHROME_BIN');
}

async function buildBundle(entryPath) {
    const bundler = await rolldown({ input: entryPath, cwd: REPO_ROOT, logLevel: 'silent' });
    try {
        const generated = await bundler.generate({ format: 'esm' });
        const chunk = generated.output.find((item) => item.type === 'chunk');
        if (!chunk || chunk.type !== 'chunk') throw new Error('rolldown produced no JavaScript chunk');
        return chunk.code;
    } finally {
        await bundler.close();
    }
}

function pageScript() {
    return [
        'const meanChannels = (pixels) => {',
        '  let r = 0, g = 0, b = 0, lit = 0;',
        '  const count = pixels.length / 4;',
        '  for (let i = 0; i < pixels.length; i += 4) {',
        '    const R = pixels[i], G = pixels[i + 1], B = pixels[i + 2];',
        '    r += R; g += G; b += B;',
        '    if (R + G + B > 0) lit += 1;',
        '  }',
        '  return { r: r / count, g: g / count, b: b / count, rgbMean: (r + g + b) / (3 * count), nonBlackRatio: lit / count };',
        '};',
        'const readFrame = (canvas, host, hue) => {',
        "  host.setParam('hueShift', hue);",
        '  host.render(1 / 60);',
        "  const gl = canvas.getContext('webgl2');",
        '  gl.finish();',
        `  const pixels = new Uint8Array(${CANVAS_SIZE} * ${CANVAS_SIZE} * 4);`,
        `  gl.readPixels(0, 0, ${CANVAS_SIZE}, ${CANVAS_SIZE}, gl.RGBA, gl.UNSIGNED_BYTE, pixels);`,
        '  return { pixels, glError: gl.getError(), backendId: host.backendId };',
        '};',
        'const makeHost = () => {',
        "  const canvas = document.createElement('canvas');",
        `  canvas.width = ${CANVAS_SIZE}; canvas.height = ${CANVAS_SIZE};`,
        '  const registry = createEffectRegistry();',
        '  registry.register(machiEffect);',
        "  const host = createUnifiedRenderHost({ canvas, registry, env: { createCanvas: () => document.createElement('canvas') } });",
        "  host.mountEffect('machi');",
        `  host.resize(${CANVAS_SIZE}, ${CANVAS_SIZE}, 1);`,
        '  return { canvas, host };',
        '};',
        'const withTimeout = (promise, ms) => new Promise((resolve, reject) => {',
        '  const timer = setTimeout(() => reject(new Error("timeout")), ms);',
        '  promise.then(',
        '    (value) => { clearTimeout(timer); resolve(value); },',
        '    (error) => { clearTimeout(timer); reject(error); },',
        '  );',
        '});',
        'const checkWebgl2 = () => {',
        '  const { canvas, host } = makeHost();',
        '  const a = readFrame(canvas, host, 210);',
        '  const statsA = meanChannels(a.pixels);',
        '  const b = readFrame(canvas, host, 30);',
        '  const statsB = meanChannels(b.pixels);',
        '  const channelDelta = Math.abs(statsA.r - statsB.r) + Math.abs(statsA.g - statsB.g) + Math.abs(statsA.b - statsB.b);',
        '  host.dispose();',
        '  return {',
        '    pass: statsA.nonBlackRatio > 0.5 && a.glError === 0 && channelDelta > 1.0,',
        '    backendId: a.backendId,',
        '    nonBlackRatio: statsA.nonBlackRatio,',
        '    rgbMeanBefore: statsA.rgbMean, rgbMeanAfter: statsB.rgbMean,',
        '    channelMeanDelta: channelDelta, glError: a.glError,',
        '    hueShift: { before: 210, after: 30 },',
        '  };',
        '};',
        'const checkContextLost = async () => {',
        '  const { canvas, host } = makeHost();',
        "  const gl = canvas.getContext('webgl2');",
        "  const ext = gl.getExtension('WEBGL_lose_context');",
        "  if (!ext) { host.dispose(); return { pass: false, error: 'WEBGL_lose_context unavailable' }; }",
        '  let lostFired = false, restoredFired = false;',
        "  const lost = new Promise((resolve) => canvas.addEventListener('webglcontextlost', () => { lostFired = true; resolve(); }, { once: true }));",
        "  const restored = new Promise((resolve) => canvas.addEventListener('webglcontextrestored', () => { restoredFired = true; resolve(); }, { once: true }));",
        '  ext.loseContext();',
        '  await withTimeout(lost, 3000).catch(() => undefined);',
        '  const lostState = gl.isContextLost();',
        '  await new Promise((resolve) => setTimeout(resolve, 50));',
        '  ext.restoreContext();',
        '  await withTimeout(restored, 3000).catch(() => undefined);',
        '  const restoredState = gl.isContextLost();',
        '  const after = readFrame(canvas, host, 210);',
        '  const nonBlackAfterRestore = meanChannels(after.pixels).nonBlackRatio;',
        '  host.dispose();',
        '  const stats = host.getResourceStats();',
        '  return {',
        '    pass: lostFired && restoredFired && nonBlackAfterRestore > 0.5 && stats.live === 0 && stats.created === stats.released,',
        '    lostFired, restoredFired, lostState, restoredState, nonBlackAfterRestore, resourceStats: stats,',
        '  };',
        '};',
        'const checkWebgpu = async () => {',
        "  if (!navigator.gpu) return { pass: true, skipped: 'no-adapter' };",
        '  const adapter = await navigator.gpu.requestAdapter().catch(() => null);',
        "  if (!adapter) return { pass: true, skipped: 'no-adapter' };",
        '  const device = await adapter.requestDevice();',
        "  const canvas = document.createElement('canvas');",
        `  canvas.width = ${CANVAS_SIZE}; canvas.height = ${CANVAS_SIZE};`,
        '  const slab = compileUniformLayout(machiEffect.uniforms);',
        '  const backend = createWebGpuBackend({ device });',
        '  backend.init(canvas, machiEffect, slab);',
        `  backend.resize(${CANVAS_SIZE}, ${CANVAS_SIZE}, 1);`,
        '  slab.applyBatch({ rms: 0.5, spectralFlux: 0.25, beatPhase: 0.5, visualGain: 1.2, lyricBreath: 0.4, hueShift: 210, ringCount: 5, glowIntensity: 0.6 });',
        '  backend.render(slab);',
        '  backend.dispose();',
        '  const stats = backend.getResourceStats();',
        "  let vendor = 'unknown', architecture = 'unknown';",
        '  try { vendor = adapter.info ? String(adapter.info.vendor) : vendor; architecture = adapter.info ? String(adapter.info.architecture) : architecture; } catch {}',
        '  return { pass: stats.live === 0 && stats.created === stats.released, rendered: true, adapter: { vendor, architecture }, resourceStats: stats };',
        '};',
        'const checkRuntime = () => {',
        '  const { host } = makeHost();',
        '  const runtime = createFoliaCoreRuntime({ fftSize: 1024, sampleRate: 48000, renderHost: host });',
        '  const now0 = performance.now();',
        '  let finite = true;',
        '  let lastSnapshot = null;',
        '  for (let frame = 0; frame < 10; frame += 1) {',
        '    const pcm = new Float32Array(1024);',
        '    for (let i = 0; i < 1024; i += 1) pcm[i] = Math.sin(2 * Math.PI * 440 * i / 48000);',
        '    runtime.pushAudioFrame(pcm, 48000, now0 + frame * 20);',
        '    lastSnapshot = runtime.getControlSnapshot();',
        '    host.render(1 / 60);',
        '    if (!lastSnapshot.controls.every(Number.isFinite) || !Number.isFinite(lastSnapshot.rms) || !Number.isFinite(lastSnapshot.spectralFlux)) finite = false;',
        '  }',
        '  runtime.dispose();',
        '  runtime.dispose();',
        '  const stats = host.getResourceStats();',
        '  return {',
        '    pass: finite && stats.live === 0 && lastSnapshot.dominantState >= 0 && lastSnapshot.stateName.length > 0,',
        '    snapshot: lastSnapshot, resourceStats: stats,',
        '  };',
        '};',
        'window.__SMOKE_RESULT__ = null;',
        'window.addEventListener("error", (event) => { window.__SMOKE_PAGEERRORS__ = window.__SMOKE_PAGEERRORS__ || []; window.__SMOKE_PAGEERRORS__.push(String(event.message || event.error)); });',
        'window.addEventListener("unhandledrejection", (event) => { window.__SMOKE_PAGEERRORS__ = window.__SMOKE_PAGEERRORS__ || []; window.__SMOKE_PAGEERRORS__.push(String(event.reason)); });',
        '(async () => {',
        '  const report = { chromeVersion: navigator.userAgent, checks: {}, pageErrors: [] };',
        '  try { report.checks.webgl2 = await checkWebgl2(); } catch (error) { report.checks.webgl2 = { pass: false, error: String(error && error.stack || error) }; }',
        '  try { report.checks.contextLost = await checkContextLost(); } catch (error) { report.checks.contextLost = { pass: false, error: String(error && error.stack || error) }; }',
        '  try { report.checks.webgpu = await checkWebgpu(); } catch (error) { report.checks.webgpu = { pass: false, error: String(error && error.stack || error) }; }',
        '  try { report.checks.runtime = await checkRuntime(); } catch (error) { report.checks.runtime = { pass: false, error: String(error && error.stack || error) }; }',
        '  report.pageErrors = window.__SMOKE_PAGEERRORS__ || [];',
        '  window.__SMOKE_RESULT__ = JSON.stringify(report);',
        '})();',
    ].join('\n');
}

function pageHtml() {
    return [
        '<!doctype html><meta charset="utf-8"><title>folia smoke</title>',
        '<script type="module">',
        "import { compileUniformLayout, createEffectRegistry, createUnifiedRenderHost, createWebGpuBackend, machiEffect, createFoliaCoreRuntime } from '/bundle.js';",
        pageScript(),
        '</scr' + 'ipt>',
        '</html>',
    ].join('\n');
}

function connectCdp(webSocketDebuggerUrl) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(webSocketDebuggerUrl);
        const pending = new Map();
        const listeners = new Map();
        let nextId = 1;
        const failPending = (error) => {
            const entries = [...pending.values()];
            pending.clear();
            for (const entry of entries) entry.rej(error);
        };
        socket.addEventListener('open', () => resolve({
            send(method, params = {}, timeoutMs = TIMEOUT_MS) {
                return new Promise((res, rej) => {
                    const id = nextId;
                    nextId += 1;
                    const timer = setTimeout(() => {
                        if (pending.delete(id)) rej(new Error(`CDP send timeout: ${method}`));
                    }, timeoutMs);
                    pending.set(id, {
                        res: (value) => { clearTimeout(timer); res(value); },
                        rej: (error) => { clearTimeout(timer); rej(error); },
                    });
                    socket.send(JSON.stringify({ id, method, params }));
                });
            },
            close() { socket.close(); },
        }));
        socket.addEventListener('message', (event) => {
            const message = JSON.parse(String(event.data));
            if (message.id && pending.has(message.id)) {
                const entry = pending.get(message.id);
                pending.delete(message.id);
                if (message.error) entry.rej(new Error(message.error.message));
                else entry.res(message.result);
            } else if (message.method) {
                for (const handler of listeners.get(message.method) ?? []) handler(message.params);
            }
        });
        socket.addEventListener('close', () => failPending(new Error('CDP websocket closed')));
        socket.addEventListener('error', () => {
            failPending(new Error('CDP websocket error'));
            reject(new Error('CDP websocket error'));
        });
    });
}

async function waitForDevToolsPort(userDataDir, chrome) {
    const file = join(userDataDir, 'DevToolsActivePort');
    const deadline = Date.now() + 10_000;
    for (;;) {
        if (chrome.exitCode !== null) throw new Error(`Chrome exited early with code ${chrome.exitCode}`);
        try {
            const port = Number.parseInt(readFileSync(file, 'utf8').split('\n')[0], 10);
            if (Number.isInteger(port) && port > 0) return port;
        } catch {
            // 尚未写出端口文件。
        }
        if (Date.now() > deadline) throw new Error('Chrome did not write DevToolsActivePort');
        await sleep(100);
    }
}

async function findPageTarget(port) {
    const deadline = Date.now() + 10_000;
    for (;;) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/json`);
            const targets = await response.json();
            const page = targets.find((target) => target.type === 'page');
            if (page) return page;
        } catch {
            // 端点尚未就绪。
        }
        if (Date.now() > deadline) throw new Error('no CDP page target');
        await sleep(200);
    }
}

async function pollResult(client) {
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`smoke result timeout after ${TIMEOUT_MS}ms`);
        try {
            const response = await client.send('Runtime.evaluate', { expression: 'window.__SMOKE_RESULT__ || null', returnByValue: true }, remaining);
            if (response?.result?.value) return JSON.parse(response.result.value);
        } catch {
            // 导航期间执行上下文尚未就绪。
        }
        if (Date.now() > deadline) throw new Error(`smoke result timeout after ${TIMEOUT_MS}ms`);
        await sleep(250);
    }
}

function spawnChrome(userDataDir) {
    const args = [
        '--headless=new', '--no-sandbox', '--disable-gpu-sandbox', '--disable-dev-shm-usage',
        '--enable-unsafe-webgpu', '--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader',
        '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
        '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
        'about:blank',
    ];
    return new Promise((resolve, reject) => {
        const child = spawn(resolveChrome(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
        child.stderr.on('data', () => {});
        child.once('error', reject);
        child.once('spawn', () => resolve(child));
    });
}

async function main() {
    let server = null;
    let chrome = null;
    let tempDir = null;
    let userDataDir = null;
    try {
        tempDir = mkdtempSync(join(tmpdir(), 'folia-smoke-'));
        const entryPath = join(tempDir, 'smoke-entry.mjs');
        const relativeRoot = relative(tempDir, REPO_ROOT);
        writeFileSync(entryPath, [
            `export { compileUniformLayout, createEffectRegistry, createUnifiedRenderHost, createWebGpuBackend, machiEffect } from '${relativeRoot}/src/core/render-host/index.ts';`,
            `export { createFoliaCoreRuntime } from '${relativeRoot}/src/core/runtime/index.ts';`,
        ].join('\n'));
        const bundle = await buildBundle(entryPath);
        writeFileSync(join(tempDir, 'bundle.js'), bundle);
        writeFileSync(join(tempDir, 'index.html'), pageHtml());

        server = createServer((request, response) => {
            if (request.url === '/bundle.js') {
                response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
                response.end(bundle);
            } else if (request.url === '/index.html' || request.url === '/') {
                response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                response.end(pageHtml());
            } else {
                response.writeHead(404).end('not found');
            }
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;

        userDataDir = mkdtempSync(join(tmpdir(), 'folia-smoke-profile-'));
        chrome = await spawnChrome(userDataDir);
        const cdpPort = await waitForDevToolsPort(userDataDir, chrome);
        const target = await findPageTarget(cdpPort);
        const client = await connectCdp(target.webSocketDebuggerUrl);
        await client.send('Page.enable');
        await client.send('Runtime.enable');
        await client.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
        const report = await pollResult(client);
        client.close();

        const webgl2 = report.checks.webgl2?.pass === true;
        const contextLost = report.checks.contextLost?.pass === true;
        const runtime = report.checks.runtime?.pass === true;
        const webgpu = report.checks.webgpu?.pass === true || Boolean(report.checks.webgpu?.skipped);
        const noPageErrors = (report.pageErrors?.length ?? 0) === 0;
        report.verdict = {
            webgl2, contextLost, webgpu, runtime, noPageErrors,
            pass: webgl2 && contextLost && runtime && webgpu && noPageErrors,
        };

        console.log(JSON.stringify(report, null, 2));
        process.exitCode = report.verdict.pass ? 0 : 1;
    } finally {
        try { chrome?.kill('SIGKILL'); } catch { /* 已退出。 */ }
        try { server?.close(); } catch { /* 已关闭。 */ }
        try { if (tempDir) rmSync(tempDir, { recursive: true, force: true }); } catch { /* 清理失败不掩盖结果。 */ }
        try { if (userDataDir) rmSync(userDataDir, { recursive: true, force: true }); } catch { /* 清理失败不掩盖结果。 */ }
    }
}

main().catch((error) => {
    console.error('[smoke] fatal:', error);
    process.exitCode = 1;
});
