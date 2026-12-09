import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// test/unit/electron/firstPartyAccess.test.ts：用替身窗口、会话和 fetch 驱动 electron/firstPartyAccess.cjs 的信任边界——谁算第一方、权限放行哪些、CORS 给谁绕、歌词代理肯去哪。

const require = createRequire(import.meta.url);
const { createFirstPartyAccess } = require('../../../electron/firstPartyAccess.cjs') as {
    createFirstPartyAccess: (options: Record<string, unknown>) => {
        isTrustedMainWindowContents: (webContents: { id: number } | null | undefined) => boolean;
        isTrustedRemoteControlContents: (webContents: { id: number } | null | undefined) => boolean;
        isFirstPartyWindowContents: (event: { sender: { id: number } }) => boolean;
        setupFileSystemAccessPermissionHandlers: () => void;
        setupCorsBypassHandlers: () => void;
        proxyLyricRequest: (url: string, init?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };
};

type WebContents = { id: number };
type FakeWindow = { isDestroyed: () => boolean; webContents: WebContents & { getURL: () => string } };
type ModSystem = { mediaRules: { allows(details: unknown): boolean; followRedirect(details: unknown): void }; isLyricRelayHost(host: string): boolean };
type RequestDetails = { mediaType?: string; requestingUrl?: string };
type PermissionCheck = (webContents: WebContents | null | undefined, permission: string, requestingOrigin: string, details?: RequestDetails) => boolean;
type PermissionRequest = (webContents: WebContents | null | undefined, permission: string, callback: (granted: boolean) => void, details?: RequestDetails) => void;
type HeadersReceived = (details: { url: string; responseHeaders: Record<string, string | string[]> }, callback: (response: { cancel: boolean; responseHeaders: Record<string, string | string[]> }) => void) => void;

const APP_ORIGIN = 'http://localhost:3000';

const makeWindow = (id: number, url = `${APP_ORIGIN}/index.html`, destroyed = false): FakeWindow => ({
    isDestroyed: () => destroyed,
    webContents: { id, getURL: () => url },
});

type HarnessOptions = {
    mainWindow?: FakeWindow | null;
    remoteControlWindow?: FakeWindow | null;
    modSystem?: ModSystem | null;
    fetch?: ReturnType<typeof vi.fn>;
};

const makeHarness = ({ mainWindow = null, remoteControlWindow = null, modSystem = null, fetch = vi.fn() }: HarnessOptions = {}) => {
    const permissionCheck = vi.fn();
    const permissionRequest = vi.fn();
    const onHeadersReceived = vi.fn();
    const onBeforeRedirect = vi.fn();
    const windows = { mainWindow, remoteControlWindow };
    const api = createFirstPartyAccess({
        session: {
            defaultSession: {
                setPermissionCheckHandler: permissionCheck,
                setPermissionRequestHandler: permissionRequest,
                webRequest: { onHeadersReceived, onBeforeRedirect },
            },
        },
        getMainWindow: () => windows.mainWindow,
        getRemoteControlWindow: () => windows.remoteControlWindow,
        getModSystem: () => modSystem,
        fetch,
    });
    return { api, windows, permissionCheck, permissionRequest, onHeadersReceived, onBeforeRedirect };
};

describe('first-party window contents', () => {
    it('trusts only the contents of the main window and of the remote-control window', () => {
        const { api } = makeHarness({ mainWindow: makeWindow(7), remoteControlWindow: makeWindow(9) });

        expect(api.isTrustedMainWindowContents({ id: 7 })).toBe(true);
        expect(api.isTrustedMainWindowContents({ id: 9 })).toBe(false);
        expect(api.isTrustedMainWindowContents({ id: 10 })).toBe(false);
        expect(api.isTrustedRemoteControlContents({ id: 9 })).toBe(true);
        expect(api.isTrustedRemoteControlContents({ id: 7 })).toBe(false);
        expect(api.isFirstPartyWindowContents({ sender: { id: 7 } })).toBe(true);
        expect(api.isFirstPartyWindowContents({ sender: { id: 9 } })).toBe(true);
        expect(api.isFirstPartyWindowContents({ sender: { id: 10 } })).toBe(false);
    });

    it('trusts nothing that is not there: no contents, no window, or a window that was destroyed', () => {
        const { api } = makeHarness({ mainWindow: makeWindow(7, undefined, true), remoteControlWindow: null });

        expect(api.isTrustedMainWindowContents(undefined)).toBe(false);
        expect(api.isTrustedMainWindowContents(null)).toBe(false);
        expect(api.isTrustedMainWindowContents({ id: 7 })).toBe(false);
        expect(api.isTrustedRemoteControlContents({ id: 9 })).toBe(false);
        expect(api.isFirstPartyWindowContents({ sender: { id: 7 } })).toBe(false);
    });

    it('looks the windows up every time, so one created or closed later is honoured', () => {
        const { api, windows } = makeHarness();

        expect(api.isTrustedMainWindowContents({ id: 7 })).toBe(false);
        windows.mainWindow = makeWindow(7);
        expect(api.isTrustedMainWindowContents({ id: 7 })).toBe(true);
        windows.mainWindow = makeWindow(7, undefined, true);
        expect(api.isTrustedMainWindowContents({ id: 7 })).toBe(false);
    });
});

describe('permission handlers of the default session', () => {
    const setup = (mainWindow: FakeWindow | null = makeWindow(7)) => {
        const harness = makeHarness({ mainWindow, remoteControlWindow: makeWindow(9) });
        harness.api.setupFileSystemAccessPermissionHandlers();
        expect(harness.permissionCheck).toHaveBeenCalledTimes(1);
        expect(harness.permissionRequest).toHaveBeenCalledTimes(1);
        return {
            ...harness,
            check: harness.permissionCheck.mock.calls[0][0] as PermissionCheck,
            request: harness.permissionRequest.mock.calls[0][0] as PermissionRequest,
        };
    };

    it.each(['fileSystem', 'filesystem', 'local-fonts', 'clipboard-sanitized-write', 'speaker-selection', 'unknown'])(
        'lets the main window use %s', (permission) => {
            const { check, request } = setup();

            expect(check({ id: 7 }, permission, APP_ORIGIN)).toBe(true);
            const callback = vi.fn();
            request({ id: 7 }, permission, callback, { requestingUrl: `${APP_ORIGIN}/index.html` });
            expect(callback).toHaveBeenCalledWith(true);
        },
    );

    it('lets the main window ask for the microphone, never the camera', () => {
        const { check, request } = setup();

        for (const mediaType of ['audio', 'unknown', undefined]) {
            expect(check({ id: 7 }, 'media', APP_ORIGIN, { mediaType })).toBe(true);
        }
        expect(check({ id: 7 }, 'media', APP_ORIGIN, { mediaType: 'video' })).toBe(false);

        const allowed = vi.fn();
        request({ id: 7 }, 'media', allowed, { requestingUrl: `${APP_ORIGIN}/index.html`, mediaType: 'audio' });
        expect(allowed).toHaveBeenCalledWith(true);
        const refused = vi.fn();
        request({ id: 7 }, 'media', refused, { requestingUrl: `${APP_ORIGIN}/index.html`, mediaType: 'video' });
        expect(refused).toHaveBeenCalledWith(false);
    });

    it.each(['geolocation', 'notifications', 'openExternal', 'pointerLock', 'fullscreen', 'hid', 'serial', 'usb', 'midiSysex', 'idle-detection'])(
        'refuses %s even for the main window', (permission) => {
            const { check, request } = setup();

            expect(check({ id: 7 }, permission, APP_ORIGIN)).toBe(false);
            const callback = vi.fn();
            request({ id: 7 }, permission, callback, { requestingUrl: `${APP_ORIGIN}/index.html` });
            expect(callback).toHaveBeenCalledWith(false);
        },
    );

    // The rule as it stands: the main window's contents, or whoever asks from the app's own origin.
    it('refuses every other window that asks from another origin, the remote-control one included', () => {
        const { check, request } = setup();

        for (const sender of [{ id: 9 }, { id: 10 }, null]) {
            expect(check(sender, 'fileSystem', 'https://embed.example', { requestingUrl: 'https://embed.example/frame.html' })).toBe(false);
        }
        const callback = vi.fn();
        request({ id: 10 }, 'fileSystem', callback, { requestingUrl: 'https://embed.example/frame.html' });
        expect(callback).toHaveBeenCalledWith(false);
    });

    it('trusts another window of the app own origin, by the origin it names or the address it is on', () => {
        const { check, request } = setup();

        expect(check({ id: 10 }, 'fileSystem', APP_ORIGIN, { requestingUrl: 'https://embed.example/frame.html' })).toBe(true);
        expect(check({ id: 10 }, 'fileSystem', 'https://embed.example', { requestingUrl: `${APP_ORIGIN}/index.html` })).toBe(true);
        const callback = vi.fn();
        request({ id: 9 }, 'fileSystem', callback, { requestingUrl: `${APP_ORIGIN}/index.html` });
        expect(callback).toHaveBeenCalledWith(true);
    });

    it('asks no origin of the main window own contents', () => {
        const { check, request } = setup();

        expect(check({ id: 7 }, 'fileSystem', 'https://embed.example', { requestingUrl: 'https://embed.example/frame.html' })).toBe(true);
        expect(check({ id: 7 }, 'fileSystem', '')).toBe(true);
        const callback = vi.fn();
        request({ id: 7 }, 'fileSystem', callback, { requestingUrl: 'https://embed.example/frame.html' });
        expect(callback).toHaveBeenCalledWith(true);
    });

    it('trusts a check without contents only by the app own origin', () => {
        const { check } = setup();

        expect(check(null, 'fileSystem', APP_ORIGIN)).toBe(true);
        expect(check(undefined, 'fileSystem', 'about:blank', { requestingUrl: `${APP_ORIGIN}/index.html` })).toBe(true);
        expect(check(null, 'fileSystem', 'https://embed.example')).toBe(false);
        expect(check(null, 'fileSystem', '')).toBe(false);
    });

    it('trusts by contents alone while the main window has no address yet', () => {
        const { check } = setup(makeWindow(7, ''));

        expect(check({ id: 7 }, 'fileSystem', APP_ORIGIN)).toBe(true);
        expect(check(null, 'fileSystem', '')).toBe(false);
        expect(check({ id: 9 }, 'fileSystem', APP_ORIGIN)).toBe(false);
    });
});

describe('CORS bypass of the default session', () => {
    const setup = (modSystem: ModSystem | null) => {
        const harness = makeHarness({ modSystem });
        harness.api.setupCorsBypassHandlers();
        expect(harness.onHeadersReceived).toHaveBeenCalledTimes(1);
        expect(harness.onBeforeRedirect).toHaveBeenCalledTimes(1);
        return {
            ...harness,
            onHeaders: harness.onHeadersReceived.mock.calls[0][0] as HeadersReceived,
            onRedirect: harness.onBeforeRedirect.mock.calls[0][0] as (details: unknown) => void,
        };
    };
    const makeMediaRules = () => ({
        allows: vi.fn((details: { url: string }) => details.url.startsWith('https://media.example/')),
        followRedirect: vi.fn(),
    });

    it('rewrites the CORS headers only for the requests the mod rules allow, without touching the original headers', () => {
        const mediaRules = makeMediaRules();
        const { onHeaders } = setup({ mediaRules, isLyricRelayHost: () => false });
        const responseHeaders = {
            'content-type': ['application/json'],
            'Access-Control-Allow-Origin': ['https://old.example'],
            'access-control-allow-headers': ['x-old'],
        };

        const rewritten = vi.fn();
        onHeaders({ url: 'https://media.example/a.json', responseHeaders }, rewritten);
        expect(rewritten).toHaveBeenCalledWith({
            cancel: false,
            responseHeaders: {
                'content-type': ['application/json'],
                'Access-Control-Allow-Origin': ['*'],
                'Access-Control-Allow-Headers': ['*'],
                'Access-Control-Allow-Methods': ['GET, POST, OPTIONS, PUT, DELETE'],
            },
        });
        expect(responseHeaders).toEqual({
            'content-type': ['application/json'],
            'Access-Control-Allow-Origin': ['https://old.example'],
            'access-control-allow-headers': ['x-old'],
        });

        const untouched = vi.fn();
        onHeaders({ url: 'https://other.example/a.json', responseHeaders: { 'Access-Control-Allow-Origin': ['https://old.example'] } }, untouched);
        expect(untouched).toHaveBeenCalledWith({ cancel: false, responseHeaders: { 'Access-Control-Allow-Origin': ['https://old.example'] } });
    });

    it('asks the rules for every address that parses, and hands one that does not to nobody', () => {
        const mediaRules = makeMediaRules();
        const { onHeaders } = setup({ mediaRules, isLyricRelayHost: () => false });
        const callback = vi.fn();

        onHeaders({ url: 'https://other.example/a.json', responseHeaders: {} }, callback);
        expect(mediaRules.allows).toHaveBeenCalledTimes(1);

        onHeaders({ url: 'not a url', responseHeaders: {} }, callback);
        expect(mediaRules.allows).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith({ cancel: false, responseHeaders: {} });
    });

    it('passes while the mod system is not built yet, and follows a redirect once it is', () => {
        const mediaRules = makeMediaRules();
        const notBuilt = setup(null);
        const callback = vi.fn();
        notBuilt.onHeaders({ url: 'https://media.example/a.json', responseHeaders: {} }, callback);
        expect(callback).toHaveBeenCalledWith({ cancel: false, responseHeaders: {} });
        expect(() => notBuilt.onRedirect({ url: 'https://media.example/a.json' })).not.toThrow();
        expect(mediaRules.followRedirect).not.toHaveBeenCalled();

        const built = setup({ mediaRules, isLyricRelayHost: () => false });
        built.onRedirect({ url: 'https://media.example/a.json', redirectURL: 'https://cdn.example/a.json' });
        expect(mediaRules.followRedirect).toHaveBeenCalledWith({ url: 'https://media.example/a.json', redirectURL: 'https://cdn.example/a.json' });
    });
});

describe('lyric proxy', () => {
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const makeProxy = (modSystem: Partial<ModSystem> | null = null) => {
        const fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'text/plain' }),
            text: async () => '<ttml/>',
        });
        const api = createFirstPartyAccess({
            session: { defaultSession: {} },
            getMainWindow: () => null,
            getRemoteControlWindow: () => null,
            getModSystem: () => modSystem,
            fetch,
        });
        return { fetch, proxy: api.proxyLyricRequest };
    };
    const LYRIC_RESPONSE = { ok: true, status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' }, bodyText: '<ttml/>' };

    it('forwards to the AMLL TTML DB without the headers that name the app or the connection, under a timeout', async () => {
        const { fetch, proxy } = makeProxy();

        expect(await proxy('https://api.amll.dev/db/search?q=a', {
            method: 'POST',
            headers: { Host: 'api.amll.dev', Connection: 'keep-alive', 'Content-Length': '3', Origin: 'app://main', Referer: 'app://main/index.html', 'User-Agent': 'Folia/1.2.3' },
            body: 'abc',
        })).toEqual(LYRIC_RESPONSE);

        const [url, init] = fetch.mock.calls[0] as [string, { method: string; headers: Headers; body: string; signal: AbortSignal }];
        expect(url).toBe('https://api.amll.dev/db/search?q=a');
        expect(init.method).toBe('POST');
        expect(init.body).toBe('abc');
        expect(init.signal).toBeInstanceOf(AbortSignal);
        expect([...init.headers.keys()]).toEqual(['user-agent']);
    });

    it('goes to a relay host only while a running source mod lists it, as a plain GET without the timeout', async () => {
        const isLyricRelayHost = vi.fn((host: string) => host === 'relay.example');
        const { fetch, proxy } = makeProxy({ isLyricRelayHost });

        expect(await proxy('https://relay.example/lyric?id=1')).toEqual(LYRIC_RESPONSE);
        expect(isLyricRelayHost).toHaveBeenCalledWith('relay.example');
        const [url, init] = fetch.mock.calls[0] as [string, { method: string; headers: Headers; signal?: AbortSignal }];
        expect(url).toBe('https://relay.example/lyric?id=1');
        expect(init.method).toBe('GET');
        expect(init).not.toHaveProperty('signal');
        expect([...init.headers.keys()]).toEqual([]);
    });

    it.each([
        ['a host nobody named', 'https://evil.example/lyric'],
        ['a user name that looks like the host', 'https://api.amll.dev@evil.example/lyric'],
        ['the host in the query only', 'https://evil.example/?next=https://api.amll.dev/'],
        ['a relay host no running mod lists', 'https://relay.example/lyric'],
    ])('refuses %s before any request goes out', async (_case, url) => {
        const { fetch, proxy } = makeProxy({ isLyricRelayHost: () => false });

        await expect(proxy(url)).rejects.toThrow(/^Forbidden lyric proxy host: /);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('fails before any request goes out when the address is not a URL', async () => {
        const { fetch, proxy } = makeProxy();

        await expect(proxy('not a url')).rejects.toThrow(TypeError);
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe('main.cjs wiring', () => {
    const mainCjs = readFileSync(path.resolve(__dirname, '../../../electron/main.cjs'), 'utf8');

    it('builds the policy once and keeps the IPC wrapper that hands senders to the guard factory', () => {
        expect(mainCjs).toContain("require('./firstPartyAccess.cjs')");
        expect(mainCjs).toContain('} = createFirstPartyAccess({');
        expect(mainCjs).toContain('function firstParty(channel, handler) {\n  return createSenderGuardedHandler({ channel, isTrusted: isFirstPartyWindowContents, handler });');
    });

    it('installs the session handlers on the default session and keeps the lyric proxy behind the main-window check', () => {
        expect(mainCjs).toContain('  setupFileSystemAccessPermissionHandlers();\n');
        expect(mainCjs).toContain('  setupCorsBypassHandlers();\n');
        expect(mainCjs).toContain("ipcMain.handle('lyric-proxy-fetch', async (event, url, init) => {\n  if (!isTrustedMainWindowContents(event.sender)) {");
        expect(mainCjs).toContain('  return proxyLyricRequest(url, init);');
    });
});
