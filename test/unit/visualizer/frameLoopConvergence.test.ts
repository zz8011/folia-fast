import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// test/unit/visualizer/frameLoopConvergence.test.ts
// 已经收敛到 render-host createFrameLoop 的可视化器不再自己碰 requestAnimationFrame；
// visualizer 里剩下的原生 rAF 只能往下减：自己要排帧，先想能不能用 createFrameLoop。

const CONVERGED = [
    'backgrounds/sora/SoraBackground.tsx',
    'cadenza/VisualizerCadenza.tsx',
    'claddagh/VisualizerCladdagh.tsx',
    'fume/useFumeCanvasStage.ts',
    'monet/AudioOverlay.tsx',
    'nebbia/createNebbiaRuntime.ts',
    'pixi/pixiRuntimeHost.ts',
    'songHandover.ts',
];
/** 原生 rAF 行数的上限：只能跟着迁移往下改。 */
const MAX_NATIVE_FRAME_REQUESTS = 29;
/** 还在自己排帧的文件数的上限：同上。 */
const MAX_FILES_WITH_NATIVE_FRAME_REQUESTS = 14;

const collectTs = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectTs(full));
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
    }
    return out;
};

const visualizerDir = path.resolve(process.cwd(), 'src/components/visualizer');
const sources = collectTs(visualizerDir).map((file) => ({ file, text: readFileSync(file, 'utf8') }));
const requestsFrame = /requestAnimationFrame\s*\(/;
const cancelsFrame = /cancelAnimationFrame\s*\(/;

describe('visualizer 的帧循环收敛', () => {
    it('已收敛的文件从 render-host 取 createFrameLoop，不再自己排帧、取消帧', () => {
        for (const relative of CONVERGED) {
            const text = readFileSync(path.join(visualizerDir, relative), 'utf8');
            expect(text, relative).toMatch(/createFrameLoop\(/);
            expect(text, relative).not.toMatch(requestsFrame);
            expect(text, relative).not.toMatch(cancelsFrame);
        }
    });

    it('剩下的原生 requestAnimationFrame 只能往下减', () => {
        const lines = sources.flatMap(({ file, text }) => {
            const hits = text.split('\n').filter((line) => requestsFrame.test(line));
            return hits.map(() => path.relative(visualizerDir, file));
        });
        expect(lines.length).toBeLessThanOrEqual(MAX_NATIVE_FRAME_REQUESTS);
        expect(new Set(lines).size).toBeLessThanOrEqual(MAX_FILES_WITH_NATIVE_FRAME_REQUESTS);
    });
});
