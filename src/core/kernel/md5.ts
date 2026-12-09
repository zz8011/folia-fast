import { FoliaContractError } from './errors.ts';
// 纯标准库 RFC 1321 MD5：TextEncoder 出 UTF-8 字节，TypedArray 分块，浏览器与 Node 24 摘要一致；非字符串入参立即抛契约错误。

const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];
const rotateLeft = (value: number, amount: number): number => (value << amount) | (value >>> (32 - amount));

function md5Bytes(input: string): Uint8Array {
    const bytes = new TextEncoder().encode(input);
    const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
    const padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const lengthView = new DataView(padded.buffer);
    lengthView.setUint32(paddedLength - 8, (bytes.length * 8) >>> 0, true);
    lengthView.setUint32(paddedLength - 4, Math.floor((bytes.length * 8) / 0x100000000), true);
    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;
    const m = new Uint32Array(16);
    for (let offset = 0; offset < paddedLength; offset += 64) {
        for (let i = 0; i < 16; i += 1) {
            const base = offset + i * 4;
            m[i] = padded[base] | (padded[base + 1] << 8) | (padded[base + 2] << 16) | (padded[base + 3] << 24);
        }
        let a = a0;
        let b = b0;
        let c = c0;
        let d = d0;
        for (let i = 0; i < 64; i += 1) {
            let f: number;
            let g: number;
            if (i < 16) {
                f = (b & c) | (~b & d);
                g = i;
            } else if (i < 32) {
                f = (d & b) | (~d & c);
                g = (5 * i + 1) % 16;
            } else if (i < 48) {
                f = b ^ c ^ d;
                g = (3 * i + 5) % 16;
            } else {
                f = c ^ (b | ~d);
                g = (7 * i) % 16;
            }
            const sum = (f + a + K[i] + m[g]) | 0;
            a = d;
            d = c;
            c = b;
            b = (b + rotateLeft(sum, SHIFTS[(i >> 4) * 4 + (i & 3)])) | 0;
        }
        a0 = (a0 + a) | 0;
        b0 = (b0 + b) | 0;
        c0 = (c0 + c) | 0;
        d0 = (d0 + d) | 0;
    }
    const digest = new Uint8Array(16);
    const digestView = new DataView(digest.buffer);
    digestView.setUint32(0, a0 >>> 0, true);
    digestView.setUint32(4, b0 >>> 0, true);
    digestView.setUint32(8, c0 >>> 0, true);
    digestView.setUint32(12, d0 >>> 0, true);
    return digest;
}

// RFC 1321 MD5 的十六进制摘要：与 node:crypto createHash('md5') 对同一 UTF-8 字节流 100% 一致。
export function md5Hex(input: string): string {
    if (typeof input !== 'string') {
        throw new FoliaContractError({
            code: 'INVALID_ARGUMENT',
            field: 'input',
            message: `md5Hex expects a string; received ${typeof input}`,
            received: input,
            expected: 'string',
            fixExample: 'md5Hex(password + salt)',
            hint: 'Pass text only; numbers and objects have no canonical UTF-8 byte form.',
        });
    }
    return Array.from(md5Bytes(input), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
