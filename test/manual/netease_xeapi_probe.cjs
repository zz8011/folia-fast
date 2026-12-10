#!/usr/bin/env node
const dns = require('dns').promises;
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const zlib = require('zlib');
const encrypt = require('../../node_modules/@neteasecloudmusicapienhanced/api/util/crypto');

// 当前文件用于诊断网易云 xeapi key 接口在不同网络路径下的响应差异。

const DEFAULT_HOST = 'interface.music.163.com';
const COMPARE_HOST = 'interface3.music.163.com';
const XEAPI_KEY_PATH = '/api/gorilla/anti/crawler/security/key/get';
const NETEASE_USER_AGENT =
  'NeteaseMusic/9.1.65.240927161425(9001065);Dalvik/2.1.0 (Linux; U; Android 14; 23013RK75C Build/UKQ1.230804.001)';
// 探测比的是不同网络路径的响应，请求头变了就没有可比性：这两个头每条路径都固定成下面的值。
const DEFAULT_HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'Accept-Encoding': 'gzip, compress, deflate, br',
};

function parseArgs(argv) {
  const options = {
    host: DEFAULT_HOST,
    repeat: 1,
    timeoutMs: 8000,
    maxIps: 8,
  };

  for (const arg of argv) {
    const [key, value] = arg.split('=');
    if (key === '--host' && value) options.host = value.trim();
    if (key === '--repeat' && value) options.repeat = Math.max(1, Number(value) || 1);
    if (key === '--timeout' && value) options.timeoutMs = Math.max(1000, Number(value) || 8000);
    if (key === '--max-ips' && value) options.maxIps = Math.max(1, Number(value) || 8);
  }

  return options;
}

function createPinnedAgent(host, ip, timeoutMs) {
  const family = net.isIP(ip);
  return new https.Agent({
    keepAlive: false,
    servername: host,
    timeout: timeoutMs,
    lookup: (_hostname, lookupOptions, callback) => {
      const done = typeof lookupOptions === 'function' ? lookupOptions : callback;
      const options = typeof lookupOptions === 'function' ? {} : lookupOptions || {};
      if (options.all) {
        done(null, [{ address: ip, family }]);
        return;
      }
      done(null, ip, family);
    },
  });
}

function buildXeapiKeyForm(deviceId, currentKeyVersion = '') {
  const nonce = Array.from({ length: 16 }, () => crypto.randomInt(10)).join('');
  const timestamp = String(Date.now());
  return new URLSearchParams({
    appVersion: '9.1.65',
    currentKeyVersion,
    deviceId,
    nonce,
    os: 'android',
    requestType: 'active',
    signature: encrypt.xeapiSign(timestamp, nonce),
    t1: '',
    t2: '',
    timestamp,
    uid: '',
  }).toString();
}

function generateProbeDeviceId() {
  return Array.from({ length: 52 }, () => crypto.randomInt(16).toString(16).toUpperCase()).join('');
}

/** 表单请求都带的头。 */
function formHeaders() {
  return {
    'User-Agent': NETEASE_USER_AGENT,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
}

/** 带 Cookie 的用例的请求头：Cookie 只从环境变量 NETEASE_PROBE_COOKIE 读，不写死在仓库里；没给就不带这个头。 */
function cookieHeaders() {
  const cookie = process.env.NETEASE_PROBE_COOKIE || '';
  return { ...formHeaders(), ...(cookie ? { Cookie: cookie } : {}) };
}

function summarizeData(data) {
  if (!data || typeof data !== 'object') {
    return typeof data === 'string' ? data.slice(0, 240) : data;
  }

  return {
    code: data.code,
    message: data.message || data.msg,
    hasData: Boolean(data.data),
    hasEncryptedData: Boolean(data.data && data.data.encryptedData),
    hasSignature: Boolean(data.data && data.data.signature),
    keys: Object.keys(data).slice(0, 12),
  };
}

function summarizeError(error) {
  return {
    name: error.name,
    message: error.message,
    code: error.code,
    errno: error.errno,
    syscall: error.syscall,
    address: error.address,
    port: error.port,
    status: error.response && error.response.status,
    response: error.response && summarizeData(error.response.data),
    causeCode: error.cause && error.cause.code,
    causeMessage: error.cause && error.cause.message,
  };
}

function printResult(result) {
  const marker = result.ok ? 'OK  ' : 'FAIL';
  const duration = `${result.durationMs}ms`.padStart(7);
  const route = result.ip ? `${result.host} @ ${result.ip}` : result.host;
  console.log(`[${marker}] ${duration} ${result.label} ${route}`);

  if (result.ok) {
    console.log(`       status=${result.status} data=${JSON.stringify(result.data)}`);
    return;
  }

  console.log(`       error=${JSON.stringify(result.error)}`);
}

/** 先按 Content-Encoding 解压再读 JSON：读不出 JSON 的原样当字符串交回，空体就是空串。 */
function decodeBody(response, body) {
  const unzippers = {
    gzip: zlib.unzipSync,
    'x-gzip': zlib.unzipSync,
    compress: zlib.unzipSync,
    'x-compress': zlib.unzipSync,
    deflate: zlib.unzipSync,
    br: zlib.brotliDecompressSync,
  };
  const unzip = unzippers[String(response.headers['content-encoding'] || '').toLowerCase()];
  // HEAD、204 这些没有体，上游却可能还标着压缩：空体不解压，硬解会抛 Z_BUF_ERROR。
  const text = (unzip && body.length > 0 ? unzip(body) : body).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * 一次探测请求：状态码一律交回，不跟重定向、不走代理，从发出到收完受 timeoutMs 总时限约束。
 * transport 只给单测换成 http.request，默认走 https。
 */
function requestOnce({ transport = https.request, method, url, headers, body, agent, timeoutMs }) {
  const sent = { ...DEFAULT_HEADERS, ...headers };
  if (body !== undefined) sent['Content-Length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const request = transport(url, { method, headers: sent, agent, signal: AbortSignal.timeout(timeoutMs) }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        // 解压、解读在事件回调里抛错不会让 promise 落定：接住再 reject，不然这一次探测会一直挂着。
        try {
          resolve({ status: response.statusCode, data: decodeBody(response, Buffer.concat(chunks)) });
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function runCase({ label, host, method, path = '/', data, headers, ip, timeoutMs }) {
  const start = Date.now();
  const agent = ip ? createPinnedAgent(host, ip, timeoutMs) : undefined;

  try {
    const response = await requestOnce({
      method,
      url: `https://${host}${path}`,
      headers,
      body: data,
      agent,
      timeoutMs,
    });

    return {
      ok: response.status > 0 && response.status < 500,
      label,
      host,
      ip,
      durationMs: Date.now() - start,
      status: response.status,
      data: summarizeData(response.data),
    };
  } catch (error) {
    return {
      ok: false,
      label,
      host,
      ip,
      durationMs: Date.now() - start,
      error: summarizeError(error),
    };
  } finally {
    if (agent) {
      agent.destroy();
    }
  }
}

async function resolveHost(host) {
  try {
    const records = await dns.lookup(host, { all: true });
    return records.map((record) => record.address);
  } catch (error) {
    console.log(`[DNS ] ${host} ${JSON.stringify(summarizeError(error))}`);
    return [];
  }
}

/**
 * 开头的说明行。没设 NETEASE_PROBE_COOKIE 时多一行提示：带 Cookie 的两条用例照样跑，只是不带 Cookie 请求头。
 */
function headerLines(options, ips, compareIps) {
  const lines = [
    'Netease xeapi key probe',
    `time=${new Date().toISOString()}`,
    `host=${options.host}`,
    `compareHost=${COMPARE_HOST}`,
    `timeoutMs=${options.timeoutMs} repeat=${options.repeat} maxIps=${options.maxIps}`,
    `resolved=${ips.join(', ') || '(none)'}`,
    `compareResolved=${compareIps.join(', ') || '(none)'}`,
  ];
  if (!process.env.NETEASE_PROBE_COOKIE) {
    lines.push(
      "NETEASE_PROBE_COOKIE 没有设置：'POST xeapi key with Cookie'、'POST xeapi key pinned IP' 这两条不会附带 Cookie 请求头；"
      + "需要带 Cookie 时请传 NETEASE_PROBE_COOKIE='...'",
    );
  }
  return lines;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const deviceId = generateProbeDeviceId();
  const ips = (await resolveHost(options.host)).slice(0, options.maxIps);
  const compareIps = (await resolveHost(COMPARE_HOST)).slice(0, options.maxIps);

  headerLines(options, ips, compareIps).forEach((line) => console.log(line));
  console.log('');

  const baseHeaders = formHeaders();

  for (let round = 1; round <= options.repeat; round += 1) {
    if (options.repeat > 1) {
      console.log(`--- round ${round}/${options.repeat} ---`);
    }

    const hostForm = buildXeapiKeyForm(deviceId);
    const cases = [
      {
        label: 'HEAD root',
        host: options.host,
        method: 'HEAD',
        timeoutMs: options.timeoutMs,
      },
      {
        label: 'POST xeapi key with Cookie',
        host: options.host,
        method: 'POST',
        path: XEAPI_KEY_PATH,
        data: hostForm,
        headers: cookieHeaders(),
        timeoutMs: options.timeoutMs,
      },
      {
        label: 'POST xeapi key without Cookie',
        host: options.host,
        method: 'POST',
        path: XEAPI_KEY_PATH,
        data: buildXeapiKeyForm(''),
        headers: baseHeaders,
        timeoutMs: options.timeoutMs,
      },
      {
        label: 'HEAD compare root',
        host: COMPARE_HOST,
        method: 'HEAD',
        timeoutMs: options.timeoutMs,
      },
    ];

    for (const ip of ips) {
      cases.push({
        label: 'HEAD root pinned IP',
        host: options.host,
        ip,
        method: 'HEAD',
        timeoutMs: options.timeoutMs,
      });
      cases.push({
        label: 'POST xeapi key pinned IP',
        host: options.host,
        ip,
        method: 'POST',
        path: XEAPI_KEY_PATH,
        data: buildXeapiKeyForm(deviceId),
        headers: cookieHeaders(),
        timeoutMs: options.timeoutMs,
      });
    }

    for (const testCase of cases) {
      printResult(await runCase(testCase));
    }

    console.log('');
  }
}

module.exports = { cookieHeaders, headerLines, requestOnce };

if (require.main === module) {
  main()
    .then(() => {
      process.exit(0);
    })
    .catch((error) => {
      console.error('[fatal]', error);
      process.exit(1);
    });
}
