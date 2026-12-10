'use strict';

const { createSenderGuardedHandler } = require('./ipcAccessGuard.cjs');

// electron/playbackBridgeIpc.cjs：播放状态通向别的程序的几座桥（OBS 浏览器源、歌词 API、Discord Rich Presence、Stage）在主进程一侧的 IPC。

function createPlaybackBridgeHost(deps) {
    const {
        ipcMain,
        isTrustedMainWindowContents,
        isFirstPartyWindowContents,
        obsBrowserSource,
        lyricApi,
        discordPresence,
        voiceInputPauseMonitor,
        stageApi,
        buildPlaybackSyncBridgeStatus,
    } = deps;

    // IPC 处理函数只给第一方窗口：别的来源直接拒（D605，登记在 dev/dedicatus/ipcChannels.mjs）。
    function firstParty(channel, handler) {
        return createSenderGuardedHandler({ channel, isTrusted: isFirstPartyWindowContents, handler });
    }

    function registerIpc() {
        ipcMain.handle('obs-browser-source-set-enabled', async (event, enabled) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to toggle OBS browser source.');
            }

            return obsBrowserSource.setEnabled(enabled);
        });

        ipcMain.handle('obs-browser-source-regenerate-token', (event) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to regenerate OBS browser source token.');
            }

            return obsBrowserSource.regenerateToken();
        });

        ipcMain.handle('obs-browser-source-publish-config', (event, config) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to publish OBS browser source config.');
            }

            return obsBrowserSource.publishConfig(config);
        });

        ipcMain.handle('obs-browser-source-publish-clock', (event, clock) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to publish OBS browser source clock.');
            }

            return obsBrowserSource.publishClock(clock);
        });

        ipcMain.handle('obs-browser-source-publish-audio', (event, audio) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to publish OBS browser source audio.');
            }

            return obsBrowserSource.publishAudio(audio);
        });

        ipcMain.handle('lyric-api-get-status', (event) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to read Lyrics API status.');
            }
            return lyricApi.buildStatus();
        });

        ipcMain.handle('lyric-api-set-enabled', (event, enabled) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to change Lyrics API state.');
            }
            return lyricApi.setEnabled(Boolean(enabled));
        });

        ipcMain.handle('lyric-api-publish', (event, lyrics, offset, clipStartMs) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                return false;
            }
            return lyricApi.publishLyricData(lyrics, offset, clipStartMs);
        });

        ipcMain.handle('discord-presence-get-status', (event) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to read Discord presence status.');
            }

            return discordPresence.getStatus();
        });

        ipcMain.handle('discord-presence-publish-snapshot', (event, snapshot) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to publish Discord presence state.');
            }

            return discordPresence.publishSnapshot(snapshot);
        });

        ipcMain.handle('playback-sync-bridge-get-status', (event) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to read playback sync bridge status.');
            }

            return buildPlaybackSyncBridgeStatus();
        });

        ipcMain.handle('voice-input-pause-get-status', (event) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to read voice input pause status.');
            }

            return voiceInputPauseMonitor.getStatus();
        });

        ipcMain.handle('stage-get-status', firstParty('stage-get-status', () => {
            return stageApi.buildStageStatus();
        }));

        ipcMain.handle('stage-set-enabled', firstParty('stage-set-enabled', async (_event, enabled) => {
            return stageApi.setStageEnabled(enabled);
        }));

        ipcMain.handle('stage-regenerate-token', firstParty('stage-regenerate-token', async () => {
            return stageApi.regenerateStageToken();
        }));

        ipcMain.handle('stage-clear-state', firstParty('stage-clear-state', async () => {
            return stageApi.clearStageState();
        }));

        ipcMain.handle('stage-complete-external-play', (event, result) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to complete a Stage external play request.');
            }

            return stageApi.completeStageExternalPlayRequest(result);
        });

        ipcMain.handle('stage-publish-player-snapshot', (event, snapshot, options) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to publish Stage player state.');
            }

            return stageApi.publishStagePlayerSnapshot(snapshot, options);
        });

        ipcMain.handle('stage-complete-player-control', (event, result) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to complete a Stage player control request.');
            }

            return stageApi.completeStagePlayerControlRequest(result);
        });

        ipcMain.handle('stage-complete-player-queue', (event, result) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to complete a Stage player queue request.');
            }

            return stageApi.completeStagePlayerQueueRequest(result);
        });

        ipcMain.handle('stage-complete-player-search', (event, result) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to complete a Stage player search request.');
            }

            return stageApi.completeStagePlayerSearchRequest(result);
        });
    }

    return { registerIpc };
}

module.exports = { createPlaybackBridgeHost };

