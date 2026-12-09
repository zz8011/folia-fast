'use strict';

const fs = require('fs');
const path = require('path');
const { compareVersions, getReleaseUrl, getUpdateDiscoveryConfig, getUpdateProviderConfig, resolveReleaseChannel } = require('./updateChannels.cjs');
const { discoverUpdateVersion, settleWithin } = require('./updateCheckMirrors.cjs');
const { createUpdateDownloadPhase } = require('./updateDownloadPhase.cjs');
// electron/appUpdater.cjs：应用更新的状态机——查 GitHub（读不到就问公开镜像）、下载与安装；状态广播给主窗口，两个开关、通道和“已看过”的版本存在设置存储里。

const ENABLE_UPDATE_CHECK_SETTING_KEY = 'ENABLE_UPDATE_CHECK';
const ENABLE_AUTO_UPDATE_SETTING_KEY = 'ENABLE_AUTO_UPDATE';
const UPDATE_CHANNEL_SETTING_KEY = 'UPDATE_CHANNEL';
const LAST_SEEN_UPDATE_VERSION_SETTING_KEY = 'LAST_SEEN_UPDATE_VERSION';
const FOLIA_RELEASES_URL = 'https://github.com/chthollyphile/folia-major/releases';
const FOLIA_GITHUB_REPOSITORY = {
    owner: 'chthollyphile',
    repo: 'folia-major',
};
// The updater's requests have no working timeout in Electron (it hangs its timer on a 'socket' event
// Electron's net requests never fire), so a stalled connection to GitHub would hold the check forever.
const UPDATER_CHECK_TIMEOUT_MS = 20000;

/**
 * 应用更新。IPC 通道由 main.cjs 注册，这里只管状态和动作。
 * @param {object} dependencies
 * @param {object} dependencies.app Electron 的 app：版本号、是否打包、应用目录。
 * @param {object} dependencies.store 主进程的设置存储：两个开关、通道、已看过的版本。
 * @param {object} dependencies.session Electron 的 session：读更新元数据走它自己的分区。
 * @param {() => { autoUpdater: object }} dependencies.loadAutoUpdater 懒加载 electron-updater；加载不了时抛错。
 * @param {(url: string) => Promise<boolean>} dependencies.openExternalUrl 过了协议白名单的外链入口（externalUrlPolicy.cjs）。
 * @param {() => (object | null)} dependencies.getMainWindow 每次调用时才取主窗口：它可能还没建好，也可能已被销毁。
 * @param {string} [dependencies.platform] 所在系统，默认取 process.platform。
 * @param {Record<string, string | undefined>} [dependencies.env] 环境变量，默认取 process.env。
 */
function createAppUpdater({
    app,
    store,
    session,
    loadAutoUpdater,
    openExternalUrl,
    getMainWindow,
    platform = process.platform,
    env = process.env,
}) {
    let autoUpdater = null;
    // The updater's own check of GitHub is running: its failure is handled where it was started (the
    // mirrors get asked), so the updater's 'error' event leaves the state alone meanwhile.
    let updaterCheckRunning = false;
    // Which of the updater's downloads (only the changed blocks, or the whole installer) is running.
    const updateDownloadPhase = createUpdateDownloadPhase();
    let lastUpdateDownloadMode = null;

    const updateState = {
        status: 'idle',
        currentVersion: normalizeVersion(app.getVersion()),
        availableVersion: null,
        updateUrl: FOLIA_RELEASES_URL,
        error: null,
        lastCheckedAt: null,
        downloadProgress: null,
        // Where the last found version came from: 'github', or 'mirror' when GitHub could not be read and a
        // public proxy answered instead. The updater can only download what it has read from GitHub itself.
        checkedVia: null,
        // The last request to GitHub for this update (the check, or the download) failed: the settings
        // page then offers the two network drives up front.
        githubFailed: false,
    };

    function getUpdateCheckEnabled() {
        const configured = store.get(ENABLE_UPDATE_CHECK_SETTING_KEY);
        return configured === undefined ? true : Boolean(configured);
    }

    function getAutoUpdateEnabled() {
        return Boolean(store.get(ENABLE_AUTO_UPDATE_SETTING_KEY));
    }

    function normalizeVersion(value) {
        return typeof value === 'string' ? value.trim().replace(/^v/i, '') : '';
    }

    function getPackagedReleaseChannel() {
        try {
            const packageJsonPath = path.join(app.getAppPath(), 'package.json');
            const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
            return packageJson.foliaReleaseChannel;
        } catch {
            return null;
        }
    }

    function getCurrentReleaseChannel() {
        return resolveReleaseChannel(
            app.getVersion(),
            store.get(UPDATE_CHANNEL_SETTING_KEY) || getPackagedReleaseChannel(),
        );
    }

    function normalizeUpdateChannelSelection(value) {
        const channel = typeof value === 'string' ? value.trim().toLowerCase() : '';
        return channel === 'realeco' || channel === 'limo' || channel === 'cielo' ? channel : null;
    }

    function getUpdateCheckSupportReason() {
        return getCurrentReleaseChannel().updateEnabled ? null : 'channel';
    }

    function isUpdateCheckSupported() {
        return getUpdateCheckSupportReason() === null;
    }

    function isDevUpdatePreviewEnabled() {
        return env.ELECTRON_DEV === 'true' && env.FOLIA_DEV_UPDATE_PREVIEW === 'true';
    }

    // The preview's version as if GitHub could not be read and a mirror found it: the download then fails.
    function isDevUpdatePreviewGithubFailed() {
        return isDevUpdatePreviewEnabled() && env.FOLIA_DEV_UPDATE_PREVIEW_GITHUB_FAILED === 'true';
    }

    // Builds a believable next patch version so the preview stays aligned with package metadata.
    function getDevUpdatePreviewVersion() {
        const currentVersion = normalizeVersion(app.getVersion());
        const match = /^(\d+)\.(\d+)\.(\d+)/.exec(currentVersion);

        if (!match) {
            return '999.0.0';
        }

        return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
    }

    function isAutoUpdaterSupported() {
        return (
            platform === 'win32' &&
            isUpdateCheckSupported() &&
            app.isPackaged &&
            env.ELECTRON_DEV !== 'true' &&
            env.NODE_ENV !== 'development'
        );
    }

    function getAutoUpdateSupportReason() {
        if (!getCurrentReleaseChannel().updateEnabled) {
            return 'channel';
        }
        return platform === 'win32' ? null : 'system';
    }

    function isPackagedUpdateRuntime() {
        return app.isPackaged && env.ELECTRON_DEV !== 'true' && env.NODE_ENV !== 'development';
    }

    function getUpdateStatus() {
        const availableVersion = updateState.availableVersion;
        const isDevPreview = isDevUpdatePreviewEnabled();

        return {
            ...updateState,
            supported: isDevPreview || isAutoUpdaterSupported(),
            updateCheckSupported: isDevPreview || isUpdateCheckSupported(),
            updateCheckSupportReason: isDevPreview ? null : getUpdateCheckSupportReason(),
            platform,
            updateCheckEnabled: getUpdateCheckEnabled(),
            autoUpdateEnabled: getAutoUpdateEnabled(),
            autoUpdateSupported: isDevPreview || isAutoUpdaterSupported(),
            autoUpdateSupportReason: isDevPreview ? null : getAutoUpdateSupportReason(),
            lastSeenVersion: store.get(LAST_SEEN_UPDATE_VERSION_SETTING_KEY) || null,
            updateSeen: Boolean(
                availableVersion &&
                store.get(LAST_SEEN_UPDATE_VERSION_SETTING_KEY) === availableVersion
            ),
        };
    }

    function publishUpdateStatus() {
        const mainWindow = getMainWindow();
        if (!mainWindow || mainWindow.isDestroyed()) {
            return;
        }

        mainWindow.webContents.send('update-status-changed', getUpdateStatus());
    }

    function setUpdateState(patch) {
        Object.assign(updateState, patch);
        publishUpdateStatus();
    }

    // Load electron-updater lazily so updater failures don't block the main window.
    function ensureAutoUpdater() {
        if (autoUpdater !== null) {
            return autoUpdater;
        }

        try {
            ({ autoUpdater } = loadAutoUpdater());
        } catch (error) {
            console.error('[Updater] Failed to load electron-updater', error);
            autoUpdater = false;
        }

        return autoUpdater || null;
    }

    function setupAutoUpdater() {
        const updater = ensureAutoUpdater();
        if (!updater) {
            setUpdateState({
                status: isAutoUpdaterSupported() ? 'error' : 'idle',
                error: isAutoUpdaterSupported() ? 'Failed to initialize auto updater.' : null,
                downloadProgress: null,
            });
            return;
        }

        updater.autoDownload = false;
        if (getCurrentReleaseChannel().updateEnabled) {
            configureAutoUpdaterChannel(updater);
        }
        updater.autoInstallOnAppQuit = false;

        updater.on('checking-for-update', () => {
            setUpdateState({ status: 'checking', error: null, downloadProgress: null });
        });

        updater.on('update-available', (info) => {
            const version = normalizeVersion(info?.version);
            updateDownloadPhase.setInstaller(info);
            if (updateState.status !== 'downloading') {
                // No download running: the next one, started by the updater itself when auto-update is on, is new.
                updateDownloadPhase.restart();
                lastUpdateDownloadMode = null;
            }
            setUpdateState({
                status: 'available',
                availableVersion: version || null,
                updateUrl: getReleaseUrl(getCurrentReleaseChannel().id, version, FOLIA_RELEASES_URL),
                error: null,
                lastCheckedAt: Date.now(),
                downloadProgress: null,
                checkedVia: 'github',
                githubFailed: false,
            });
        });

        updater.on('update-not-available', () => {
            setUpdateState({
                status: 'latest',
                availableVersion: null,
                updateUrl: FOLIA_RELEASES_URL,
                error: null,
                lastCheckedAt: Date.now(),
                downloadProgress: null,
                checkedVia: 'github',
                githubFailed: false,
            });
        });

        updater.on('download-progress', (progress) => {
            const { mode, fallback } = updateDownloadPhase.phaseOf(progress);
            if (mode !== null && mode !== lastUpdateDownloadMode) {
                console.info(fallback
                    ? '[Updater] Differential download failed, downloading the full installer'
                    : `[Updater] Downloading the update: ${mode}`);
                lastUpdateDownloadMode = mode;
            }
            setUpdateState({
                status: 'downloading',
                error: null,
                downloadProgress: {
                    percent: typeof progress.percent === 'number' ? progress.percent : 0,
                    transferred: progress.transferred,
                    total: progress.total,
                    mode,
                    fallback,
                },
                githubFailed: false,
            });
        });

        updater.on('update-downloaded', (info) => {
            setUpdateState({
                status: 'downloaded',
                availableVersion: normalizeVersion(info?.version) || updateState.availableVersion,
                error: null,
                downloadProgress: null,
                githubFailed: false,
            });
        });

        updater.on('error', (error) => {
            if (updaterCheckRunning) {
                return;
            }
            setUpdateState({
                status: 'error',
                error: error instanceof Error ? error.message : String(error),
                downloadProgress: null,
                githubFailed: true,
            });
        });
    }

    // Runs the updater's check of GitHub, waiting at most UPDATER_CHECK_TIMEOUT_MS for it. A check that
    // is given up on keeps running; the updater hands it to the next caller instead of starting another.
    function runUpdaterCheck(updater) {
        updaterCheckRunning = true;
        const check = Promise.resolve(updater.checkForUpdates()).finally(() => {
            updaterCheckRunning = false;
        });
        return settleWithin(check, UPDATER_CHECK_TIMEOUT_MS, 'GitHub update check timed out.');
    }

    function configureAutoUpdaterChannel(updater) {
        const releaseChannel = getCurrentReleaseChannel();
        updater.channel = releaseChannel.updaterChannel;
        updater.allowPrerelease = releaseChannel.allowPrerelease;

        const providerConfig = getUpdateProviderConfig(releaseChannel, FOLIA_GITHUB_REPOSITORY);
        if (providerConfig) {
            updater.setFeedURL(providerConfig);
        }
    }

    async function downloadAvailableUpdate() {
        if (isDevUpdatePreviewEnabled()) {
            setUpdateState(isDevUpdatePreviewGithubFailed()
                ? { status: 'error', error: 'net::ERR_CONNECTION_RESET', downloadProgress: null, githubFailed: true }
                : { status: 'downloaded', error: null, downloadProgress: null });
            return getUpdateStatus();
        }

        if (!isAutoUpdaterSupported()) {
            setUpdateState({ status: 'unsupported', error: null });
            return getUpdateStatus();
        }

        const updater = ensureAutoUpdater();
        if (!updater) {
            setUpdateState({
                status: 'error',
                error: 'Failed to initialize auto updater.',
                downloadProgress: null,
            });
            return getUpdateStatus();
        }

        if (!updateState.availableVersion) {
            await checkForUpdates({ manual: true });
        } else if (updateState.checkedVia === 'mirror') {
            // The version came through a proxy: the updater downloads only against metadata it has read
            // from GitHub itself, so it reads it now. Failing here leaves the found version and the drives.
            try {
                updater.autoDownload = false;
                await runUpdaterCheck(updater);
            } catch (error) {
                console.warn('[Updater] GitHub still unreachable before download', error);
                setUpdateState({
                    status: 'error',
                    error: error instanceof Error ? error.message : String(error),
                    downloadProgress: null,
                    githubFailed: true,
                });
            }
        }

        if (!updateState.availableVersion || updateState.checkedVia !== 'github') {
            return getUpdateStatus();
        }

        try {
            // The updater hands back the running download instead of starting another: only a new one starts over.
            if (updateState.status !== 'downloading') {
                updateDownloadPhase.restart();
                lastUpdateDownloadMode = null;
            }
            setUpdateState({ status: 'downloading', error: null, downloadProgress: null });
            await updater.downloadUpdate();
        } catch (error) {
            setUpdateState({
                status: 'error',
                error: error instanceof Error ? error.message : String(error),
                downloadProgress: null,
                githubFailed: true,
            });
        }

        return getUpdateStatus();
    }

    async function checkForUpdates({ manual = false } = {}) {
        if (isDevUpdatePreviewEnabled()) {
            const availableVersion = getDevUpdatePreviewVersion();
            setUpdateState({
                status: 'available',
                availableVersion,
                updateUrl: getReleaseUrl(getCurrentReleaseChannel().id, availableVersion, FOLIA_RELEASES_URL),
                error: null,
                lastCheckedAt: Date.now(),
                downloadProgress: null,
                checkedVia: isDevUpdatePreviewGithubFailed() ? 'mirror' : 'github',
                githubFailed: isDevUpdatePreviewGithubFailed(),
            });
            return getUpdateStatus();
        }

        if (!getUpdateCheckEnabled() && !manual) {
            setUpdateState({ status: 'disabled', error: null, downloadProgress: null });
            return getUpdateStatus();
        }

        if (!isUpdateCheckSupported()) {
            setUpdateState({ status: 'unsupported', error: null, downloadProgress: null });
            return getUpdateStatus();
        }

        if (!isPackagedUpdateRuntime()) {
            setUpdateState({ status: 'idle', error: null, downloadProgress: null });
            return getUpdateStatus();
        }

        if (!isAutoUpdaterSupported()) {
            return checkForManualUpdateAvailability();
        }

        try {
            const updater = ensureAutoUpdater();
            if (!updater) {
                throw new Error('Failed to initialize auto updater.');
            }

            updater.autoDownload = getAutoUpdateEnabled();
            await runUpdaterCheck(updater);
        } catch (error) {
            // GitHub could not be read: the public proxies can still say whether there is a new version.
            console.warn('[Updater] GitHub update check failed, asking the mirrors', error);
            return checkForManualUpdateAvailability({ githubError: error });
        }

        return getUpdateStatus();
    }

    // Reads one update metadata file through its own session, so refreshing proxy state cannot interrupt
    // playback, provider requests or other live connections on the default one.
    async function readUpdateMetadataText(url, signal) {
        const ses = session.fromPartition('folia-update-check');
        const response = await ses.fetch(url, {
            headers: {
                Accept: 'text/yaml, text/plain',
                'User-Agent': `Folia/${app.getVersion()}`,
            },
            signal,
        });
        if (!response.ok) {
            throw new Error(`Update metadata request to ${new URL(url).host} failed: ${response.status} ${response.statusText}`);
        }
        return response.text();
    }

    // Finds the newest version without the updater: from GitHub, then from the public proxies when GitHub
    // cannot be read. `githubError` says the updater has just failed to read GitHub, which is not tried again.
    async function checkForManualUpdateAvailability({ githubError = null } = {}) {
        const releaseChannel = getCurrentReleaseChannel();
        const discovery = getUpdateDiscoveryConfig(releaseChannel, FOLIA_GITHUB_REPOSITORY);
        if (!discovery) {
            setUpdateState({ status: 'unsupported', error: null, availableVersion: null, downloadProgress: null });
            return getUpdateStatus();
        }

        setUpdateState({ status: 'checking', error: null, downloadProgress: null });

        let found;
        try {
            const ses = session.fromPartition('folia-update-check');
            await ses.setProxy({ mode: 'system' });
            await ses.forceReloadProxyConfig();
            found = await discoverUpdateVersion({ githubUrl: discovery.url, readText: readUpdateMetadataText, githubError });
        } catch (error) {
            setUpdateState({
                status: 'error',
                error: error instanceof Error ? error.message : String(error),
                lastCheckedAt: Date.now(),
                downloadProgress: null,
                githubFailed: true,
            });
            return getUpdateStatus();
        }

        const hasUpdate = compareVersions(found.version, app.getVersion()) > 0;
        setUpdateState({
            status: hasUpdate ? 'available' : 'latest',
            availableVersion: hasUpdate ? found.version : null,
            updateUrl: hasUpdate
                ? getReleaseUrl(releaseChannel.id, found.version, FOLIA_RELEASES_URL)
                : FOLIA_RELEASES_URL,
            error: null,
            lastCheckedAt: Date.now(),
            downloadProgress: null,
            checkedVia: found.via,
            githubFailed: found.via === 'mirror',
        });

        return getUpdateStatus();
    }

    function markUpdateSeen(version) {
        const normalizedVersion = normalizeVersion(version || updateState.availableVersion);

        if (normalizedVersion) {
            store.set(LAST_SEEN_UPDATE_VERSION_SETTING_KEY, normalizedVersion);
        }

        publishUpdateStatus();
        return getUpdateStatus();
    }

    async function openUpdateReleasePage(version) {
        const normalizedVersion = normalizeVersion(version || updateState.availableVersion);
        const url = normalizedVersion
            ? getReleaseUrl(getCurrentReleaseChannel().id, normalizedVersion, FOLIA_RELEASES_URL)
            : updateState.updateUrl || FOLIA_RELEASES_URL;

        await openExternalUrl(url);
        return true;
    }

    function scheduleStartupUpdateCheck() {
        if (isDevUpdatePreviewEnabled()) {
            void checkForUpdates({ manual: true });
            return;
        }

        if (!getUpdateCheckEnabled()) {
            setUpdateState({ status: 'disabled', error: null });
            return;
        }

        if (!isUpdateCheckSupported()) {
            setUpdateState({ status: 'unsupported', error: null });
            return;
        }

        if (!isPackagedUpdateRuntime()) {
            setUpdateState({ status: 'idle', error: null });
            return;
        }

        setTimeout(() => {
            checkForUpdates().catch((error) => {
                setUpdateState({
                    status: 'error',
                    error: error instanceof Error ? error.message : String(error),
                });
            });
        }, 4500);
    }

    // save-settings 写完更新相关的三项之后调用：按新值立刻查一次、下载，或把状态归位。
    function onSettingSaved(key, value) {
        if (key === ENABLE_UPDATE_CHECK_SETTING_KEY) {
            if (value) {
                checkForUpdates().catch((error) => {
                    setUpdateState({
                        status: 'error',
                        error: error instanceof Error ? error.message : String(error),
                    });
                });
            } else {
                setUpdateState({ status: 'disabled', error: null, availableVersion: null, downloadProgress: null, checkedVia: null, githubFailed: false });
            }
        }

        if (key === ENABLE_AUTO_UPDATE_SETTING_KEY) {
            publishUpdateStatus();
            if (Boolean(value) && updateState.availableVersion) {
                downloadAvailableUpdate().catch((error) => {
                    setUpdateState({
                        status: 'error',
                        error: error instanceof Error ? error.message : String(error),
                    });
                });
            }
        }

        if (key === UPDATE_CHANNEL_SETTING_KEY) {
            const updater = ensureAutoUpdater();
            if (updater) {
                configureAutoUpdaterChannel(updater);
            }

            setUpdateState({
                status: getUpdateCheckEnabled() && isUpdateCheckSupported() ? 'idle' : 'unsupported',
                availableVersion: null,
                updateUrl: FOLIA_RELEASES_URL,
                error: null,
                downloadProgress: null,
                checkedVia: null,
                githubFailed: false,
            });

            if (getUpdateCheckEnabled() && isPackagedUpdateRuntime() && isUpdateCheckSupported()) {
                checkForUpdates().catch((error) => {
                    setUpdateState({
                        status: 'error',
                        error: error instanceof Error ? error.message : String(error),
                    });
                });
            }
        }
    }

    // 安装的前提：更新器在、这个运行时能自动更新、更新已经下载完。
    function isReadyToInstall() {
        return Boolean(ensureAutoUpdater()) && isAutoUpdaterSupported() && updateState.status === 'downloaded';
    }

    // 自己再核一遍前提，不靠调用方先问：没到“已下载完”就拒绝，不把安装交给更新器。
    function quitAndInstall() {
        if (!isReadyToInstall()) {
            return false;
        }
        const updater = ensureAutoUpdater();
        if (!updater) {
            return false;
        }
        updater.quitAndInstall(false, true);
        return true;
    }

    return {
        getCurrentReleaseChannel,
        getStatus: getUpdateStatus,
        checkForUpdates,
        downloadAvailableUpdate,
        markUpdateSeen,
        openReleasePage: openUpdateReleasePage,
        setup: setupAutoUpdater,
        scheduleStartupCheck: scheduleStartupUpdateCheck,
        isReadyToInstall,
        quitAndInstall,
        onSettingSaved,
        normalizeChannelSelection: normalizeUpdateChannelSelection,
    };
}

module.exports = {
    UPDATE_CHANNEL_SETTING_KEY,
    createAppUpdater,
};
