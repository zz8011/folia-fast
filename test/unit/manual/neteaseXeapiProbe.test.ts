import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';

// test/unit/manual/neteaseXeapiProbe.test.ts
// netease xeapi 探测脚本的一次请求：状态码一律交回、总时限、网络错误原样抛出，以及响应体解压和 JSON 解读的边界；
// 带 Cookie 的用例，Cookie 只从环境变量来。

type ProbeOptions = {
    transport?: typeof httpRequest;
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: string;
    agent?: unknown;
    timeoutMs: number;
};
type ProbeResponse = { status: number | undefined; data: unknown };
type Seen = { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string };
type Handler = (request: IncomingMessage, response: ServerResponse) => void;

const { cookieHeaders, headerLines, requestOnce } = createRequire(import.meta.url)('../../manual/netease_xeapi_probe.cjs') as {
    cookieHeaders: () => Record<string, string>;
    headerLines: (options: { host: string; timeoutMs: number; repeat: number; maxIps: number }, ips: string[], compareIps: string[]) => string[];
    requestOnce: (options: ProbeOptions) => Promise<ProbeResponse>;
};

const required = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('缺了应有的值');
    return value;
};

let server: Server;
let baseUrl: string;
let seen: Seen | undefined;

/** 本机的一个 HTTP 服务：探测脚本只认 https，所以单测把 transport 换成 http.request。 */
const listen = async (handler: Handler): Promise<void> => {
    server = createServer((request, response) => {
        const record: Seen = { method: request.method, url: request.url, headers: request.headers, body: '' };
        seen = record;
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => {
            record.body += chunk;
        });
        request.on('end', () => handler(request, response));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没有拿到监听端口');
    baseUrl = `http://127.0.0.1:${address.port}`;
};

const probe = (options: Omit<ProbeOptions, 'transport'>): Promise<ProbeResponse> => requestOnce({ ...options, transport: httpRequest });

afterEach(async () => {
    seen = undefined;
    if (!server?.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('netease xeapi 探测脚本的一次请求', () => {
    it('状态码一律交回：503 不抛错，JSON 体读成对象；请求头和请求体原样送到', async () => {
        await listen((_request, response) => {
            response.writeHead(503, { 'content-type': 'application/json' });
            response.end('{"code":503,"msg":"busy"}');
        });
        const form = 'appVersion=9.1.65&nonce=0123456789012345';

        await expect(probe({ method: 'POST', url: `${baseUrl}/api/key`, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: 'deviceId=abc' }, body: form, timeoutMs: 2000 }))
            .resolves.toEqual({ status: 503, data: { code: 503, msg: 'busy' } });
        const got = required(seen);
        expect(got.method).toBe('POST');
        expect(got.url).toBe('/api/key');
        expect(got.body).toBe(form);
        expect(got.headers['content-length']).toBe(String(form.length));
        expect(got.headers['content-type']).toBe('application/x-www-form-urlencoded');
        expect(got.headers.cookie).toBe('deviceId=abc');
        expect(got.headers.accept).toBe('application/json, text/plain, */*');
        expect(got.headers['accept-encoding']).toBe('gzip, compress, deflate, br');
    });

    it('总时限：上游不回话，到点以 AbortError 中止', async () => {
        await listen(() => undefined);
        let guard: NodeJS.Timeout | undefined;
        const expired = new Promise<never>((_resolve, reject) => {
            guard = setTimeout(() => reject(new Error('到点了还没有中止请求')), 3000);
        });
        try {
            await expect(Promise.race([probe({ method: 'HEAD', url: `${baseUrl}/`, timeoutMs: 60 }), expired]))
                .rejects.toMatchObject({ name: 'AbortError', code: 'ABORT_ERR' });
        } finally {
            clearTimeout(required(guard));
        }
    });

    it('连接被拒：错误原样抛出，带着 code', async () => {
        await listen(() => undefined);
        const url = `${baseUrl}/`;
        await new Promise<void>((resolve) => server.close(() => resolve()));

        await expect(probe({ method: 'HEAD', url, timeoutMs: 2000 })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    });

    it('响应体的解读：压缩体先解压，读不出 JSON 的原样当字符串，HEAD 的空体是空串', async () => {
        await listen((request, response) => {
            if (request.url === '/gzip') {
                response.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'application/json' });
                response.end(gzipSync('{"code":200}'));
            } else if (request.url === '/html') {
                response.writeHead(200, { 'content-type': 'text/html' });
                response.end('<html>busy</html>');
            } else {
                response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
                response.end();
            }
        });

        await expect(probe({ method: 'GET', url: `${baseUrl}/gzip`, timeoutMs: 2000 })).resolves.toEqual({ status: 200, data: { code: 200 } });
        await expect(probe({ method: 'GET', url: `${baseUrl}/html`, timeoutMs: 2000 })).resolves.toEqual({ status: 200, data: '<html>busy</html>' });
        await expect(probe({ method: 'HEAD', url: `${baseUrl}/head`, timeoutMs: 2000 })).resolves.toEqual({ status: 200, data: '' });
    });
});

describe('netease xeapi 探测脚本的 Cookie', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('只从环境变量 NETEASE_PROBE_COOKIE 来：给了就带上，没给就不带这个头', async () => {
        await listen((_request, response) => {
            response.end('{}');
        });
        const send = (): Promise<ProbeResponse> => probe({ method: 'POST', url: `${baseUrl}/api/key`, headers: cookieHeaders(), body: '', timeoutMs: 2000 });

        vi.stubEnv('NETEASE_PROBE_COOKIE', 'deviceId=abc');
        await send();
        expect(required(seen).headers.cookie).toBe('deviceId=abc');
        expect(required(seen).headers['content-type']).toBe('application/x-www-form-urlencoded');

        vi.stubEnv('NETEASE_PROBE_COOKIE', '');
        await send();
        expect(required(seen).headers.cookie).toBeUndefined();
        expect(required(seen).headers['user-agent']).toContain('NeteaseMusic/');
    });

    it('没设 NETEASE_PROBE_COOKIE 时开头多一行提示：with Cookie / pinned IP 两条不带 Cookie 头；设了就没有这一行', () => {
        const options = { host: 'interface.music.163.com', timeoutMs: 8000, repeat: 1, maxIps: 8 };

        vi.stubEnv('NETEASE_PROBE_COOKIE', '');
        const without = headerLines(options, ['203.0.113.1'], []);
        expect(without).toHaveLength(8);
        const notice = required(without.at(-1));
        expect(notice).toContain('NETEASE_PROBE_COOKIE');
        expect(notice).toContain('with Cookie');
        expect(notice).toContain('pinned IP');
        expect(notice).toContain("NETEASE_PROBE_COOKIE='...'");

        vi.stubEnv('NETEASE_PROBE_COOKIE', 'probe=1');
        const withCookie = headerLines(options, ['203.0.113.1'], []);
        expect(withCookie).toHaveLength(7);
        // time= 那一行两次调用差几毫秒，不比。
        const untimed = (lines: string[]) => lines.filter((line) => !line.startsWith('time='));
        expect(untimed(withCookie)).toEqual(untimed(without.slice(0, -1)));
    });

    it('探测脚本里没有写死的 Cookie', () => {
        const source = readFileSync(new URL('../../manual/netease_xeapi_probe.cjs', import.meta.url), 'utf8');
        // 发出去的 Cookie 头只能由 cookieHeaders() 从环境变量拼出来：源码里不许出现字面量形式的 Cookie 头，
        // 也不许出现写死的 deviceId=…——探测用的设备号每次运行随机生成，写死的只会是抄来的真设备号。
        expect(source).not.toMatch(/Cookie\s*[:=]\s*['"`]/);
        expect(source).not.toMatch(/deviceId=\S/);
    });
});
