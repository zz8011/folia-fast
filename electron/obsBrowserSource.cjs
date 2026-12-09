'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// electron/obsBrowserSource.cjs：OBS 浏览器源的本地 HTTP 服务——127.0.0.1 上的事件流（SSE）、页面与静态文件、口令校验和状态广播；开关、口令、端口存在设置存储里。

const OBS_BROWSER_SOURCE_ENABLED_SETTING_KEY = 'OBS_BROWSER_SOURCE_ENABLED';
const OBS_BROWSER_SOURCE_TOKEN_SETTING_KEY = 'OBS_BROWSER_SOURCE_TOKEN';
const OBS_BROWSER_SOURCE_PORT_SETTING_KEY = 'OBS_BROWSER_SOURCE_PORT';
const DEFAULT_OBS_BROWSER_SOURCE_PORT = 32108;

function getStaticContentType(filePath) {
    const extension = path.extname(filePath).toLowerCase();
    if (extension === '.html') return 'text/html; charset=utf-8';
    if (extension === '.js' || extension === '.mjs') return 'text/javascript; charset=utf-8';
    if (extension === '.css') return 'text/css; charset=utf-8';
    if (extension === '.json') return 'application/json; charset=utf-8';
    if (extension === '.svg') return 'image/svg+xml';
    if (extension === '.png') return 'image/png';
    if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg';
    if (extension === '.webp') return 'image/webp';
    if (extension === '.woff2') return 'font/woff2';
    if (extension === '.woff') return 'font/woff';
    return 'application/octet-stream';
}

/**
 * OBS 浏览器源：只监听 127.0.0.1 的本地 HTTP 服务。门禁按路径分开：
 * - `GET /obs/health` 是本机探针：不看开关、不校验口令，回 200 和当前状态（服务器仅在启用监听时可达）。
 * - 开关关着时，健康检查以外一律 503。
 * - `GET /obs`（页面）和 `GET /obs/events`（事件流）要带对口令，否则 401。
 * - 其余请求（含 `GET /` 和静态资源）不校验口令，只限定在 distRoot 之内：先按词法边界挡穿越
 *   （path.resolve 之后必须带 distRoot 的路径分隔符前缀），再对 distRoot 和目标各取一次 realpath，
 *   解完符号链接还必须在界内。
 * @param {object} dependencies
 * @param {object} dependencies.store 主进程的设置存储：开关、口令、端口都在里面。
 * @param {() => (object | null)} dependencies.getMainWindow 每次调用时才取主窗口：它可能还没建好，也可能已被销毁。
 * @param {() => void} dependencies.refreshBackgroundThrottling 浏览器源连上或断开后，让后台节流重新判断要不要让路。
 * @param {() => boolean} dependencies.isDevRuntime 开发运行时：页面由 Vite 提供，请求转过去。
 * @param {() => string} dependencies.getDevServerOrigin 开发时 Vite 的地址。
 * @param {string} dependencies.distRoot 页面和静态文件的根目录；根目录之外的一律不读（符号链接指向的也不读）。
 */
function createObsBrowserSource({
    store,
    getMainWindow,
    refreshBackgroundThrottling,
    isDevRuntime,
    getDevServerOrigin,
    distRoot,
}) {
    const resolvedDistRoot = path.resolve(distRoot);
    const distPrefix = resolvedDistRoot.endsWith(path.sep) ? resolvedDistRoot : `${resolvedDistRoot}${path.sep}`;
    let server = null;
    let latestConfig = null;
    let latestClock = null;
    let latestAudio = null;
    const clients = new Set();

    function getConfiguredObsBrowserSourcePort() {
        const storedPort = Number(store.get(OBS_BROWSER_SOURCE_PORT_SETTING_KEY));
        if (Number.isInteger(storedPort) && storedPort > 0 && storedPort <= 65535) {
            return storedPort;
        }
        return DEFAULT_OBS_BROWSER_SOURCE_PORT;
    }

    function isObsBrowserSourceEnabled() {
        return Boolean(store.get(OBS_BROWSER_SOURCE_ENABLED_SETTING_KEY));
    }

    function getObsBrowserSourceToken({ generateIfMissing = false } = {}) {
        const existing = store.get(OBS_BROWSER_SOURCE_TOKEN_SETTING_KEY);
        if (typeof existing === 'string' && existing.trim()) {
            return existing;
        }

        if (!generateIfMissing) {
            return null;
        }

        const nextToken = crypto.randomBytes(32).toString('base64url');
        store.set(OBS_BROWSER_SOURCE_TOKEN_SETTING_KEY, nextToken);
        return nextToken;
    }

    function buildObsBrowserSourceUrl() {
        const token = getObsBrowserSourceToken({ generateIfMissing: isObsBrowserSourceEnabled() });
        if (!token) {
            return null;
        }

        return `http://127.0.0.1:${getConfiguredObsBrowserSourcePort()}/obs?obs=1&token=${encodeURIComponent(token)}`;
    }

    function buildObsBrowserSourceStatus() {
        const token = getObsBrowserSourceToken({ generateIfMissing: isObsBrowserSourceEnabled() });
        return {
            enabled: isObsBrowserSourceEnabled(),
            port: getConfiguredObsBrowserSourcePort(),
            token,
            url: token ? buildObsBrowserSourceUrl() : null,
            clientCount: clients.size,
        };
    }

    function broadcastObsBrowserSourceStatus() {
        refreshBackgroundThrottling();
        const mainWindow = getMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('obs-browser-source-status-changed', buildObsBrowserSourceStatus());
        }
    }

    function sendObsJson(res, statusCode, payload) {
        res.writeHead(statusCode, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify(payload));
    }

    function sendObsText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
        res.writeHead(statusCode, {
            'Content-Type': contentType,
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
        });
        res.end(text);
    }

    function matchesObsBrowserSourceToken(requestUrl) {
        const expectedToken = getObsBrowserSourceToken({ generateIfMissing: false });
        if (!expectedToken) {
            return false;
        }
        return requestUrl.searchParams.get('token') === expectedToken;
    }

    function sendObsEvent(res, eventName, payload) {
        res.write(`event: ${eventName}\n`);
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }

    function sendSerializedObsEvent(res, eventName, serializedPayload) {
        res.write(`event: ${eventName}\n`);
        res.write(`data: ${serializedPayload}\n\n`);
    }

    function broadcastObsBrowserSourceEvent(eventName, payload) {
        const serializedPayload = JSON.stringify(payload);
        for (const client of Array.from(clients)) {
            sendSerializedObsEvent(client, eventName, serializedPayload);
        }
    }

    function sendObsBrowserSourceBootstrapEvents(res) {
        if (latestConfig) {
            sendObsEvent(res, 'config', latestConfig);
        }
        if (latestClock) {
            sendObsEvent(res, 'clock', latestClock);
        }
        if (latestAudio) {
            sendObsEvent(res, 'audio', latestAudio);
        }
    }

    async function serveObsStaticFile(req, res, pathname) {
        let decodedPathname;
        if (pathname === '/' || pathname === '/obs') {
            decodedPathname = '/index.html';
        } else {
            try {
                decodedPathname = decodeURIComponent(pathname);
            } catch {
                sendObsText(res, 400, 'Bad Request');
                return;
            }
        }

        const requestedPath = path.resolve(resolvedDistRoot, `.${decodedPathname}`);

        // 第一道词法边界：真实路径解析前先按词法挡下穿越与同前缀兄弟目录（如 dist-evil）。
        if (requestedPath !== resolvedDistRoot && !requestedPath.startsWith(distPrefix)) {
            sendObsText(res, 403, 'Forbidden');
            return;
        }

        // 第二道真实路径边界：解析符号链接，杜绝站内链接指向站外文件的逃逸。
        let realDistRoot;
        let realRequestedPath;
        try {
            realDistRoot = await fs.promises.realpath(resolvedDistRoot);
        } catch {
            sendObsText(res, 403, 'Forbidden');
            return;
        }
        try {
            realRequestedPath = await fs.promises.realpath(requestedPath);
        } catch (error) {
            if (error && error.code === 'ENOENT') {
                sendObsText(res, 404, 'Not found');
            } else {
                sendObsText(res, 403, 'Forbidden');
            }
            return;
        }
        const realDistPrefix = realDistRoot.endsWith(path.sep) ? realDistRoot : `${realDistRoot}${path.sep}`;
        if (realRequestedPath !== realDistRoot && !realRequestedPath.startsWith(realDistPrefix)) {
            sendObsText(res, 403, 'Forbidden');
            return;
        }

        try {
            const stat = await fs.promises.stat(realRequestedPath);
            if (!stat.isFile()) {
                sendObsText(res, 404, 'Not found');
                return;
            }

            res.writeHead(200, {
                'Content-Type': getStaticContentType(realRequestedPath),
                'Cache-Control': realRequestedPath.endsWith('index.html') ? 'no-store' : 'public, max-age=31536000, immutable',
            });
            fs.createReadStream(realRequestedPath).pipe(res);
        } catch {
            sendObsText(res, 404, 'Not found');
        }
    }

    async function handleObsBrowserSourceHttpRequest(req, res) {
        const requestUrl = new URL(req.url || '/', `http://127.0.0.1:${getConfiguredObsBrowserSourcePort()}`);
        const pathname = requestUrl.pathname;

        if (pathname === '/obs/health' && req.method === 'GET') {
            sendObsJson(res, 200, buildObsBrowserSourceStatus());
            return;
        }

        if (!isObsBrowserSourceEnabled()) {
            sendObsJson(res, 503, { error: 'OBS browser source is disabled.' });
            return;
        }

        if (pathname === '/obs/events' && req.method === 'GET') {
            if (!matchesObsBrowserSourceToken(requestUrl)) {
                sendObsJson(res, 401, { error: 'Unauthorized.' });
                return;
            }

            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-store',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
                'Access-Control-Allow-Origin': '*',
            });
            res.write(': connected\n\n');
            clients.add(res);
            sendObsBrowserSourceBootstrapEvents(res);
            broadcastObsBrowserSourceStatus();

            req.on('close', () => {
                clients.delete(res);
                broadcastObsBrowserSourceStatus();
            });
            return;
        }

        if (pathname === '/obs' && req.method === 'GET') {
            if (!matchesObsBrowserSourceToken(requestUrl)) {
                sendObsJson(res, 401, { error: 'Unauthorized.' });
                return;
            }

            if (isDevRuntime()) {
                const devUrl = new URL(getDevServerOrigin());
                devUrl.searchParams.set('obs', '1');
                devUrl.searchParams.set('token', requestUrl.searchParams.get('token') || '');
                devUrl.searchParams.set('obsPort', String(getConfiguredObsBrowserSourcePort()));
                res.writeHead(302, { Location: devUrl.toString() });
                res.end();
                return;
            }
        }

        await serveObsStaticFile(req, res, pathname);
    }

    async function startObsBrowserSourceServerIfNeeded() {
        if (!isObsBrowserSourceEnabled()) {
            return;
        }

        getObsBrowserSourceToken({ generateIfMissing: true });
        if (server) {
            return;
        }

        server = http.createServer((req, res) => {
            Promise.resolve(handleObsBrowserSourceHttpRequest(req, res)).catch((error) => {
                console.error('[OBS] Unhandled browser source request failure.', error);
                sendObsJson(res, 500, { error: 'Internal OBS browser source error.' });
            });
        });

        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(getConfiguredObsBrowserSourcePort(), '127.0.0.1', () => {
                server.off('error', reject);
                resolve();
            });
        });

        console.log(`[OBS] Browser source listening on ${buildObsBrowserSourceUrl()}.`);
        broadcastObsBrowserSourceStatus();
    }

    async function stopObsBrowserSourceServer() {
        for (const client of Array.from(clients)) {
            client.end();
        }
        clients.clear();

        if (!server) {
            broadcastObsBrowserSourceStatus();
            return;
        }

        const closing = server;
        server = null;
        await new Promise((resolve) => {
            closing.close(() => resolve());
        });
        broadcastObsBrowserSourceStatus();
    }

    async function syncObsBrowserSourceServerState() {
        if (isObsBrowserSourceEnabled()) {
            await startObsBrowserSourceServerIfNeeded();
        } else {
            await stopObsBrowserSourceServer();
        }
        return buildObsBrowserSourceStatus();
    }

    return {
        isEnabled: isObsBrowserSourceEnabled,
        hasClients: () => clients.size > 0,
        buildStatus: buildObsBrowserSourceStatus,
        broadcastStatus: broadcastObsBrowserSourceStatus,
        startIfNeeded: startObsBrowserSourceServerIfNeeded,
        stop: stopObsBrowserSourceServer,
        syncServerState: syncObsBrowserSourceServerState,

        // 先落盘再按需起停监听。
        async setEnabled(enabled) {
            store.set(OBS_BROWSER_SOURCE_ENABLED_SETTING_KEY, Boolean(enabled));
            return syncObsBrowserSourceServerState();
        },

        // 换一个新口令并落盘；连着的浏览器源带着旧口令，状态随之广播。
        regenerateToken() {
            const nextToken = crypto.randomBytes(32).toString('base64url');
            store.set(OBS_BROWSER_SOURCE_TOKEN_SETTING_KEY, nextToken);
            broadcastObsBrowserSourceStatus();
            return buildObsBrowserSourceStatus();
        },

        // null 配置只记住但不广播。
        publishConfig(config) {
            latestConfig = config || null;
            if (latestConfig) {
                broadcastObsBrowserSourceEvent('config', latestConfig);
            }
            return true;
        },

        publishClock(clock) {
            latestClock = clock || null;
            if (latestClock) {
                broadcastObsBrowserSourceEvent('clock', latestClock);
            }
            return true;
        },

        publishAudio(audio) {
            latestAudio = audio || null;
            if (latestAudio) {
                broadcastObsBrowserSourceEvent('audio', latestAudio);
            }
            return true;
        },
    };
}

module.exports = {
    createObsBrowserSource,
};
