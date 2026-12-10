import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

// test/unit/electron/appUpdater.test.ts：用注入的 app/store/session 替身和假的 electron-updater 驱动 electron/appUpdater.cjs 的更新状态机，不起 Electron、不碰网络。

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
const { getUpdateMetadataMirrorUrls } = require(path.join(rootDir, 'electron/updateCheckMirrors.cjs')) as {
    getUpdateMetadataMirrorUrls: (githubUrl: string) => string[];
};

const ENABLE_UPDATE_CHECK_SETTING_KEY = 'ENABLE_UPDATE_CHECK';
const UPDATE_CHANNEL_SETTING_KEY = 'UPDATE_CHANNEL';
// Where the stable lane's metadata lives; the mirrors each prefix it with their own address.
const GITHUB_LATEST_YML = 'https://github.com/chthollyphile/folia-major/releases/latest/download/latest.yml';

type MetadataResponse = { ok: boolean; status: number; statusText: string; text: () => Promise<string> };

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

const metadata = (version = '1.2.4'): MetadataResponse => ({ ok: true, status: 200, statusText: 'OK', text: async () => `version: ${version}` });

// One update-metadata session whose fetch answers by who is being asked: GitHub itself, or a mirror.
// `partitions` records every partition asked for.
const makeMetadataSession = (answers: { github: () => Promise<MetadataResponse>; mirror: () => Promise<MetadataResponse> }) => {
    const fetch = vi.fn<(url: string, init: { headers: Record<string, string> }) => Promise<MetadataResponse>>(
        async (url) => (url.startsWith('https://github.com/') ? answers.github() : answers.mirror()),
    );
    const setProxy = vi.fn().mockResolvedValue(undefined);
    const forceReloadProxyConfig = vi.fn().mockResolvedValue(undefined);
    const partitions: string[] = [];
    const fromPartition = vi.fn((partition: string) => {
        partitions.push(partition);
        return { fetch, setProxy, forceReloadProxyConfig };
    });
    return { fetch, setProxy, forceReloadProxyConfig, partitions, fromPartition };
};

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

describe('appUpdater outside the dev preview', () => {
    const RELEASES = 'https://github.com/chthollyphile/folia-major/releases';
    const GITHUB_UNREACHABLE = new Error('net::ERR_CONNECTION_RESET');
    const bothAnswer = (version = '1.2.4') => ({ github: async () => metadata(version), mirror: async () => metadata(version) });
    const makePackagedWindowsApi = (
        updater: ReturnType<typeof makeUpdater>,
        session: ReturnType<typeof makeMetadataSession>,
        overrides: Record<string, unknown> = {},
    ) => makeApi({ platform: 'win32', loadAutoUpdater: () => ({ autoUpdater: updater }), session, ...overrides });

    it("on packaged Windows the updater's own check of GitHub finds the version, without downloading on its own", async () => {
        const updater = makeUpdater();
        updater.checkForUpdates.mockImplementation(async () => {
            updater.emit('update-available', { version: '1.2.5' });
        });
        const session = makeMetadataSession(bothAnswer('1.2.5'));
        const api = makePackagedWindowsApi(updater, session);
        api.setup();
        expect(updater.setFeedURL).toHaveBeenCalledWith({ provider: 'github', owner: 'chthollyphile', repo: 'folia-major', channel: 'latest' });
        expect(updater.autoInstallOnAppQuit).toBe(false);

        expect(await api.checkForUpdates()).toMatchObject({
            status: 'available',
            availableVersion: '1.2.5',
            checkedVia: 'github',
            githubFailed: false,
            updateUrl: `${RELEASES}/tag/v1.2.5`,
        });
        expect(updater.autoDownload).toBe(false);
        expect(updater.downloadUpdate).not.toHaveBeenCalled();
        expect(session.fetch).not.toHaveBeenCalled();
    });

    it('when the updater cannot read GitHub the mirrors are asked instead, and GitHub is not read twice', async () => {
        const updater = makeUpdater();
        updater.checkForUpdates.mockRejectedValue(GITHUB_UNREACHABLE);
        const session = makeMetadataSession(bothAnswer());
        const api = makePackagedWindowsApi(updater, session);
        api.setup();

        expect(await api.checkForUpdates()).toMatchObject({
            status: 'available',
            availableVersion: '1.2.4',
            checkedVia: 'mirror',
            githubFailed: true,
            error: null,
            updateUrl: `${RELEASES}/tag/v1.2.4`,
        });
        const askedUrls = session.fetch.mock.calls.map(([url]) => url);
        expect([...askedUrls].sort()).toEqual([...getUpdateMetadataMirrorUrls(GITHUB_LATEST_YML)].sort());
    });

    it("the updater's own error event during a check does not overwrite what the mirrors found", async () => {
        const updater = makeUpdater();
        updater.checkForUpdates.mockImplementation(async () => {
            updater.emit('error', GITHUB_UNREACHABLE);
            throw GITHUB_UNREACHABLE;
        });
        const send = vi.fn();
        const api = makePackagedWindowsApi(updater, makeMetadataSession(bothAnswer()), {
            getMainWindow: () => ({ isDestroyed: () => false, webContents: { send } }),
        });
        api.setup();

        expect(await api.checkForUpdates()).toMatchObject({ status: 'available', availableVersion: '1.2.4', checkedVia: 'mirror', error: null });
        // The window is told every state change: a flash of "error" before the mirror's answer would show in the settings page.
        const published = send.mock.calls.map(([channel, status]) => ({ channel, status: status as { status: string } }));
        expect(published.length).toBeGreaterThan(0);
        expect(published.every(({ channel }) => channel === 'update-status-changed')).toBe(true);
        expect(published.map(({ status }) => status.status)).not.toContain('error');
    });

    it('a version found through a mirror is not downloaded while GitHub still cannot be read', async () => {
        const updater = makeUpdater();
        updater.checkForUpdates.mockRejectedValue(GITHUB_UNREACHABLE);
        const session = makeMetadataSession(bothAnswer());
        const api = makePackagedWindowsApi(updater, session);
        api.setup();
        await api.checkForUpdates();
        const readsDuringTheCheck = session.fetch.mock.calls.length;

        expect(await api.downloadAvailableUpdate()).toMatchObject({
            status: 'error',
            error: 'net::ERR_CONNECTION_RESET',
            githubFailed: true,
            availableVersion: '1.2.4',
        });
        expect(updater.downloadUpdate).not.toHaveBeenCalled();
        expect(session.fetch).toHaveBeenCalledTimes(readsDuringTheCheck);
        expect(api.isReadyToInstall()).toBe(false);
        expect(api.quitAndInstall()).toBe(false);
        expect(updater.quitAndInstall).not.toHaveBeenCalled();
    });

    it('once GitHub answers again the download goes ahead from GitHub, and the update installs', async () => {
        const updater = makeUpdater();
        let githubReachable = false;
        updater.checkForUpdates.mockImplementation(async () => {
            if (!githubReachable) {
                throw GITHUB_UNREACHABLE;
            }
            updater.emit('update-available', { version: '1.2.5' });
        });
        const api = makePackagedWindowsApi(updater, makeMetadataSession(bothAnswer('1.2.5')));
        api.setup();
        expect(await api.checkForUpdates()).toMatchObject({ checkedVia: 'mirror', githubFailed: true });

        githubReachable = true;
        expect(await api.downloadAvailableUpdate()).toMatchObject({
            status: 'downloading',
            availableVersion: '1.2.5',
            checkedVia: 'github',
            githubFailed: false,
            error: null,
        });
        expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
        expect(updater.downloadUpdate).toHaveBeenCalledTimes(1);

        updater.emit('update-downloaded', { version: '1.2.5' });
        expect(api.isReadyToInstall()).toBe(true);
        expect(api.quitAndInstall()).toBe(true);
        expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true);
    });

    it("when no mirror answers either, the failure shown is GitHub's own", async () => {
        const updater = makeUpdater();
        updater.checkForUpdates.mockRejectedValue(GITHUB_UNREACHABLE);
        const api = makePackagedWindowsApi(updater, makeMetadataSession({
            github: async () => metadata(),
            mirror: async () => ({ ok: false, status: 503, statusText: 'Service Unavailable', text: async () => '' }),
        }));
        api.setup();

        expect(await api.checkForUpdates()).toMatchObject({
            status: 'error',
            error: 'net::ERR_CONNECTION_RESET',
            githubFailed: true,
            availableVersion: null,
        });
        expect(api.isReadyToInstall()).toBe(false);
    });

    it('a proxy answering with a page instead of the metadata is not taken for a version', async () => {
        const updater = makeUpdater();
        updater.checkForUpdates.mockRejectedValue(GITHUB_UNREACHABLE);
        const api = makePackagedWindowsApi(updater, makeMetadataSession({
            github: async () => metadata(),
            mirror: async () => ({ ok: true, status: 200, statusText: 'OK', text: async () => '<html>sign in to the proxy</html>' }),
        }));
        api.setup();

        expect(await api.checkForUpdates()).toMatchObject({ status: 'error', error: 'net::ERR_CONNECTION_RESET', availableVersion: null });
    });

    it('outside Windows the version is found by reading the metadata itself, through its own session partition', async () => {
        const session = makeMetadataSession(bothAnswer());
        const api = makeApi({ platform: 'darwin', session });

        expect(await api.checkForUpdates()).toMatchObject({ status: 'available', availableVersion: '1.2.4', checkedVia: 'github', githubFailed: false });
        expect(session.partitions).toEqual(['folia-update-check', 'folia-update-check']);
        expect(session.setProxy).toHaveBeenCalledWith({ mode: 'system' });
        expect(session.forceReloadProxyConfig).toHaveBeenCalledTimes(1);
        expect(session.fetch).toHaveBeenCalledTimes(1);
        const [url, init] = session.fetch.mock.calls[0];
        expect(url).toBe(GITHUB_LATEST_YML);
        expect(init.headers).toMatchObject({ Accept: 'text/yaml, text/plain', 'User-Agent': 'Folia/1.2.3' });
    });

    it('outside Windows the mirrors are asked when the metadata read from GitHub fails', async () => {
        const api = makeApi({
            platform: 'linux',
            session: makeMetadataSession({ github: async () => { throw new TypeError('fetch failed'); }, mirror: async () => metadata('1.2.4') }),
        });

        expect(await api.checkForUpdates()).toMatchObject({ status: 'available', availableVersion: '1.2.4', checkedVia: 'mirror', githubFailed: true, error: null });
    });

    it('a read that fails everywhere is reported, and the next check recovers to GitHub', async () => {
        let githubReachable = false;
        const session = makeMetadataSession({
            github: async () => {
                if (!githubReachable) {
                    throw new Error('net::ERR_NAME_NOT_RESOLVED');
                }
                return metadata('1.2.4');
            },
            mirror: async () => {
                throw new Error('mirror did not answer');
            },
        });
        const api = makeApi({ platform: 'linux', session });

        expect(await api.checkForUpdates()).toMatchObject({
            status: 'error',
            error: 'net::ERR_NAME_NOT_RESOLVED',
            githubFailed: true,
            availableVersion: null,
        });

        githubReachable = true;
        expect(await api.checkForUpdates()).toMatchObject({
            status: 'available',
            availableVersion: '1.2.4',
            checkedVia: 'github',
            githubFailed: false,
            error: null,
        });
    });

    it('the same version in the metadata means latest, with nothing to download', async () => {
        const api = makeApi({ platform: 'linux', session: makeMetadataSession(bothAnswer('1.2.3')) });

        expect(await api.checkForUpdates()).toMatchObject({ status: 'latest', availableVersion: null, updateUrl: RELEASES });
        expect(await api.downloadAvailableUpdate()).toMatchObject({ status: 'unsupported' });
    });

    it('outside Windows the restart is refused even when the state says downloaded', () => {
        const updater = makeUpdater();
        const api = makeApi({ platform: 'linux', loadAutoUpdater: () => ({ autoUpdater: updater }) });
        api.setup();

        updater.emit('update-downloaded', { version: '1.2.4' });
        expect(api.getStatus().status).toBe('downloaded');
        expect(api.isReadyToInstall()).toBe(false);
        expect(api.quitAndInstall()).toBe(false);
        expect(updater.quitAndInstall).not.toHaveBeenCalled();
    });

    it('an unpackaged build never asks the network and never becomes ready to install', async () => {
        const updater = makeUpdater();
        const session = makeMetadataSession(bothAnswer());
        const unpackaged = makeApi({ app: makeApp({ isPackaged: false }), platform: 'win32', loadAutoUpdater: () => ({ autoUpdater: updater }), session });
        unpackaged.setup();
        unpackaged.scheduleStartupCheck();

        expect(await unpackaged.checkForUpdates({ manual: true })).toMatchObject({ status: 'idle' });
        expect(await unpackaged.downloadAvailableUpdate()).toMatchObject({ status: 'unsupported' });
        updater.emit('update-downloaded', { version: '1.2.4' });
        expect(unpackaged.isReadyToInstall()).toBe(false);
        expect(unpackaged.quitAndInstall()).toBe(false);
        expect(updater.checkForUpdates).not.toHaveBeenCalled();
        expect(updater.quitAndInstall).not.toHaveBeenCalled();
        expect(session.fetch).not.toHaveBeenCalled();
    });

    it.each([
        ['a damaged package.json', '{"name": "folia", "foliaReleaseChannel": "limo"', '1.2.3', 'realeco'],
        ['a missing package.json', null, '1.2.3-alpha.7', 'cielo'],
        ['a package.json naming an unknown lane', '{"foliaReleaseChannel": "bogus"}', '1.2.3', 'realeco'],
        ['a package.json naming a lane', '{"foliaReleaseChannel": "limo"}', '1.2.3', 'limo'],
    ])('reads the lane from the version when the app folder has %s', async (_case, packageJson, version, lane) => {
        const appDir = mkdtempSync(path.join(tmpdir(), 'folia-app-updater-'));
        try {
            if (packageJson !== null) {
                writeFileSync(path.join(appDir, 'package.json'), packageJson);
            }
            const api = makeApi({
                app: makeApp({ getAppPath: () => appDir, getVersion: () => version }),
                session: makeMetadataSession(bothAnswer('1.2.4')),
            });

            expect(api.getCurrentReleaseChannel().id).toBe(lane);
            expect(await api.checkForUpdates()).toMatchObject({ status: 'available', availableVersion: '1.2.4', checkedVia: 'github', error: null });
        } finally {
            rmSync(appDir, { recursive: true, force: true });
        }
    });

    it('when electron-updater cannot be loaded on packaged Windows, the mirrors still answer the check', async () => {
        const session = makeMetadataSession(bothAnswer());
        const api = makeApi({ platform: 'win32', session });

        expect(await api.checkForUpdates()).toMatchObject({ status: 'available', availableVersion: '1.2.4', checkedVia: 'mirror', githubFailed: true });
        expect(api.isReadyToInstall()).toBe(false);
    });

    it('a package.json naming the internal lane turns the check off without asking the network', async () => {
        const appDir = mkdtempSync(path.join(tmpdir(), 'folia-app-updater-'));
        const updater = makeUpdater();
        const session = makeMetadataSession(bothAnswer());
        try {
            writeFileSync(path.join(appDir, 'package.json'), '{"foliaReleaseChannel": "internal"}');
            const internal = makeApi({
                app: makeApp({ getAppPath: () => appDir }),
                platform: 'win32',
                loadAutoUpdater: () => ({ autoUpdater: updater }),
                session,
            });

            expect(internal.getCurrentReleaseChannel().id).toBe('internal');
            expect(internal.getStatus()).toMatchObject({
                updateCheckSupported: false,
                updateCheckSupportReason: 'channel',
                autoUpdateSupported: false,
                autoUpdateSupportReason: 'channel',
            });
            expect(await internal.checkForUpdates({ manual: true })).toMatchObject({ status: 'unsupported' });
            internal.scheduleStartupCheck();
            expect(internal.getStatus().status).toBe('unsupported');
            expect(updater.checkForUpdates).not.toHaveBeenCalled();
            expect(session.fetch).not.toHaveBeenCalled();
        } finally {
            rmSync(appDir, { recursive: true, force: true });
        }
    });

    it('quitAndInstall refuses on its own until an update is downloaded', () => {
        const updater = makeUpdater();
        const api = makePackagedWindowsApi(updater, makeMetadataSession(bothAnswer()));
        api.setup();

        expect(api.quitAndInstall()).toBe(false);
        updater.emit('update-available', { version: '1.2.4' });
        expect(api.quitAndInstall()).toBe(false);
        updater.emit('download-progress', { percent: 50, transferred: 5, total: 10 });
        expect(api.getStatus().status).toBe('downloading');
        expect(api.quitAndInstall()).toBe(false);
        expect(updater.quitAndInstall).not.toHaveBeenCalled();

        updater.emit('update-downloaded', { version: '1.2.4' });
        expect(api.quitAndInstall()).toBe(true);
        expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
        expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true);
    });

    it('the dev preview can show a download but never installs it', async () => {
        const updater = makeUpdater();
        const api = makeApi({
            env: { ELECTRON_DEV: 'true', FOLIA_DEV_UPDATE_PREVIEW: 'true' },
            loadAutoUpdater: () => ({ autoUpdater: updater }),
        });

        expect(await api.downloadAvailableUpdate()).toMatchObject({ status: 'downloaded' });
        expect(api.isReadyToInstall()).toBe(false);
        expect(api.quitAndInstall()).toBe(false);
        expect(updater.quitAndInstall).not.toHaveBeenCalled();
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
        // set-enabled 随播放桥接搬到了 electron/playbackBridgeIpc.cjs（Wave 4G）：main.cjs 把 obsBrowserSource
        // 交给那边的宿主，处理函数回到的还是同一个开关。
        expect(mainCjs).toContain('const playbackBridgeHost = createPlaybackBridgeHost({');
        expect(mainCjs).toContain('  obsBrowserSource,\n  lyricApi,\n  discordPresence,\n  voiceInputPauseMonitor,\n  stageApi,\n  buildPlaybackSyncBridgeStatus,\n});\nplaybackBridgeHost.registerIpc();');
        const setEnabled = readFileSync(path.join(rootDir, 'electron/playbackBridgeIpc.cjs'), 'utf8')
            .match(/ipcMain\.handle\('obs-browser-source-set-enabled',[\s\S]*?\n {8}\}\);/)?.[0] ?? '';
        expect(setEnabled).toContain('if (!isTrustedMainWindowContents(event.sender)) {');
        expect(setEnabled).toContain('return obsBrowserSource.setEnabled(enabled);');
        expect(mainCjs).toContain('return appUpdater.getStatus();');
        expect(mainCjs).toContain('if (!appUpdater.isReadyToInstall()) {');
        expect(mainCjs).toContain('return appUpdater.quitAndInstall();');
    });

    it('registers the install command for the first party only', () => {
        expect(mainCjs).toContain("ipcMain.handle('updates-quit-and-install', firstParty('updates-quit-and-install', () => {");
    });
});
