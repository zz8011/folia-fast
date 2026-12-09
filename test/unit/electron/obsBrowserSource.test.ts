import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

// test/unit/electron/obsBrowserSource.test.ts
//
// The OBS browser source is a 127.0.0.1 HTTP server main.cjs used to host inline: an SSE event
// stream, the overlay page and its static assets, gated by a per-install token. main.cjs cannot be
// imported without booting the whole app, so the server moved to electron/obsBrowserSource.cjs and
// these tests drive that production code over a real loopback socket: disabled answers 503, a wrong
// token answers 401, a path that resolves outside the dist root answers 403, connected clients get
// the bootstrap events and every later publication, and stop closes the clients.

const rootDir = path.resolve(__dirname, '../../../');
const require = createRequire(import.meta.url);
const { createObsBrowserSource } = require(path.join(rootDir, 'electron/obsBrowserSource.cjs')) as {
    createObsBrowserSource: (options: {
        store: { get: (key: string) => unknown; set: (key: string, value: unknown) => void };
        getMainWindow: () => { isDestroyed: () => boolean; webContents: { send: (channel: string, payload: unknown) => void } } | null;
        refreshBackgroundThrottling: () => void;
        isDevRuntime: () => boolean;
        getDevServerOrigin: () => string;
        distRoot: string;
    }) => {
        isEnabled: () => boolean;
        hasClients: () => boolean;
        buildStatus: () => { enabled: boolean; port: number; token: string | null; url: string | null; clientCount: number };
        startIfNeeded: () => Promise<void>;
        stop: () => Promise<void>;
        setEnabled: (enabled: boolean) => Promise<{ enabled: boolean; port: number; token: string | null; url: string | null; clientCount: number }>;
        regenerateToken: () => { enabled: boolean; port: number; token: string | null; url: string | null; clientCount: number };
        publishConfig: (config: unknown) => boolean;
        publishClock: (clock: unknown) => boolean;
        publishAudio: (audio: unknown) => boolean;
    };
};

const OBS_BROWSER_SOURCE_ENABLED_SETTING_KEY = 'OBS_BROWSER_SOURCE_ENABLED';
const OBS_BROWSER_SOURCE_PORT_SETTING_KEY = 'OBS_BROWSER_SOURCE_PORT';

const createStore = (initial: Record<string, unknown> = {}) => {
    const values = new Map<string, unknown>(Object.entries(initial));
    return {
        get: (key: string) => values.get(key),
        set: (key: string, value: unknown) => values.set(key, value),
    };
};

const getFreePort = () => new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
            reject(new Error('Failed to resolve a free port.'));
            return;
        }
        server.close(error => error ? reject(error) : resolve(address.port));
    });
    server.on('error', reject);
});

const request = (port: number, pathname: string, { timeoutMs = 3000 } = {}) => new Promise<{
    status: number; headers: http.IncomingHttpHeaders; body: string;
}>((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timed out: ${pathname}`)));
});

// A long-lived SSE client: keeps the socket open and lets a test await the accumulated stream
// matching a predicate (each waiter can match again on later publications).
const openSse = (port: number, pathname: string, timeoutMs = 3000) => new Promise<{
    text: () => string;
    close: () => void;
    waitFor: (predicate: (text: string) => boolean) => Promise<string>;
}>((resolve, reject) => {
    let text = '';
    const listeners: Array<() => void> = [];
    const notify = () => { for (const listener of [...listeners]) listener(); };
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, res => {
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; notify(); });
        res.on('error', reject);
        resolve({
            text: () => text,
            close: () => req.destroy(),
            waitFor: predicate => new Promise<string>((res2, rej) => {
                const cleanup = () => {
                    clearTimeout(timer);
                    const index = listeners.indexOf(onChunk);
                    if (index >= 0) listeners.splice(index, 1);
                };
                const onChunk = () => { if (predicate(text)) { cleanup(); res2(text); } };
                const timer = setTimeout(() => {
                    cleanup();
                    rej(new Error(`timed out waiting for SSE marker; received:\n${text}`));
                }, timeoutMs);
                listeners.push(onChunk);
                if (predicate(text)) onChunk();
            }),
        });
    });
    req.on('error', reject);
});

const tempDirs: string[] = [];
const activeSources: Array<{ stop: () => Promise<void> }> = [];

afterEach(async () => {
    await Promise.all(activeSources.splice(0).map(source => source.stop()));
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

const makeDistRoot = () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'folia-obs-dist-'));
    tempDirs.push(parent);
    const distRoot = path.join(parent, 'dist');
    mkdirSync(distRoot, { recursive: true });
    writeFileSync(path.join(distRoot, 'index.html'), '<!doctype html><title>OBS</title>', { encoding: 'utf8' });
    writeFileSync(path.join(distRoot, 'app.js'), 'console.log("obs");', { encoding: 'utf8' });
    // The traversal probe resolves to the dist root's parent, never the asset inside distRoot.
    writeFileSync(path.join(parent, 'secret.txt'), 'top secret', { encoding: 'utf8' });
    return distRoot;
};

const startSource = async (port: number, distRoot: string, initial: Record<string, unknown> = {}) => {
    const store = createStore({
        [OBS_BROWSER_SOURCE_ENABLED_SETTING_KEY]: true,
        [OBS_BROWSER_SOURCE_PORT_SETTING_KEY]: port,
        ...initial,
    });
    const source = createObsBrowserSource({
        store,
        getMainWindow: () => null,
        refreshBackgroundThrottling: () => {},
        isDevRuntime: () => false,
        getDevServerOrigin: () => 'http://127.0.0.1:5173',
        distRoot,
    });
    activeSources.push(source);
    await source.startIfNeeded();
    return { source, store };
};

describe('obsBrowserSource', () => {
    it('serves the overlay page and static assets from distRoot and refuses paths that escape it', async () => {
        const port = await getFreePort();
        const distRoot = makeDistRoot();
        const { source } = await startSource(port, distRoot);

        const index = await request(port, '/');
        expect(index.status).toBe(200);
        expect(index.headers['content-type']).toBe('text/html; charset=utf-8');
        expect(index.body).toContain('<title>OBS</title>');

        const script = await request(port, '/app.js');
        expect(script.status).toBe(200);
        expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8');
        expect(script.body).toContain('console.log("obs")');

        // %2e%2e%2f keeps its encoded slash through the URL parser, then decodes to ../ so the guard has to catch it.
        const escaped = await request(port, '/%2e%2e%2fsecret.txt');
        expect(escaped.status).toBe(403);
        expect(escaped.body).toContain('Forbidden');

        const missing = await request(port, '/no-such-file.txt');
        expect(missing.status).toBe(404);

        expect(source.hasClients()).toBe(false);
    });

    it('refuses a sibling directory that shares the distRoot prefix', async () => {
        const port = await getFreePort();
        const distRoot = makeDistRoot();
        const parent = path.dirname(distRoot);
        const evilRoot = path.join(parent, 'dist-evil');
        mkdirSync(evilRoot, { recursive: true });
        writeFileSync(path.join(evilRoot, 'secret.txt'), 'dist-evil secret', { encoding: 'utf8' });

        const { source } = await startSource(port, distRoot);

        const escaped = await request(port, '/%2e%2e%2fdist-evil%2fsecret.txt');
        expect(escaped.status).toBe(403);
        expect(escaped.body).toContain('Forbidden');
        expect(escaped.body).not.toContain('dist-evil secret');

        expect(source.hasClients()).toBe(false);
    });

    it('refuses a symlink inside distRoot that points outside it', async () => {
        const port = await getFreePort();
        const distRoot = makeDistRoot();
        const parent = path.dirname(distRoot);
        const outside = path.join(parent, 'outside.txt');
        writeFileSync(outside, 'outside secret', { encoding: 'utf8' });
        symlinkSync(outside, path.join(distRoot, 'link.txt'));

        const { source } = await startSource(port, distRoot);

        const linked = await request(port, '/link.txt');
        expect(linked.status).toBe(403);
        expect(linked.body).toContain('Forbidden');
        expect(linked.body).not.toContain('outside secret');

        expect(source.hasClients()).toBe(false);
    });

    it('serves files from a relative distRoot and still refuses escapes', async () => {
        const port = await getFreePort();
        const distRoot = makeDistRoot();
        const parent = path.dirname(distRoot);
        const evilRoot = path.join(parent, 'dist-evil');
        mkdirSync(evilRoot, { recursive: true });
        writeFileSync(path.join(evilRoot, 'secret.txt'), 'dist-evil secret', { encoding: 'utf8' });
        const relativeDistRoot = path.relative(process.cwd(), distRoot);

        await startSource(port, relativeDistRoot);

        const index = await request(port, '/');
        expect(index.status).toBe(200);
        expect(index.body).toContain('<title>OBS</title>');

        const escaped = await request(port, '/%2e%2e%2fdist-evil%2fsecret.txt');
        expect(escaped.status).toBe(403);
        expect(escaped.body).not.toContain('dist-evil secret');

        const plainEscape = await request(port, '/%2e%2e%2fsecret.txt');
        expect(plainEscape.status).toBe(403);
    });

    it('answers 400 for malformed percent-encoding instead of a 500', async () => {
        const port = await getFreePort();
        const distRoot = makeDistRoot();
        const { source } = await startSource(port, distRoot);

        const truncatedUtf8 = await request(port, '/%E0%A4%A');
        expect(truncatedUtf8.status).toBe(400);

        const invalidHex = await request(port, '/%ZZ');
        expect(invalidHex.status).toBe(400);

        expect(source.hasClients()).toBe(false);
    });

    it('answers 503 while the switch is off and 401 for a missing or wrong token', async () => {
        const port = await getFreePort();
        const distRoot = makeDistRoot();
        const { source, store } = await startSource(port, distRoot);
        const status = source.buildStatus();
        expect(status.token).not.toBeNull();

        // The store is the source of truth: flipping it without setEnabled exercises the in-flight guard.
        store.set(OBS_BROWSER_SOURCE_ENABLED_SETTING_KEY, false);
        const disabled = await request(port, `/obs/events?token=${status.token}`);
        expect(disabled.status).toBe(503);
        store.set(OBS_BROWSER_SOURCE_ENABLED_SETTING_KEY, true);

        const badToken = await request(port, `/obs/events?token=wrong-token`);
        expect(badToken.status).toBe(401);
        const noToken = await request(port, '/obs?obs=1');
        expect(noToken.status).toBe(401);
        const missingFromEvents = await request(port, '/obs/events');
        expect(missingFromEvents.status).toBe(401);

        const page = await request(port, `/obs?obs=1&token=${status.token}`);
        expect(page.status).toBe(200);
        expect(page.body).toContain('<title>OBS</title>');
    });

    it('streams the bootstrap snapshot to a new client and every publication after it', async () => {
        const port = await getFreePort();
        const distRoot = makeDistRoot();
        const { source } = await startSource(port, distRoot);
        const status = source.buildStatus();
        source.publishConfig({ accent: '#ff00ff' });
        source.publishClock({ now: '12:00' });
        source.publishAudio({ level: 0.5 });

        const stream = await openSse(port, `/obs/events?token=${status.token}`);
        await stream.waitFor(text => text.includes('event: audio'));
        expect(stream.text()).toContain(': connected');
        expect(stream.text()).toContain('event: config');
        expect(stream.text()).toContain('event: clock');
        expect(source.hasClients()).toBe(true);

        source.publishConfig({ accent: '#00ff00' });
        const afterPublish = await stream.waitFor(text => text.includes('"accent":"#00ff00"'));
        expect(afterPublish).toContain('event: config');
        stream.close();

        // Give the server a tick to observe the closed socket.
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(source.hasClients()).toBe(false);
    });

    it('regenerateToken swaps the accepted token and persists it', async () => {
        const port = await getFreePort();
        const distRoot = makeDistRoot();
        const { source } = await startSource(port, distRoot);
        const oldStatus = source.buildStatus();
        expect(oldStatus.token).not.toBeNull();

        const nextStatus = source.regenerateToken();
        expect(nextStatus.token).not.toBeNull();
        expect(nextStatus.token).not.toBe(oldStatus.token);

        const stale = await request(port, `/obs?obs=1&token=${oldStatus.token}`);
        expect(stale.status).toBe(401);
        const fresh = await request(port, `/obs?obs=1&token=${nextStatus.token}`);
        expect(fresh.status).toBe(200);
    });

    it('stop closes connected clients and setEnabled toggles the server back off and on', async () => {
        const port = await getFreePort();
        const distRoot = makeDistRoot();
        const { source } = await startSource(port, distRoot);
        const status = source.buildStatus();
        const stream = await openSse(port, `/obs/events?token=${status.token}`);
        await stream.waitFor(text => text.includes(': connected'));
        expect(source.hasClients()).toBe(true);

        await source.stop();
        expect(source.hasClients()).toBe(false);
        stream.close();

        const backOn = await source.setEnabled(true);
        expect(backOn).toMatchObject({ enabled: true, clientCount: 0 });
        const off = await source.setEnabled(false);
        expect(off).toMatchObject({ enabled: false, clientCount: 0 });
        await expect(request(port, '/obs/health')).rejects.toThrow();
    });
});
