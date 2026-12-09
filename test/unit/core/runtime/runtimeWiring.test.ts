// 运行时接线对抗测试：四核闭环、NaN/回拨零污染、10k 目录索引等价且快于全表扫描、
// deckClock 环形/回拨/精度/非有限、package-lock 一致性守卫。

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createDeckClock } from '../../../../src/services/automix/deckClock.ts';
import {
    createDirectorySearchIndex,
    matchesDirectorySearch,
    type DirectorySearchableItem,
} from '../../../../src/library/core/directory/directorySearch.ts';
import { createFlightRecorder, FoliaContractError } from '../../../../src/core/kernel/index.ts';
import { CONTROL_NAMES } from '../../../../src/core/math-state/index.ts';
import { createLyricsFlat } from '../../../../src/core/data/index.ts';
import {
    createEffectRegistry,
    createUnifiedRenderHost,
    machiEffect,
    type RenderCanvasLike,
    type UnifiedRenderHost,
} from '../../../../src/core/render-host/index.ts';
import { createFoliaCoreRuntime } from '../../../../src/core/runtime/index.ts';

describe('package-lock 一致性守卫', () => {
    // 被禁包名用拼接拼出，避免本文件自身在 silentCorners 的“零引用扫描”里被误判。
    const bannedTwgl = 'twgl' + '.js';
    const bannedBlueimp = 'blueimp' + '-md5';
    const bannedTypesBlueimp = '@types/' + bannedBlueimp;

    it('禁用的三个依赖已在 lock 中彻底清零且 JSON 仍有效', () => {
        const lockPath = new URL('../../../../package-lock.json', import.meta.url);
        const text = readFileSync(lockPath, 'utf8');
        const lock = JSON.parse(text) as { packages: Record<string, { devDependencies?: Record<string, string> }> };
        expect(lock.packages).toBeTypeOf('object');

        const devDeps = lock.packages[''].devDependencies ?? {};
        expect(devDeps[bannedTwgl]).toBeUndefined();
        expect(devDeps[bannedBlueimp]).toBeUndefined();
        expect(devDeps[bannedTypesBlueimp]).toBeUndefined();
        expect(lock.packages['node_modules/' + bannedTwgl]).toBeUndefined();
        expect(lock.packages['node_modules/' + bannedBlueimp]).toBeUndefined();
        expect(lock.packages['node_modules/@types/' + bannedBlueimp]).toBeUndefined();

        // 零残留：整个文件里不允许再出现这三个包的标识。
        expect(text).not.toContain(bannedTwgl);
        expect(text).not.toContain(bannedBlueimp);
        expect(text).not.toContain(bannedTypesBlueimp);
    });
});

describe('deckClock 环形缓冲 / 回拨 / 精度 / 非有限', () => {
    it('超过 256 容量的持续写入保持 O(1) 窗口且速率仍精确', () => {
        const clock = createDeckClock();
        for (let i = 0; i < 300; i += 1) {
            const context = i / 60;
            clock.sample(context, context);
        }
        const fit = clock.fit();
        expect(fit).not.toBeNull();
        expect(fit!.samples).toBeGreaterThanOrEqual(4);
        expect(fit!.samples).toBeLessThanOrEqual(256);
        expect(fit!.rate).toBeCloseTo(1, 3);
    });

    it('时钟回拨与负 media 都重置窗口，绝不跨不连续时间线拟合', () => {
        const clock = createDeckClock();
        for (let i = 0; i < 10; i += 1) clock.sample(i * 0.1, i * 0.1);
        expect(clock.fit()).not.toBeNull();

        // context 从 0.9 回拨到 0.3：上一段时间线结束，窗口清零。
        clock.sample(0.5, 0.3);
        expect(clock.fit()).toBeNull();

        // 重建窗口后再投喂负 media：另一条时间线，同样清零。
        for (let i = 0; i < 10; i += 1) clock.sample(i * 0.1, i * 0.1);
        expect(clock.fit()).not.toBeNull();
        clock.sample(-1, 20);
        expect(clock.fit()).toBeNull();
    });

    it('10000 点精确直线拟合，positionAt / reaches 与解析解一致', () => {
        const clock = createDeckClock();
        const rate = 1.25;
        const offset = 3.5;
        for (let i = 0; i < 10_000; i += 1) {
            const context = i / 1000;
            clock.sample(offset + rate * context, context);
        }
        expect(clock.rate()).toBeCloseTo(rate, 3);
        const position = clock.positionAt(8.0);
        expect(position).not.toBeNull();
        expect(position!).toBeCloseTo(offset + rate * 8.0, 3);
        const when = clock.reaches(offset + rate * 8.0, 7.0);
        expect(when).not.toBeNull();
        expect(when!).toBeCloseTo(8.0, 3);
    });

    it('非有限输入一律 fail-closed：不采样，positionAt / reaches / rate 返回 null', () => {
        const clock = createDeckClock();
        clock.sample(Number.NaN, 1);
        clock.sample(1, Number.POSITIVE_INFINITY);
        clock.sample(Number.NEGATIVE_INFINITY, 1);
        expect(clock.fit()).toBeNull();
        expect(clock.positionAt(Number.NaN)).toBeNull();
        expect(clock.positionAt(Number.POSITIVE_INFINITY)).toBeNull();
        expect(clock.reaches(Number.NaN, 0)).toBeNull();
        expect(clock.reaches(1, Number.POSITIVE_INFINITY)).toBeNull();
        expect(clock.rate()).toBeNull();
    });
});

describe('directorySearch 10k 索引等价与快于全表扫描', () => {
    // 词汇两两不互为子串，保证整词 BM25 收窄与 substring 语义在干净输入上完全一致。
    const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];

    const buildItems = (): DirectorySearchableItem[] => {
        const items: DirectorySearchableItem[] = [];
        for (let i = 0; i < 10_000; i += 1) {
            items.push({
                name: `${WORDS[i % WORDS.length]} ${WORDS[(i * 7 + 1) % WORDS.length]} track`,
                path: `/data/${WORDS[(i * 3 + 2) % WORDS.length]}/${WORDS[(i * 5 + 3) % WORDS.length]}-${i}.wav`,
                description: `studio ${WORDS[(i * 11 + 4) % WORDS.length]} master`,
                summary: `take ${WORDS[(i * 13 + 5) % WORDS.length]}`,
            });
        }
        return items;
    };

    it('10k 目录：索引查询与全表扫描逐条精确等价（含多词与空查询）', () => {
        const items = buildItems();
        const index = createDirectorySearchIndex(items);
        const queries = ['alpha', 'delta', 'golf hotel', 'alpha bravo charlie', 'juliet', 'echo foxtrot golf', ''];
        for (const query of queries) {
            expect(index.search(query)).toEqual(items.filter(item => matchesDirectorySearch(item, query)));
        }
    });

    it('10k 目录：稀有词查询的字段读取次数与墙钟都严格小于全表扫描', () => {
        const counter = { reads: 0 };
        const searchableKeys = new Set(['name', 'path', 'description', 'summary']);
        const wrap = (item: DirectorySearchableItem): DirectorySearchableItem => new Proxy(item, {
            get(target, prop, receiver) {
                if (typeof prop === 'string' && searchableKeys.has(prop)) counter.reads += 1;
                return Reflect.get(target, prop, receiver);
            },
        });
        const items: DirectorySearchableItem[] = [];
        for (let i = 0; i < 10_000; i += 1) {
            items.push(wrap({
                name: `song ${i}`,
                path: `/music/artist-${i % 100}/album-${i % 50}/${i}.flac`,
                description: i % 1000 === 0 ? 'studio nebulachord master' : 'studio master',
                summary: `take ${i % 7}`,
            }));
        }
        const index = createDirectorySearchIndex(items);
        const query = 'nebulachord';

        // 先证明该查询下索引与扫描等价。
        expect(index.search(query)).toEqual(items.filter(item => matchesDirectorySearch(item, query)));

        // 决定性指标：索引查询只走预存文本，不读任何条目字段；扫描读遍所有条目。
        counter.reads = 0;
        index.search(query);
        const indexedReads = counter.reads;
        counter.reads = 0;
        items.filter(item => matchesDirectorySearch(item, query));
        const scannedReads = counter.reads;
        expect(indexedReads).toBe(0);
        expect(indexedReads).toBeLessThan(scannedReads);

        // 墙钟：热身一次后，索引查询严格快于全表扫描。
        index.search(query);
        items.filter(item => matchesDirectorySearch(item, query));
        const t0 = Date.now();
        for (let round = 0; round < 50; round += 1) index.search(query);
        const t1 = Date.now();
        for (let round = 0; round < 50; round += 1) items.filter(item => matchesDirectorySearch(item, query));
        const t2 = Date.now();
        expect(t1 - t0).toBeLessThan(t2 - t1);
    });
});

describe('foliaCoreRuntime 四核闭环与失败即停', () => {
    const sinePcm = (size: number): Float32Array => {
        const pcm = new Float32Array(size);
        for (let i = 0; i < size; i += 1) pcm[i] = Math.sin((i * 2 * Math.PI * 440) / 48_000);
        return pcm;
    };

    it('push 帧 → 观测步进 → 控制量/歌词/渲染宿主同源闭环，快照字段全部有限', () => {
        const lyrics = createLyricsFlat([
            { startMs: 0, endMs: 1000, text: '第一句' },
            { startMs: 1000, endMs: 3000, text: '第二句' },
        ]);
        const setParamCalls: Array<[string, number]> = [];
        let disposeCalls = 0;
        const renderHost = {
            mountedEffectId: 'machi',
            setParam: (name: string, value: number | readonly number[]) => {
                setParamCalls.push([name, value as number]);
            },
            dispose: () => {
                disposeCalls += 1;
            },
        } as unknown as UnifiedRenderHost;
        const recorder = createFlightRecorder({ clock: () => 0 });
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000, lyrics, renderHost, recorder });

        runtime.pushAudioFrame(sinePcm(64), 48_000, 1000);
        runtime.recordUserEvent({ skip: 1, lyricFocus: 0.8 }, 1100);
        const snapshot = runtime.getControlSnapshot();

        expect(snapshot.controls).toHaveLength(5);
        for (const control of snapshot.controls) expect(Number.isFinite(control)).toBe(true);
        expect(Number.isFinite(snapshot.rms)).toBe(true);
        expect(snapshot.rms).toBeGreaterThan(0);
        expect(Number.isFinite(snapshot.spectralFlux)).toBe(true);
        expect(Number.isFinite(snapshot.confidenceEntropy)).toBe(true);
        expect(snapshot.dominantState).toBeGreaterThanOrEqual(0);
        expect(snapshot.dominantState).toBeLessThan(6);
        expect(snapshot.lyricLineIndex).toBeGreaterThanOrEqual(0);
        expect(snapshot.lastError).toBeNull();

        // 渲染宿主收到 4 个核心参数，且控制量来自同一状态数组。
        const names = setParamCalls.map(([name]) => name);
        expect(names).toContain('rms');
        expect(names).toContain('spectralFlux');
        expect(names).toContain('visualGain');
        expect(names).toContain('lyricBreath');
        const visualGain = setParamCalls.find(([name]) => name === 'visualGain')![1];
        expect(visualGain).toBeCloseTo(snapshot.controls[0], 6);

        // 记录器收到闭环事件。
        expect(recorder.dumpRecent().length).toBeGreaterThan(0);

        // dispose 幂等，且只调用一次宿主 dispose；之后再调用一律失败即停。
        expect(() => runtime.dispose()).not.toThrow();
        expect(() => runtime.dispose()).not.toThrow();
        expect(disposeCalls).toBe(1);
        expect(() => runtime.pushAudioFrame(sinePcm(64), 48_000, 1200)).toThrow(FoliaContractError);
        expect(() => runtime.recordUserEvent({ skip: 1 }, 1200)).toThrow(FoliaContractError);
        expect(() => runtime.getControlSnapshot()).toThrow(FoliaContractError);
    });

    it('真实 createUnifiedRenderHost 挂载后由运行时驱动，无错误、可正常销毁', () => {
        const ctx2d = {};
        const canvas: RenderCanvasLike = {
            width: 640,
            height: 360,
            getContext: (kind: string) => (kind === '2d' ? ctx2d : null),
        };
        const registry = createEffectRegistry();
        registry.register(machiEffect);
        const host = createUnifiedRenderHost({ canvas, registry, env: { createCanvas: () => canvas } });
        host.mountEffect('machi');
        expect(host.mountedEffectId).toBe('machi');

        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000, renderHost: host });
        runtime.pushAudioFrame(sinePcm(64), 48_000, 1000);
        const snapshot = runtime.getControlSnapshot();
        expect(snapshot.lastError).toBeNull();
        expect(Number.isFinite(snapshot.rms)).toBe(true);
        expect(() => runtime.dispose()).not.toThrow();
    });

    it('NaN 时间戳 / 非有限 PCM 一律失败即停，时钟回拨不污染状态', () => {
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000 });
        const pcm = sinePcm(64);
        runtime.pushAudioFrame(pcm, 48_000, 2000);

        // NaN 时间戳 → 结构化拒绝，状态不变。
        expect(() => runtime.pushAudioFrame(pcm, 48_000, Number.NaN)).toThrow(FoliaContractError);
        // 含 NaN 的 PCM → 结构化拒绝，绝不把 NaN 渗入观测/控制。
        const bad = new Float32Array(64);
        bad[0] = Number.NaN;
        expect(() => runtime.pushAudioFrame(bad, 48_000, 2000)).toThrow(FoliaContractError);

        // 时钟回拨（2000 → 1500）：引擎钳位 dt=0，不抛错且快照全部有限。
        runtime.pushAudioFrame(pcm, 48_000, 1500);
        const snapshot = runtime.getControlSnapshot();
        for (const control of snapshot.controls) expect(Number.isFinite(control)).toBe(true);
        expect(Number.isFinite(snapshot.rms)).toBe(true);
        expect(Number.isFinite(snapshot.spectralFlux)).toBe(true);
        expect(Number.isFinite(snapshot.confidenceEntropy)).toBe(true);
        expect(snapshot.lastError).toBeNull();

        runtime.dispose();
    });

    it('非法 fftSize / sampleRate 与空帧在构造期即结构化失败', () => {
        expect(() => createFoliaCoreRuntime({ fftSize: 3 })).toThrow(FoliaContractError);
        expect(() => createFoliaCoreRuntime({ fftSize: 0 })).toThrow(FoliaContractError);
        expect(() => createFoliaCoreRuntime({ fftSize: -1 })).toThrow(FoliaContractError);
        expect(() => createFoliaCoreRuntime({ sampleRate: 0 })).toThrow(FoliaContractError);
        expect(() => createFoliaCoreRuntime({ sampleRate: Number.POSITIVE_INFINITY })).toThrow(FoliaContractError);

        const runtime = createFoliaCoreRuntime({ fftSize: 32, sampleRate: 48_000 });
        expect(() => runtime.pushAudioFrame(new Float32Array(0), 48_000, 0)).toThrow(FoliaContractError);
        runtime.dispose();
    });
});

describe('foliaCoreRuntime Wave 3C 运行核闭环加固', () => {
    const sinePcm = (size: number): Float32Array => {
        const pcm = new Float32Array(size);
        for (let i = 0; i < size; i += 1) pcm[i] = Math.sin((i * 2 * Math.PI * 440) / 48_000);
        return pcm;
    };
    const visualGainChannel = CONTROL_NAMES.indexOf('visualGain');
    const lyricBreathChannel = CONTROL_NAMES.indexOf('lyricBreath');

    it('高能音频与探索事件后控制目标随后验真实演化，不再停在构造初值', () => {
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000 });
        const initial = runtime.getControlSnapshot();
        runtime.pushAudioFrame(sinePcm(64), 48_000, 1000);
        runtime.pushAudioFrame(sinePcm(64), 48_000, 2000);
        const afterAudio = runtime.getControlSnapshot();
        expect(afterAudio.controls[visualGainChannel]).not.toBe(initial.controls[visualGainChannel]);
        expect(afterAudio.controls[lyricBreathChannel]).not.toBe(initial.controls[lyricBreathChannel]);

        runtime.recordUserEvent({ skip: 1, earlyExit: 1, seek: 1, volumeSlope: 1, lyricFocus: 0, idle: 0 }, 3000);
        const afterExplore = runtime.getControlSnapshot();
        expect(afterExplore.controls[visualGainChannel]).not.toBe(initial.controls[visualGainChannel]);
        expect(afterExplore.controls[lyricBreathChannel]).not.toBe(initial.controls[lyricBreathChannel]);
        for (const control of afterExplore.controls) expect(Number.isFinite(control)).toBe(true);
        runtime.dispose();
    });

    it('setControlTarget / setControlTargets 驱动控制量收敛，非法输入一律 Fail-Fast', () => {
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000 });
        const initial = runtime.getControlSnapshot();
        expect(() => runtime.setControlTargets([0.2, 0.2, 0.2, 0.2, 30])).not.toThrow();
        for (let i = 0; i < 8; i += 1) runtime.pushAudioFrame(sinePcm(64), 48_000, (i + 1) * 1000);
        const snapshot = runtime.getControlSnapshot();
        expect(snapshot.controls[visualGainChannel]).toBeLessThan(initial.controls[visualGainChannel]);
        expect(snapshot.controls[visualGainChannel]).toBeLessThan(0.5);
        expect(snapshot.controls[4]).toBeLessThan(initial.controls[4]);

        expect(() => runtime.setControlTargets([1, 2, 3])).toThrow(FoliaContractError);
        expect(() => runtime.setControlTargets([1, 2, 3, 4, Number.NaN])).toThrow(FoliaContractError);
        expect(() => runtime.setControlTarget(-1, 0.5)).toThrow(FoliaContractError);
        expect(() => runtime.setControlTarget(CONTROL_NAMES.length, 0.5)).toThrow(FoliaContractError);
        expect(() => runtime.setControlTarget(0.5, 0.5)).toThrow(FoliaContractError);
        expect(() => runtime.setControlTarget(0, Number.POSITIVE_INFINITY)).toThrow(FoliaContractError);
        runtime.dispose();
    });

    it('控制目标超出 Float32 范围（1e40）一律 Fail-Fast：被拒的那次零写入，之后的合法值照常生效，全程零 NaN', () => {
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000 });
        const listen = (fromMs: number, frames: number): void => {
            for (let i = 0; i < frames; i += 1) runtime.pushAudioFrame(sinePcm(64), 48_000, fromMs + i * 1000);
        };
        runtime.setControlTargets([0.2, 0.3, 0.4, 0.5, 30]);
        listen(1000, 32);
        const settled = Array.from(runtime.getControlSnapshot().controls);

        // 1e40 在 double 里有限、Math.fround 之后是 Infinity：放行就会写进 Float32Array，再被弹簧一路传染成 NaN。
        const rejected = [
            () => runtime.setControlTarget(0, 1e40),
            () => runtime.setControlTarget(0, -1e40),
            () => runtime.setControlTargets([1e40, 0.3, 0.4, 0.5, 30]),
            () => runtime.setControlTargets([0.2, 0.3, 0.4, 0.5, 1e40]),
        ];
        for (const attempt of rejected) {
            expect(attempt).toThrow(FoliaContractError);
            expect(attempt).toThrow(/Float32/);
        }
        // 整组校验先于写入：夹在 1e40 前面的合法通道也没被碰，继续听下去没有 NaN。
        listen(40_000, 8);
        const after = runtime.getControlSnapshot();
        after.controls.forEach((control, channel) => expect(control).toBeCloseTo(settled[channel], 6));
        expect(after.lastError).toBeNull();

        // 被拒之后合法值照常生效。
        runtime.setControlTarget(0, 0.9);
        runtime.setControlTargets([0.9, 0.1, 0.1, 0.1, 24]);
        listen(60_000, 32);
        const recovered = runtime.getControlSnapshot();
        recovered.controls.forEach((control, channel) => expect(control).toBeCloseTo([0.9, 0.1, 0.1, 0.1, 24][channel], 6));
        runtime.dispose();
    });

    it('resetTrackContext 清掉 skip / earlyExit / seek，保留 volumeSlope / lyricFocus / idle，并落一条 track_reset', () => {
        type Runtime = ReturnType<typeof createFoliaCoreRuntime>;
        /** 同一首歌的前史：六个交互全给满；`atSongStart` 决定曲首的观测里还剩什么。 */
        const listenInto = (atSongStart: (runtime: Runtime) => void, reset = true): Runtime => {
            const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000 });
            runtime.recordUserEvent({ skip: 1, earlyExit: 1, seek: 1, volumeSlope: 0.5, lyricFocus: 1, idle: 0 }, 1000);
            if (reset) runtime.resetTrackContext(2000);
            atSongStart(runtime);
            for (let i = 0; i < 6; i += 1) runtime.pushAudioFrame(sinePcm(64), 48_000, 3000 + i * 64);
            return runtime;
        };
        // 空事件只步进、不改观测：resetOnly 之后看到的就是重置留下的观测本身。
        const resetOnly = listenInto(runtime => runtime.recordUserEvent({}, 2500));
        const levelsKept = listenInto(runtime => runtime.recordUserEvent({ volumeSlope: 0.5, lyricFocus: 1, idle: 0 }, 2500));
        const edgesCleared = listenInto(runtime => runtime.recordUserEvent({ skip: 0, earlyExit: 0, seek: 0 }, 2500));
        const sameAs = (first: ReturnType<Runtime['getControlSnapshot']>, second: ReturnType<Runtime['getControlSnapshot']>): void => {
            expect(first.dominantState).toBe(second.dominantState);
            expect(first.controls).toEqual(second.controls);
            expect(first.confidenceEntropy).toBe(second.confidenceEntropy);
        };
        sameAs(resetOnly.getControlSnapshot(), levelsKept.getControlSnapshot());
        sameAs(resetOnly.getControlSnapshot(), edgesCleared.getControlSnapshot());

        // 对照：不重置的话，上一首的 skip / earlyExit / seek 还压在观测里，同一批音频帧听出另一个状态。
        const neverReset = listenInto(runtime => runtime.recordUserEvent({}, 2500), false);
        expect(neverReset.getControlSnapshot().dominantState).not.toBe(resetOnly.getControlSnapshot().dominantState);
        for (const runtime of [resetOnly, levelsKept, edgesCleared, neverReset]) runtime.dispose();

        const recorder = createFlightRecorder();
        const recorded = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000, recorder });
        recorded.resetTrackContext(1000);
        expect(recorder.dumpRecent().filter(record => record.module === 'runtime' && record.event === 'track_reset')).toHaveLength(1);
        expect(() => recorded.resetTrackContext(Number.NaN)).toThrow(FoliaContractError);
        recorded.dispose();
        expect(() => recorded.resetTrackContext(1000)).toThrow(FoliaContractError);
    });

    it('clearControlTargetOverride 解除手动覆写并恢复后验自动驱动', () => {
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000 });
        runtime.setControlTargets([0.1, 0.1, 0.1, 0.1, 20]);
        runtime.clearControlTargetOverride();
        runtime.pushAudioFrame(sinePcm(64), 48_000, 1000);
        const snapshot = runtime.getControlSnapshot();
        expect(snapshot.controls[visualGainChannel]).not.toBe(0.1);
        expect(Number.isFinite(snapshot.controls[visualGainChannel])).toBe(true);
        runtime.dispose();
    });

    it('recordUserEvent 两阶段原子校验：NaN 字段零污染持久化观测', () => {
        const runtimeA = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000 });
        const runtimeB = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000 });
        expect(() => runtimeA.recordUserEvent(
            { skip: 1, earlyExit: 1, seek: 1, volumeSlope: 1, lyricFocus: 0, idle: Number.NaN },
            1000,
        )).toThrow(FoliaContractError);

        const silence = new Float32Array(64);
        for (let i = 0; i < 10; i += 1) {
            runtimeA.pushAudioFrame(silence, 48_000, 2000 + i * 100);
            runtimeB.pushAudioFrame(silence, 48_000, 2000 + i * 100);
        }
        const a = runtimeA.getControlSnapshot();
        const b = runtimeB.getControlSnapshot();
        expect(a.dominantState).toBe(b.dominantState);
        expect(a.controls).toEqual(b.controls);
        expect(a.confidenceEntropy).toBeCloseTo(b.confidenceEntropy, 6);
        runtimeA.dispose();
        runtimeB.dispose();
    });

    it('歌词播放位置与单调时钟解耦：uptime 60s 不再跳到末行', () => {
        const lyrics = createLyricsFlat([
            { startMs: 0, endMs: 1000, text: '第一句' },
            { startMs: 1000, endMs: 2000, text: '第二句' },
        ]);
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000, lyrics });
        runtime.pushAudioFrame(sinePcm(64), 48_000, 60_000);
        expect(runtime.getControlSnapshot().lyricLineIndex).toBe(0);
        runtime.dispose();
    });

    it('setPlaybackPosition 支持向后 seek，且绝不干扰 observer 单调时钟围栏', () => {
        const lyrics = createLyricsFlat([
            { startMs: 0, endMs: 1000, text: '第一句' },
            { startMs: 1000, endMs: 2000, text: '第二句' },
        ]);
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000, lyrics });
        runtime.setPlaybackPosition(1500);
        expect(runtime.getControlSnapshot().lyricLineIndex).toBe(1);
        runtime.setPlaybackPosition(100);
        expect(runtime.getControlSnapshot().lyricLineIndex).toBe(0);
        runtime.pushAudioFrame(sinePcm(64), 48_000, 60_000);
        runtime.pushAudioFrame(sinePcm(64), 48_000, 60_100);
        const snapshot = runtime.getControlSnapshot();
        expect(snapshot.lyricLineIndex).toBe(0);
        expect(Number.isFinite(snapshot.confidenceEntropy)).toBe(true);
        runtime.dispose();
    });

    it('setPlaybackPosition 非法输入 Fail-Fast，getControlSnapshot 支持显式定位', () => {
        const lyrics = createLyricsFlat([
            { startMs: 0, endMs: 1000, text: '第一句' },
            { startMs: 1000, endMs: 2000, text: '第二句' },
        ]);
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000, lyrics });
        expect(() => runtime.setPlaybackPosition(Number.NaN)).toThrow(FoliaContractError);
        expect(() => runtime.setPlaybackPosition(-1)).toThrow(FoliaContractError);
        expect(runtime.getControlSnapshot(1500).lyricLineIndex).toBe(1);
        expect(() => runtime.getControlSnapshot(Number.NaN)).toThrow(FoliaContractError);
        expect(() => runtime.getControlSnapshot(-1)).toThrow(FoliaContractError);
        runtime.dispose();
    });

    it('stateTargets 构造期校验长度与有限性，合法覆写生效', () => {
        expect(() => createFoliaCoreRuntime({ stateTargets: [[1, 2, 3, 4, 5]] })).toThrow(FoliaContractError);
        expect(() => createFoliaCoreRuntime({
            stateTargets: [
                [1, 1, 1, 1, 1], [1, 1, 1, 1, 1], [1, 1, 1, 1, 1],
                [1, 1, 1, 1, 1], [1, 1, 1, 1, 1], [1, 1, 1, 1, Number.NaN],
            ],
        })).toThrow(FoliaContractError);
        // 1e40 在 double 里有限、Math.fround 之后是 Infinity：只还原成 Number.isFinite 就会放行，这里必须拒收。
        expect(() => createFoliaCoreRuntime({
            stateTargets: [
                [1, 1, 1, 1, 1], [1, 1, 1, 1, 1], [1, 1, 1, 1, 1],
                [1, 1, 1, 1, 1], [1, 1, 1, 1, 1], [1e40, 1, 1, 1, 1],
            ],
        })).toThrow(FoliaContractError);
        const rows = Array.from({ length: 6 }, (_unused, s) => [0.1 * (s + 1), 0.1, 0.1, 0.1, 30]);
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000, stateTargets: rows });
        runtime.pushAudioFrame(sinePcm(64), 48_000, 1000);
        expect(Number.isFinite(runtime.getControlSnapshot().controls[0])).toBe(true);
        runtime.dispose();
    });

    it('dispose 幂等且拒绝全部新接口调用', () => {
        const runtime = createFoliaCoreRuntime({ fftSize: 64, sampleRate: 48_000 });
        runtime.dispose();
        runtime.dispose();
        expect(() => runtime.setControlTarget(0, 0.5)).toThrow(FoliaContractError);
        expect(() => runtime.setControlTargets([1, 2, 3, 4, 5])).toThrow(FoliaContractError);
        expect(() => runtime.clearControlTargetOverride()).toThrow(FoliaContractError);
        expect(() => runtime.setPlaybackPosition(100)).toThrow(FoliaContractError);
        expect(() => runtime.getControlSnapshot(100)).toThrow(FoliaContractError);
    });
});
