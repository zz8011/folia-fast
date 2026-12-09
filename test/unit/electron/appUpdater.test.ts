import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

// test/unit/electron/appUpdater.test.ts
//
// The update state machine moved out of main.cjs into electron/appUpdater.cjs. main.cjs still owns
// the IPC registrations; this file drives the production factory with injected app/store/session
// doubles and a fake electron-updater so the state transitions, the two toggles, the release lane,
// the "seen" marker and the install guard are exercised without booting Electron or touching the
// network. The last block asserts only the main.cjs wiring, as ipcSecurity.test.ts does.

const rootDir = path.resolve(__dirname, '../../../');
const require = createRequire(import.meta.url);
const { createAppUpdater } = require(path.join(rootDir, 'electron/appUpdater.cjs')) as {
    createAppUpdater: (options: Record<string, unknown>) => {
        getCurrentReleaseChannel: () => { id: string };
        getStatus: () => Record<string, unknown> & { status: string; availableVersion: string | null; lastSeenVersion: string | null; updateSeen: boolean };
        checkForUpdates: (options?: { manual?: boolean }) => Promise<Record<string, unknown>>;
        downloadAvailableUpdate: () => Promise<Record<string, unknown>>;
        markUpdateSeen: (version?: string) => Record<string, unknown>;
        openReleasePage: (version?: string) => Promise<boolean>;
        setup: () => void;
        scheduleStartupCheck: () => void;
        isReadyToInstall: () => boolean;
        quitAndInstall: () => boolean;
        onSettingSaved: (key: string, value: unknown) => void;
        normalizeChannelSelection: (value: unknown) => string | null;
    };
};

const ENABLE_UPDATE_CHECK_SETTING_KEY = 'ENABLE_UPDATE_CHECK';
const UPDATE_CHANNEL_SETTING_KEY = 'UPDATE_CHANNEL';

const createStore = (initial: Record<string, unknown> = {}) => {
    const values = new Map<string, unknown>(Object.entries(initial));
    return {
        get: (key: string) => values.get(key),
        set: (key: string, value: unknown) => values.set(key, value),
    };
};

const makeApp = (overrides: Record<string, unknown> = {}) => ({
    getVersion: () => '1.2.3',
    getAppPath: () => '/tmp/folia-app',
    isPackaged: true,
    ...overrides,
});

const makeSession = () => ({
    fromPartition: () => ({
        fetch: async () => ({ ok: true, status: 200, statusText: 'OK', text: async () => 'version: 1.2.4' }),
        setProxy: async () => {},
        forceReloadProxyConfig: async () => {},
    }),
});

const makeUpdater = () => Object.assign(new EventEmitter(), {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    channel: undefined as unknown,
    allowPrerelease: undefined as unknown,
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn().mockResolvedValue(undefined),
    downloadUpdate: vi.fn().mockResolvedValue(undefined),
    quitAndInstall: vi.fn(),
});

const makeApi = (overrides: Record<string, unknown> = {}) => createAppUpdater({
    app: makeApp(),
    store: createStore(),
    session: makeSession(),
    loadAutoUpdater: () => { throw new Error('electron-updater not loaded'); },
    openExternalUrl: vi.fn().mockResolvedValue(true),
    getMainWindow: () => null,
    platform: 'linux',
    env: {},
    ...overrides,
});

describe('appUpdater', () => {
    it('reports auto-update as unsupported outside Windows but the check as available', () => {
        const api = makeApi({ platform: 'linux' });
        expect(api.getStatus()).toMatchObject({
            platform: 'linux',
            supported: false,
            autoUpdateSupported: false,
            autoUpdateSupportReason: 'system',
            updateCheckSupported: true,
            updateCheckSupportReason: null,
        });
    });

    it('reports auto-update as supported on packaged Windows', () => {
        const api = makeApi({ platform: 'win32' });
        expect(api.getStatus()).toMatchObject({
            platform: 'win32',
            supported: true,
            autoUpdateSupported: true,
            autoUpdateSupportReason: null,
        });
    });

    it('accepts only the three release lanes, case-insensitively', () => {
        const api = makeApi();
        expect(api.normalizeChannelSelection('realeco')).toBe('realeco');
        expect(api.normalizeChannelSelection('LIMO')).toBe('limo');
        expect(api.normalizeChannelSelection('cielo')).toBe('cielo');
        expect(api.normalizeChannelSelection('bogus')).toBeNull();
        expect(api.normalizeChannelSelection('')).toBeNull();
        expect(api.normalizeChannelSelection(42)).toBeNull();
    });

    it('dev preview check bumps the patch version and reports it as available from GitHub', async () => {
        const api = makeApi({ env: { ELECTRON_DEV: 'true', FOLIA_DEV_UPDATE_PREVIEW: 'true' } });
        const status = await api.checkForUpdates();
        expect(status).toMatchObject({ status: 'available', availableVersion: '1.2.4', checkedVia: 'github' });
    });

    it('dev preview download is marked downloaded, or error when the mirror preview failed', async () => {
        const downloaded = makeApi({ env: { ELECTRON_DEV: 'true', FOLIA_DEV_UPDATE_PREVIEW: 'true' } });
        expect(await downloaded.downloadAvailableUpdate()).toMatchObject({ status: 'downloaded' });

        const failed = makeApi({
            env: { ELECTRON_DEV: 'true', FOLIA_DEV_UPDATE_PREVIEW: 'true', FOLIA_DEV_UPDATE_PREVIEW_GITHUB_FAILED: 'true' },
        });
        expect(await failed.downloadAvailableUpdate()).toMatchObject({ status: 'error', error: 'net::ERR_CONNECTION_RESET' });
    });

    it('setup reports an error when electron-updater cannot be loaded', () => {
        const api = makeApi({ platform: 'win32', loadAutoUpdater: () => { throw new Error('no electron-updater'); } });
        api.setup();
        expect(api.getStatus()).toMatchObject({ status: 'error', error: 'Failed to initialize auto updater.' });
    });

    it('guards the install behind a downloaded update and hands the restart to the updater', () => {
        const updater = makeUpdater();
        const api = makeApi({ platform: 'win32', loadAutoUpdater: () => ({ autoUpdater: updater }) });
        api.setup();
        expect(api.isReadyToInstall()).toBe(false);

        updater.emit('update-downloaded', { version: '1.2.4' });
        expect(api.getStatus()).toMatchObject({ status: 'downloaded', availableVersion: '1.2.4' });
        expect(api.isReadyToInstall()).toBe(true);
        expect(api.quitAndInstall()).toBe(true);
        expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true);
    });

    it('markUpdateSeen persists the version and reflects it in the status', async () => {
        const api = makeApi({ env: { ELECTRON_DEV: 'true', FOLIA_DEV_UPDATE_PREVIEW: 'true' } });
        await api.checkForUpdates();
        api.markUpdateSeen();
        expect(api.getStatus()).toMatchObject({ lastSeenVersion: '1.2.4', updateSeen: true });
    });

    it('openReleasePage opens the release tag URL for the found version', async () => {
        const openExternalUrl = vi.fn().mockResolvedValue(true);
        const api = makeApi({ env: { ELECTRON_DEV: 'true', FOLIA_DEV_UPDATE_PREVIEW: 'true' }, openExternalUrl });
        await api.checkForUpdates();
        expect(await api.openReleasePage()).toBe(true);
        expect(openExternalUrl).toHaveBeenCalledWith('https://github.com/chthollyphile/folia-major/releases/tag/v1.2.4');
    });

    it('onSettingSaved turns the check off and re-reads the selected lane', () => {
        const store = createStore();
        const api = makeApi({ app: makeApp({ isPackaged: false }), store });
        api.onSettingSaved(ENABLE_UPDATE_CHECK_SETTING_KEY, false);
        expect(api.getStatus().status).toBe('disabled');

        store.set(UPDATE_CHANNEL_SETTING_KEY, 'cielo');
        api.onSettingSaved(UPDATE_CHANNEL_SETTING_KEY, 'cielo');
        expect(api.getCurrentReleaseChannel().id).toBe('cielo');
        expect(api.getStatus().status).toBe('idle');
    });

    it('scheduleStartupCheck reports disabled when the check is off', () => {
        const store = createStore({ [ENABLE_UPDATE_CHECK_SETTING_KEY]: false });
        const api = makeApi({ store });
        api.scheduleStartupCheck();
        expect(api.getStatus().status).toBe('disabled');
    });
});

describe('main.cjs wiring', () => {
    const mainCjs = readFileSync(path.join(rootDir, 'electron/main.cjs'), 'utf8');

    it('wires the extracted modules into the app lifecycle and IPC handlers', () => {
        expect(mainCjs).toContain("require('./appUpdater.cjs')");
        expect(mainCjs).toContain("require('./obsBrowserSource.cjs')");
        expect(mainCjs).toContain('createAppUpdater({');
        expect(mainCjs).toContain('createObsBrowserSource({');
        expect(mainCjs).toContain('appUpdater.setup();');
        expect(mainCjs).toContain('await obsBrowserSource.startIfNeeded();');
        expect(mainCjs).toContain('appUpdater.scheduleStartupCheck();');
        expect(mainCjs).toContain('return obsBrowserSource.setEnabled(enabled);');
        expect(mainCjs).toContain('return appUpdater.getStatus();');
        expect(mainCjs).toContain('if (!appUpdater.isReadyToInstall()) {');
        expect(mainCjs).toContain('return appUpdater.quitAndInstall();');
    });
});
