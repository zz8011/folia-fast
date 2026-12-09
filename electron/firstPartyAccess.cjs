'use strict';

// electron/firstPartyAccess.cjs：第一方访问策略——认主窗口和遥控窗口的 webContents、放行它们的权限请求、给模组登记的媒体域名绕过 CORS、按白名单代理歌词请求。

// AMLL TTML DB 官方 API（#515）。UA 由渲染进程按构建信息拼好放在请求头里，这里原样转发。
const AMLL_API_TIMEOUT_MS = 5000;

function isFileSystemPermission(permission) {
    return permission === 'fileSystem' || permission === 'filesystem';
}

function isFontAccessPermission(permission) {
    return permission === 'local-fonts';
}

function isClipboardWritePermission(permission) {
    return permission === 'clipboard-sanitized-write';
}

function isSpeakerSelectionPermission(permission) {
    return permission === 'speaker-selection';
}

function isAudioMediaPermission(permission, details) {
    if (permission !== 'media') {
        return false;
    }

    const mediaType = details?.mediaType;
    return mediaType === 'audio' || mediaType === 'unknown' || typeof mediaType === 'undefined';
}

function isAllowedMainWindowPermission(permission, details) {
    return (
        isFileSystemPermission(permission) ||
        isFontAccessPermission(permission) ||
        isClipboardWritePermission(permission) ||
        isSpeakerSelectionPermission(permission) ||
        isAudioMediaPermission(permission, details) ||
        permission === 'unknown'
    );
}

function isAmllDbHost(hostname) {
    return hostname === 'api.amll.dev';
}

function normalizeOrigin(value) {
    if (!value) {
        return '';
    }

    try {
        return new URL(value).origin;
    } catch {
        return '';
    }
}

function removeCorsResponseHeaders(responseHeaders) {
    for (const headerName of Object.keys(responseHeaders)) {
        const normalizedHeaderName = headerName.toLowerCase();
        if (
            normalizedHeaderName === 'access-control-allow-origin' ||
            normalizedHeaderName === 'access-control-allow-headers' ||
            normalizedHeaderName === 'access-control-allow-methods'
        ) {
            delete responseHeaders[headerName];
        }
    }
}

function getMainWindowUrl(mainWindow) {
    if (!mainWindow || mainWindow.isDestroyed()) {
        return '';
    }

    return mainWindow.webContents.getURL() || '';
}

/**
 * 第一方访问策略。
 * @param {object} dependencies
 * @param {object} dependencies.session Electron 的 session：权限和 CORS 处理器挂在它的默认会话上。
 * @param {() => (object | null)} dependencies.getMainWindow 每次调用时才取主窗口：它可能还没建好，也可能已被销毁。
 * @param {() => (object | null)} dependencies.getRemoteControlWindow 每次调用时才取遥控窗口，同上。
 * @param {() => object} dependencies.getModSystem 每次调用时才取模组系统：它在启动后期才建好。
 * @param {typeof fetch} [dependencies.fetch] 歌词代理发请求用的 fetch，默认取全局的。
 */
function createFirstPartyAccess({
    session,
    getMainWindow,
    getRemoteControlWindow,
    getModSystem,
    fetch: fetchImpl = (...args) => fetch(...args),
}) {
    function isTrustedMainWindowContents(webContents) {
        const mainWindow = getMainWindow();
        return Boolean(
            mainWindow &&
            !mainWindow.isDestroyed() &&
            webContents &&
            webContents.id === mainWindow.webContents.id
        );
    }

    function isTrustedRemoteControlContents(webContents) {
        const remoteControlWindow = getRemoteControlWindow();
        return Boolean(
            remoteControlWindow &&
            !remoteControlWindow.isDestroyed() &&
            webContents &&
            webContents.id === remoteControlWindow.webContents.id
        );
    }

    // The first-party predicate: the two windows that run the app with the preload - the main window and
    // the remote-control window, which runs the same app and therefore the same online providers.
    // Comparing webContents identity rejects every other window; it cannot stop script already running
    // inside a trusted window - that is the CSP and preload layer's job, not this check's. A function
    // declaration so that handlers registered anywhere in the main process can name it.
    function isFirstPartyWindowContents(event) {
        return isTrustedMainWindowContents(event.sender) || isTrustedRemoteControlContents(event.sender);
    }

    function isTrustedMainWindowRequest(webContents, requestingOrigin, details) {
        if (isTrustedMainWindowContents(webContents)) {
            return true;
        }

        const mainWindowUrl = getMainWindowUrl(getMainWindow());
        const mainWindowOrigin = normalizeOrigin(mainWindowUrl);
        const requestOrigin = normalizeOrigin(requestingOrigin);
        const requestUrlOrigin = normalizeOrigin(details?.requestingUrl);

        if (!mainWindowOrigin) {
            return false;
        }

        return requestOrigin === mainWindowOrigin || requestUrlOrigin === mainWindowOrigin;
    }

    function setupFileSystemAccessPermissionHandlers() {
        const ses = session.defaultSession;

        ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
            const trustedMainWindow = isTrustedMainWindowRequest(webContents, requestingOrigin, details);
            const allowedPermission = isAllowedMainWindowPermission(permission, details);

            if (!trustedMainWindow || !allowedPermission) {
                return false;
            }

            return true;
        });

        ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
            const trustedMainWindow = isTrustedMainWindowRequest(webContents, details?.requestingUrl, details);
            const allowedPermission = isAllowedMainWindowPermission(permission, details);

            if (!trustedMainWindow || !allowedPermission) {
                return callback(false);
            }

            callback(true);
        });
    }

    function setupCorsBypassHandlers() {
        const ses = session.defaultSession;

        ses.webRequest.onHeadersReceived((details, callback) => {
            const responseHeaders = { ...details.responseHeaders };
            const originUrl = details.url;

            let isTargetDomain;
            try {
                // 解析不了的地址不问规则，一律不算目标域名。
                new URL(originUrl);
                isTargetDomain =
                    // Folium 2.0: the rules source mods register with api.media.allow (electron/modSystem/mediaRules.cjs).
                    Boolean(getModSystem()?.mediaRules.allows(details));
            } catch {
                isTargetDomain = false;
            }

            if (isTargetDomain) {
                removeCorsResponseHeaders(responseHeaders);
                responseHeaders['Access-Control-Allow-Origin'] = ['*'];
                responseHeaders['Access-Control-Allow-Headers'] = ['*'];
                responseHeaders['Access-Control-Allow-Methods'] = ['GET, POST, OPTIONS, PUT, DELETE'];
            }

            callback({ cancel: false, responseHeaders });
        });

        ses.webRequest.onBeforeRedirect((details) => {
            getModSystem()?.mediaRules.followRedirect(details);
        });
    }

    function isAllowedLyricProxyHost(hostname) {
        return (
            isAmllDbHost(hostname) ||
            // Folium 2.0: `sources[].lyricRelayHosts` of a running source mod (listed in its enable confirmation).
            Boolean(getModSystem()?.isLyricRelayHost(hostname))
        );
    }

    async function proxyLyricRequest(targetUrlStr, init = {}) {
        const targetUrl = new URL(targetUrlStr);
        const hostname = targetUrl.hostname;
        const isAmllDbRequest = isAmllDbHost(hostname);

        if (!isAllowedLyricProxyHost(hostname)) {
            throw new Error(`Forbidden lyric proxy host: ${hostname}`);
        }

        if (isAmllDbRequest) {
            console.log(`[AMLL Proxy] ${typeof init?.method === 'string' ? init.method : 'GET'} ${targetUrl.toString()}`);
        }

        const headers = new Headers(init?.headers || {});
        headers.delete('host');
        headers.delete('connection');
        headers.delete('content-length');
        headers.delete('origin');
        headers.delete('referer');

        const response = await fetchImpl(targetUrl.toString(), {
            method: typeof init?.method === 'string' ? init.method : 'GET',
            headers,
            body: init?.body,
            ...(isAmllDbRequest ? { signal: AbortSignal.timeout(AMLL_API_TIMEOUT_MS) } : {}),
        });

        if (isAmllDbRequest) {
            console.log(`[AMLL Proxy] Response ${response.status} ${targetUrl.toString()}`);
        }

        const normalizedHeaders = {};
        for (const [key, value] of response.headers.entries()) {
            normalizedHeaders[key] = value;
        }

        return {
            ok: response.ok,
            status: response.status,
            statusText: response.statusText,
            headers: normalizedHeaders,
            bodyText: await response.text(),
        };
    }

    return {
        isTrustedMainWindowContents,
        isTrustedRemoteControlContents,
        isFirstPartyWindowContents,
        isTrustedMainWindowRequest,
        setupFileSystemAccessPermissionHandlers,
        setupCorsBypassHandlers,
        proxyLyricRequest,
    };
}

module.exports = {
    createFirstPartyAccess,
};
