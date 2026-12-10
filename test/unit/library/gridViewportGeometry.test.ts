// @vitest-environment jsdom
import { act, createElement, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { motionValue } from 'framer-motion';
import type { MotionValue } from 'framer-motion';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GRID_CARD_BOXES, pickGridBreakpointTier } from '@/library/suites/grid/shared/gridCardLayout';
import {
    findGridNeighborIndex,
    isKeyboardHandledByTarget,
    resolveGridDragBounds,
    resolveGridRenderRing,
} from '@/library/suites/grid/shared/gridViewportGeometry';
import { useGridContainerSize, useGridWheelTargetSync } from '@/library/suites/grid/shared/useGridViewport';

// test/unit/library/gridViewportGeometry.test.ts
// 三张六边形网格（曲库、歌手墙、目录地图）共用的画布几何与画布级状态：断点切点、渲染环、相机能拖到的范围、
// 方向键去哪一张、哪些按键不归网格管，以及画布尺寸和滚轮目标点。切点和阈值两侧各验一次，它们是三张网格的行为边界。

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TIERS = ['窄屏', '桌面', '大屏', '超宽'] as const;
/** 曲库网格在 800×450 的画布上、最窄那一档卡片盒下的数值；行距比列距大，列距 205 是环的分母。 */
const NARROW = GRID_CARD_BOXES[0];
const VIEWPORT = { width: 800, height: 450 };
const POINT = { baseX: 0, baseY: 0 };

describe('pickGridBreakpointTier', () => {
    it('切点是 768 / 1440 / 2000，都含在上一档里：差 1 像素换一档，超宽往上不再换', () => {
        expect([0, 767, 768, 1439, 1440, 1999, 2000, 4000].map(width => pickGridBreakpointTier(width, TIERS))).toEqual([
            '窄屏', '窄屏', '桌面', '桌面', '大屏', '大屏', '超宽', '超宽',
        ]);
    });
});

describe('resolveGridRenderRing', () => {
    it('可见范围是视口半径加卡片半对角线再加 200 的余量；渲染范围再往外推几格行距，环数按列距折算', () => {
        const ring = resolveGridRenderRing(VIEWPORT, NARROW, 0.75);

        const viewportRadius = Math.sqrt(400 ** 2 + 225 ** 2);
        const cardRadius = Math.sqrt(NARROW.cardWidth ** 2 + NARROW.cardHeight ** 2) / 2;
        expect(ring.clipRadius).toBeCloseTo(viewportRadius + cardRadius + 200, 10);
        // 行距 270 比列距 205 大：缓冲按行距算，环数按列距折算。
        expect(ring.renderRadius).toBeCloseTo(ring.clipRadius + 270 * 0.75, 10);
        expect(ring.renderRing).toBe(Math.ceil(ring.renderRadius / 205) + 1);
    });

    it('缓冲系数只往外推渲染范围：可见范围不变，环不小回去', () => {
        const tight = resolveGridRenderRing(VIEWPORT, NARROW, 0.75);
        const loose = resolveGridRenderRing(VIEWPORT, NARROW, 1.5);

        expect(loose.clipRadius).toBe(tight.clipRadius);
        expect(loose.renderRadius).toBeCloseTo(tight.renderRadius + 270 * 0.75, 10);
        expect(loose.renderRing).toBeGreaterThanOrEqual(tight.renderRing);
    });
});

describe('resolveGridDragBounds', () => {
    const coords = [{ baseX: 0, baseY: 0 }, { baseX: 205, baseY: 270 }, { baseX: 410, baseY: 540 }];

    it('没有卡片时四个方向都是 0', () => {
        expect(resolveGridDragBounds([], VIEWPORT, 205, 270)).toEqual({ left: 0, right: 0, top: 0, bottom: 0 });
    });

    it('视口比四格还窄：不留缓冲，最靠边的卡片拖到头正好停在视口中心的轴上', () => {
        // 800 / 2 − 2 × 205 = −10、450 / 2 − 2 × 270 = −315，都取 0。
        expect(resolveGridDragBounds(coords, VIEWPORT, 205, 270)).toEqual({ left: -410, right: 0, top: -540, bottom: 0 });
    });

    it('视口够宽：两端各留出视口一半减两格间距，最靠边的卡片拖到头时离视口中心差两格', () => {
        // 3000 / 2 − 2 × 205 = 1090、2000 / 2 − 2 × 270 = 460。
        expect(resolveGridDragBounds(coords, { width: 3000, height: 2000 }, 205, 270)).toEqual({
            left: -1500,
            right: 1090,
            top: -1000,
            bottom: 460,
        });
    });
});

describe('findGridNeighborIndex', () => {
    // 六边形排布：相邻两行错开半格（102.5），行距 270。
    const coords = [
        { baseX: 0, baseY: 0 }, // 0 焦点
        { baseX: 10, baseY: 0 }, // 1 同一行但太近，不算挪了一格
        { baseX: 205, baseY: 0 }, // 2 右
        { baseX: -205, baseY: 0 }, // 3 左
        { baseX: 102.5, baseY: -270 }, // 4 上
        { baseX: -102.5, baseY: 270 }, // 5 下
        { baseX: 0, baseY: -2700 }, // 6 正上方，隔了十行：同列，也算「上」的候选，只是远
        { baseX: 0, baseY: 3000 }, // 7 很远的下方
    ];

    it('四个方向各走到那个方向上最近的一张：错开半格的邻行算同一列', () => {
        expect(findGridNeighborIndex(coords, 0, 'ArrowRight')).toBe(2);
        expect(findGridNeighborIndex(coords, 0, 'ArrowLeft')).toBe(3);
        // 4 离焦点 √(102.5² + 270²)，比隔了十行的 6 近。
        expect(findGridNeighborIndex(coords, 0, 'ArrowUp')).toBe(4);
        expect(findGridNeighborIndex(coords, 0, 'ArrowDown')).toBe(5);
    });

    it('同一个方向有好几张时取最近的', () => {
        const crowded = [POINT, { baseX: 300, baseY: 0 }, { baseX: 100, baseY: 20 }];
        expect(findGridNeighborIndex(crowded, 0, 'ArrowRight')).toBe(2);
    });

    it('只认那个方向上的：左右不跨行（纵向差 180 以内），上下不跨列（横向差 200 以内）', () => {
        const aside = [POINT, { baseX: 205, baseY: 200 }, { baseX: 300, baseY: -270 }];
        expect(findGridNeighborIndex(aside, 0, 'ArrowRight')).toBe(0);
        expect(findGridNeighborIndex(aside, 0, 'ArrowUp')).toBe(0);
    });

    it('挪得太近的不算（横向 50、纵向 50 以内）；没有可去的就还是原下标', () => {
        expect(findGridNeighborIndex([coords[0], coords[1]], 0, 'ArrowRight')).toBe(0);
        expect(findGridNeighborIndex([POINT], 0, 'ArrowDown')).toBe(0);
    });

    it('焦点下标指着一张已经不在的卡（越界）：哪也不去，原下标照原返回，不抛错', () => {
        // 右边明明有一张可以去，也不去：起点没了就不找。
        expect(findGridNeighborIndex([POINT, { baseX: 205, baseY: 0 }], 7, 'ArrowRight')).toBe(7);
        expect(findGridNeighborIndex(coords, -1, 'ArrowDown')).toBe(-1);
        expect(findGridNeighborIndex([], 0, 'ArrowUp')).toBe(0);
    });
});

describe('isKeyboardHandledByTarget', () => {
    const element = (html: string) => {
        const host = document.createElement('div');
        host.innerHTML = html;
        return required(host.firstElementChild);
    };
    const required = <T>(value: T | null): T => {
        if (value === null) throw new Error('缺了应有的元素');
        return value;
    };

    it('输入框、按钮、链接和它们里面的元素自己处理键盘：网格不接', () => {
        const link = element('<a href="/x"><span>字</span></a>');
        const button = element('<button><span>字</span></button>');
        // jsdom 不算 isContentEditable：直接给这个元素标上。
        const editable = element('<div></div>');
        Object.defineProperty(editable, 'isContentEditable', { value: true });
        expect(isKeyboardHandledByTarget(element('<input />'))).toBe(true);
        expect(isKeyboardHandledByTarget(link.firstElementChild)).toBe(true);
        expect(isKeyboardHandledByTarget(button.firstElementChild)).toBe(true);
        expect(isKeyboardHandledByTarget(editable)).toBe(true);
    });

    it('页面上别处的按键归网格', () => {
        expect(isKeyboardHandledByTarget(element('<div><span>字</span></div>').firstElementChild)).toBe(false);
        expect(isKeyboardHandledByTarget(document.body)).toBe(false);
        expect(isKeyboardHandledByTarget(null)).toBe(false);
    });
});

describe('useGridContainerSize 与 useGridWheelTargetSync', () => {
    const observers: { callback: () => void; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = [];
    /** useGridContainerSize 每次渲染交出的尺寸，按先后。 */
    const sizes: { width: number; height: number }[] = [];
    let dragX: MotionValue<number> | null = null;
    let dragY: MotionValue<number> | null = null;
    let wheelTarget: { current: { x: number; y: number } } | null = null;
    let root: ReturnType<typeof createRoot> | null = null;

    const element = () => required(document.body.querySelector('div[data-canvas]'));
    const size = () => required(sizes.at(-1));
    const required = <T>(value: T | null): T => {
        if (value === null) throw new Error('缺了应有的值');
        return value;
    };
    const measure = (width: number, height: number) => {
        const canvas = element();
        Object.defineProperty(canvas, 'clientWidth', { value: width, configurable: true });
        Object.defineProperty(canvas, 'clientHeight', { value: height, configurable: true });
    };

    /** 画布上挂两个 hook 的探针：每次渲染记下尺寸，相机和滚轮目标点交给用例拨。 */
    const Probe = () => {
        const canvasRef = useRef<HTMLDivElement>(null);
        sizes.push(useGridContainerSize(canvasRef));
        // 画布一挂上就是 1000×500：布局阶段先量得到，hook 挂载时的那一次量的就是它。
        useLayoutEffect(() => {
            const canvas = required(canvasRef.current);
            Object.defineProperty(canvas, 'clientWidth', { value: 1000, configurable: true });
            Object.defineProperty(canvas, 'clientHeight', { value: 500, configurable: true });
        }, []);
        const x = motionValue(0);
        const y = motionValue(0);
        dragX = x;
        dragY = y;
        wheelTarget = useRef({ x: 0, y: 0 });
        useGridWheelTargetSync(x, y, wheelTarget);
        return createElement('div', { ref: canvasRef, 'data-canvas': '' });
    };
    const mount = () => {
        root = createRoot(document.body.appendChild(document.createElement('div')));
        act(() => { root?.render(createElement(Probe)); });
    };

    beforeEach(() => {
        observers.length = 0;
        sizes.length = 0;
        vi.stubGlobal('ResizeObserver', class {
            observe = vi.fn();
            disconnect = vi.fn();
            constructor(readonly callback: () => void) {
                observers.push(this);
            }
        });
        mount();
    });

    afterEach(() => {
        act(() => { root?.unmount(); });
        document.body.replaceChildren();
        vi.unstubAllGlobals();
    });

    it('量出来之前是窗口的尺寸；挂载时就量一次画布，之后画布变了才更新，尺寸没变的观察不重设', () => {
        expect(sizes[0]).toEqual({ width: window.innerWidth, height: window.innerHeight });
        // 观察的是画布本身；不等观察回调，挂载时量的那一次已经把画布的尺寸交了出来。
        expect(required(observers[0]).observe).toHaveBeenCalledWith(element());
        expect(size()).toEqual({ width: 1000, height: 500 });

        measure(1200, 600);
        act(() => { required(observers[0]).callback(); });
        expect(size()).toEqual({ width: 1200, height: 600 });

        // 状态还是原来那一个对象：没有重设（React 自己可能因为这个回调多渲染一次）。
        const settled = size();
        act(() => { required(observers[0]).callback(); });
        expect(size()).toBe(settled);
    });

    it('没有 ResizeObserver 的环境：退回窗口的 resize 事件，卸载时一起摘掉', () => {
        // 先收掉夹具挂的那一个（连同它的观察者记录），再在没有 ResizeObserver 的环境里重挂。
        act(() => { required(root).unmount(); });
        document.body.replaceChildren();
        observers.length = 0;
        sizes.length = 0;
        vi.unstubAllGlobals();
        mount();
        expect(observers).toHaveLength(0);

        measure(900, 450);
        act(() => { window.dispatchEvent(new Event('resize')); });
        expect(size()).toEqual({ width: 900, height: 450 });

        const removeEventListener = vi.spyOn(window, 'removeEventListener');
        act(() => { required(root).unmount(); });
        root = null;
        expect(removeEventListener).toHaveBeenCalledWith('resize', expect.any(Function));
    });

    it('相机一动，滚轮的目标点跟上；卸载后不再跟', () => {
        act(() => { required(dragX).set(12); });
        act(() => { required(dragY).set(-5); });
        expect(required(wheelTarget).current).toEqual({ x: 12, y: -5 });

        act(() => { required(root).unmount(); });
        root = null;
        expect(required(observers[0]).disconnect).toHaveBeenCalledTimes(1);
        act(() => { required(dragX).set(40); });
        act(() => { required(dragY).set(60); });
        expect(required(wheelTarget).current).toEqual({ x: 12, y: -5 });
    });
});
