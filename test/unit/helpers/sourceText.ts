// test/unit/helpers/sourceText.ts
// 源码契约测试用的小工具：剥掉注释后的源码。App 挂不进单测，按仓内惯例读源码核对它交出去的接线。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * 剥掉 `//` 行注释与块注释，字符串字面量里的注释符原样保留。
 * 源码契约测试在匹配前用它，确保把接线行整行注释掉时测试必红（注释化的逃逸变异）。
 */
export const stripComments = (source: string): string => {
    let out = '';
    let index = 0;
    while (index < source.length) {
        const ch = source[index];
        if (ch === '"' || ch === "'" || ch === '`') {
            const quote = ch;
            out += ch;
            index += 1;
            while (index < source.length) {
                const c = source[index];
                out += c;
                index += 1;
                if (c === '\\') {
                    if (index < source.length) {
                        out += source[index];
                        index += 1;
                    }
                    continue;
                }
                if (c === quote) break;
            }
            continue;
        }
        if (ch === '/' && source[index + 1] === '/') {
            index += 2;
            while (index < source.length && source[index] !== '\n') index += 1;
            continue;
        }
        if (ch === '/' && source[index + 1] === '*') {
            index += 2;
            while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
            index = Math.min(source.length, index + 2);
            continue;
        }
        out += ch;
        index += 1;
    }
    return out;
};

/** 仓库根目录下某个文件的源码，已剥注释：接线的断言都对着它做。 */
export const readSource = (relativePath: string): string => (
    stripComments(fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'))
);
