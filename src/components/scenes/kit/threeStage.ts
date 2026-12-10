import * as THREE from 'three';
import type { SceneContext, ScreenPoint, ScreenQuad, Vec3 } from '../definition';

// src/components/scenes/kit/threeStage.ts
// 可选工具箱：给用 three.js 的场景一块画布（透明底、跟着盒子的大小、按画质档的分辨率倍数），
// 和把世界坐标（米）投到盒子像素上的 project——场景每帧用它把荧幕四个角交给 ctx.surfaces.place。
// 不用 three.js 的场景不碰这个文件；契约里没有 three.js 的类型。
// 渲染器样板收敛到这里的 createThreeRendererHost（町景这类自带动画的 3D 可视化器用它的单一 rAF 循环，
// 由宿主逐帧驱动的场景走 createThreeStage），着色器预编的工具也从町景搬来这里共用。

export interface ThreeStageOptions {
    /** Transparent canvas, so the host's borrowed content can show through a hole. Default true. */
    alpha?: boolean;
    /** Multisampling on the window's buffer. Default true; a scene with its own lens passes turns it off. */
    antialias?: boolean;
    fov?: number;
    near?: number;
    far?: number;
}

export interface ThreeStage {
    renderer: THREE.WebGLRenderer;
    camera: THREE.PerspectiveCamera;
    /** World points (metres) on the box in CSS pixels; null when one lies behind the camera. */
    project: (points: readonly Vec3[]) => ScreenPoint[] | null;
    /**
     * A surface's four corners for ctx.surfaces.place, homogeneous (ScreenPoint.w): whatever of it is in front
     * of the camera shows, the part behind is clipped by the browser.
     */
    projectQuad: (corners: readonly [Vec3, Vec3, Vec3, Vec3]) => ScreenQuad;
    render: (scene: THREE.Object3D) => void;
    dispose: () => void;
}

export interface ThreeRendererHostOptions {
    /** 画布带 alpha：透明模式下画布透出底下的内容。 */
    alpha: boolean;
    /** 窗口缓冲的多重采样。默认 true；有自己镜头 pass 的场景关掉它。 */
    antialias?: boolean;
    /** 模板缓冲。默认 false（町景等只走深度/颜色的画布用不上）。 */
    stencil?: boolean;
    /** 深度缓冲。默认 true；只画全屏 quad、自己管理离屏目标的画布（隐喻）关掉它省一块缓冲。 */
    depth?: boolean;
    powerPreference?: 'high-performance' | 'default' | 'low-power';
    /** 阴影贴图类型；不设则用 three 的默认。 */
    shadowMapType?: THREE.WebGLRenderer['shadowMap']['type'];
    /** 阴影贴图是否每帧自动更新；不设则用 three 的默认。 */
    shadowMapAutoUpdate?: boolean;
    toneMapping?: THREE.WebGLRenderer['toneMapping'];
    toneMappingExposure?: number;
    outputColorSpace?: THREE.WebGLRenderer['outputColorSpace'];
    /** three 的着色器报错检查：开发开、生产关（换成 reportBrokenPrograms 只查链接）。 */
    checkShaderErrors?: boolean;
    /** renderer.info 是否每帧自动清零；不设则用 three 的默认。 */
    infoAutoReset?: boolean;
    /** 初始像素比；之后用 setPixelRatio 改。 */
    pixelRatio?: number;
    /** 浏览器报 webglcontextlost（调用方重建宿主）。默认阻止浏览器回收上下文。 */
    onContextLost?: (event: Event) => void;
    /** 画布尺寸变了（宿主已按新尺寸 setSize 更新绘图缓冲后回调，调用方在这里同步自己的相机/目标/后处理尺寸）。 */
    onResize?: (width: number, height: number) => void;
}

export interface ThreeRendererHost {
    renderer: THREE.WebGLRenderer;
    canvas: HTMLCanvasElement;
    /**
     * 排一帧（已排不重排）；onFrame 返回 true 就接着排下一帧，false 就停（下次 wake 再起）。
     * 返回 true 表示这次真的把循环从空闲状态叫醒了（之前没有已排的帧）；已有 pending 帧只去重，返回 false。
     * 依赖方据此只在循环真正重启时做一次性同步（比如重同步时钟），避免连续 wake 反复打断。
     */
    wake: (onFrame: (now: number) => boolean) => boolean;
    /** 取消已排的帧。 */
    stop: () => void;
    setPixelRatio: (ratio: number) => void;
    setSize: (width: number, height: number) => void;
    dispose: () => void;
}

/** 一块 three 画布 + 单一 rAF 循环 + 尺寸 / 上下文丢失 / 释放的样板：多个 3D 可视化器共用一个宿主。 */
export const createThreeRendererHost = (container: HTMLElement, options: ThreeRendererHostOptions): ThreeRendererHost => {
    const renderer = new THREE.WebGLRenderer({
        alpha: options.alpha,
        antialias: options.antialias ?? true,
        depth: options.depth ?? true,
        powerPreference: options.powerPreference ?? 'high-performance',
        stencil: options.stencil ?? false,
    });
    if (options.outputColorSpace !== undefined) renderer.outputColorSpace = options.outputColorSpace;
    if (options.toneMapping !== undefined) renderer.toneMapping = options.toneMapping;
    if (options.toneMappingExposure !== undefined) renderer.toneMappingExposure = options.toneMappingExposure;
    if (options.shadowMapType !== undefined) renderer.shadowMap.type = options.shadowMapType;
    if (options.shadowMapAutoUpdate !== undefined) renderer.shadowMap.autoUpdate = options.shadowMapAutoUpdate;
    if (options.checkShaderErrors !== undefined) renderer.debug.checkShaderErrors = options.checkShaderErrors;
    if (options.infoAutoReset !== undefined) renderer.info.autoReset = options.infoAutoReset;
    if (options.pixelRatio !== undefined) renderer.setPixelRatio(options.pixelRatio);
    const canvas = renderer.domElement;
    canvas.style.position = 'absolute';
    canvas.style.inset = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    container.appendChild(canvas);

    // dispose 之后还有迟到的事（已经排进队列的 ResizeObserver、刚丢掉的上下文、外面多调的一次 setSize）
    // 不能再碰 renderer：context 已经 forceContextLoss 交还，再 setSize / render 会 use-after-dispose。
    let disposed = false;

    // 记住真正 setSize 进去的内容尺寸与像素比：尺寸、像素比都没变时跳过，因为设置画布宽高会重置绘图缓冲——
    // 暂停态的隐喻首帧画完后，同尺寸的 ResizeObserver 通知若再 setSize 会把画面清空，且它不会再重绘。
    let lastWidth = 0;
    let lastHeight = 0;
    let lastPixelRatio = options.pixelRatio ?? 1;
    const applySize = (width: number, height: number) => {
        if (width === lastWidth && height === lastHeight) return;
        lastWidth = width;
        lastHeight = height;
        renderer.setSize(width, height, false);
    };

    const onContextLost = (event: Event) => {
        if (disposed) return;
        event.preventDefault();
        stop();
        options.onContextLost?.(event);
    };
    canvas.addEventListener('webglcontextlost', onContextLost);

    const observer = new ResizeObserver(entries => {
        if (disposed) return;
        // 观察器可能发回空数组（元素已不在文档里）：没有这一条就跳过，不碰 renderer。
        const entry = entries.at(0);
        if (!entry) return;
        const width = Math.max(1, Math.round(entry.contentRect.width));
        const height = Math.max(1, Math.round(entry.contentRect.height));
        // 先更新绘图缓冲，再回调依赖方：MachiPost.setSize() 读的是 getDrawingBufferSize()，后调会滞后一拍（启动糊屏）。
        // 尺寸没变时 applySize 跳过 setSize，不重置缓冲（见上面 lastWidth/lastHeight 的注释）。
        applySize(width, height);
        options.onResize?.(width, height);
    });
    observer.observe(container);

    let scheduled = false;
    let raf = 0;
    let onFrame: (now: number) => boolean = () => false;
    const schedule = (): boolean => {
        if (scheduled) return false;
        scheduled = true;
        raf = requestAnimationFrame(tick);
        return true;
    };
    const tick = (now: number) => {
        scheduled = false;
        raf = 0;
        if (onFrame(now)) schedule();
    };
    const stop = () => {
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        scheduled = false;
    };

    return {
        renderer,
        canvas,
        wake: next => {
            if (disposed) return false;
            onFrame = next;
            return schedule();
        },
        stop,
        setPixelRatio: ratio => {
            if (disposed) return;
            if (ratio === lastPixelRatio) return;
            lastPixelRatio = ratio;
            renderer.setPixelRatio(ratio);
        },
        setSize: (width, height) => {
            if (disposed) return;
            applySize(width, height);
        },
        dispose: () => {
            if (disposed) return;
            disposed = true;
            stop();
            observer.disconnect();
            canvas.removeEventListener('webglcontextlost', onContextLost);
            renderer.dispose();
            // 上下文现在就交还，不等垃圾回收：Chromium 大约 16 个上下文之后会丢最旧的那个（可能是应用里别的 WebGL 视图）。
            renderer.forceContextLoss();
            canvas.remove();
        },
    };
};

// 着色器预编（原町景 engine/programWarmup.ts）：起步和换场景时先把这一帧要用的着色器程序都交给 GPU 去编，
// 等它们编好再画第一帧，编译不再卡在第一帧的 render 里（冷启动一秒多、热缓存也要两三百毫秒，样式切换的动画会停在半路）。
// three 的程序按“材质 + 画进哪种目标”区分：画进 HDR 目标的是线性输出、不做色调映射，直接上屏的才带 sRGB 和色调映射，
// 所以每组都要在它真正画进的那个目标下编（compileInto），不然编出来的变体一个也用不上。
// 有 KHR_parallel_shader_compile 时编译在 GPU 进程的后台跑，这里只隔一会儿问一次好了没有（waitForPrograms），不占主线程；
// 没有这个扩展时 three 把程序当作已经编好，第一帧照旧同步等，和以前一样。

/** 问一次程序好了没有的间隔。 */
const POLL_MS = 12;
/** 最多等这么久（驱动卡住之类）：到点照样往下走，剩下的由第一帧同步编完。 */
const GIVE_UP_MS = 8000;

/** 让出主线程一次：其它任务（选择框的动画、输入）先跑。 */
export const yieldToMain = (): Promise<void> => {
    const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
    if (typeof scheduler?.yield === 'function') return scheduler.yield();
    return new Promise(resolve => setTimeout(resolve, 0));
};

/**
 * 在 target 这个渲染目标下，为 root 里 only 选中的网格发起编译（不等结果）。灯取自 lightsFrom（按镜头的图层），
 * 雾、环境也按它；only 用来跳过这个镜头画不到的东西（倒影只画 REFLECT 图层）。
 */
export const compileInto = (
    renderer: THREE.WebGLRenderer,
    target: THREE.WebGLRenderTarget | null,
    root: THREE.Object3D,
    camera: THREE.Camera,
    lightsFrom: THREE.Scene,
    only?: (object: THREE.Object3D) => boolean,
) => {
    // renderer.compile 只用 traverse 找材质；要筛选时给它一个只遍历选中网格的壳，灯另从 lightsFrom 取。
    const subject = only
        ? ({ traverse: (visit: (object: THREE.Object3D) => void) => root.traverse(object => { if (only(object)) visit(object); }), traverseVisible: () => {} } as unknown as THREE.Object3D)
        : root;
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(target);
    try {
        renderer.compile(subject, camera, lightsFrom);
    } finally {
        renderer.setRenderTarget(previous);
    }
};

interface ThreeProgram {
    name: string;
    /** 材质的着色器类型（MeshToonMaterial、ShaderMaterial 之类），没起名字的材质靠它认。 */
    type: string;
    program: WebGLProgram;
    isReady: () => boolean;
}

/** 渲染器里的程序（three 的 WebGLProgram，类型里写成了 DOM 的 WebGLProgram）。 */
const programsOf = (renderer: THREE.WebGLRenderer) => (renderer.info.programs ?? []) as unknown as ThreeProgram[];

const checkedPrograms = new WeakSet<ThreeProgram>();

/**
 * 查一遍新编好的程序有没有链接失败，失败的才取日志报出来。three 自己的检查（debug.checkShaderErrors）在每个程序第一次用时
 * 同步取编译日志，几十个程序要几十毫秒，全落在第一帧里；生产构建关掉它，换成这里只问一次链接状态（便宜）。
 */
export const reportBrokenPrograms = (renderer: THREE.WebGLRenderer) => {
    if (renderer.debug.checkShaderErrors) return;
    const gl = renderer.getContext();
    programsOf(renderer).forEach(entry => {
        if (checkedPrograms.has(entry) || !entry.isReady()) return;
        checkedPrograms.add(entry);
        if (gl.getProgramParameter(entry.program, gl.LINK_STATUS)) return;
        // 链接日志常常只说“着色器没编过”，真正的报错和行号在各个着色器自己的编译日志里。
        const shaderLogs = (gl.getAttachedShaders(entry.program) ?? [])
            .filter(shader => !gl.getShaderParameter(shader, gl.COMPILE_STATUS))
            .map(shader => gl.getShaderInfoLog(shader));
        console.error(`[threeStage] shader program ${entry.name || entry.type} failed to link`, { link: gl.getProgramInfoLog(entry.program), shaders: shaderLogs });
    });
};

/** 等渲染器里所有程序都编好（或中止、超时）。 */
export const waitForPrograms = (renderer: THREE.WebGLRenderer, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const check = () => {
        if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
        }
        // isReady 用并行编译扩展问，不阻塞。
        if (programsOf(renderer).every(program => program.isReady())) {
            resolve();
            return;
        }
        if (performance.now() - startedAt > GIVE_UP_MS) {
            console.warn(`[threeStage] shader programs still compiling after ${GIVE_UP_MS} ms, drawing anyway`);
            resolve();
            return;
        }
        setTimeout(check, POLL_MS);
    };
    check();
});

export const createThreeStage = (ctx: SceneContext, options: ThreeStageOptions = {}): ThreeStage => {
    const alpha = options.alpha ?? true;
    const camera = new THREE.PerspectiveCamera(options.fov ?? 45, 1, options.near ?? 0.05, options.far ?? 200);
    let width = 1;
    let height = 1;
    const setDpr = () => {
        // The quality preset's `dpr` is the resolution multiplier; without one, the screen's.
        const dpr = ctx.quality.get('dpr');
        renderer.setPixelRatio(typeof dpr === 'number' ? dpr : window.devicePixelRatio || 1);
    };
    const sizeTo = (w: number, h: number) => {
        width = w;
        height = h;
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
    };
    const host = createThreeRendererHost(ctx.container, {
        alpha,
        antialias: options.antialias ?? true,
        onResize: (w, h) => {
            setDpr();
            sizeTo(w, h);
        },
    });
    const renderer = host.renderer;
    renderer.setClearColor(0x000000, alpha ? 0 : 1);
    const resize = () => {
        setDpr();
        const w = Math.max(1, ctx.container.clientWidth);
        const h = Math.max(1, ctx.container.clientHeight);
        host.setSize(w, h);
        sizeTo(w, h);
    };
    resize();
    // A new quality preset changes the resolution in place: the scene goes on as it was.
    const releaseQuality = ctx.quality.onChange(resize);

    const point = new THREE.Vector3();
    const clip = new THREE.Vector4();
    const project = (points: readonly Vec3[]) => {
        camera.updateMatrixWorld();
        const result: ScreenPoint[] = [];
        for (const [x, y, z] of points) {
            point.set(x, y, z).applyMatrix4(camera.matrixWorldInverse);
            if (point.z > -camera.near) return null;
            point.applyMatrix4(camera.projectionMatrix);
            result.push({ x: ((point.x + 1) / 2) * width, y: ((1 - point.y) / 2) * height });
        }
        return result;
    };

    return {
        renderer,
        camera,
        project,
        projectQuad: (corners) => {
            camera.updateMatrixWorld();
            const quad = corners.map(([x, y, z]) => {
                clip.set(x, y, z, 1).applyMatrix4(camera.matrixWorldInverse).applyMatrix4(camera.projectionMatrix);
                return { x: ((clip.x + clip.w) / 2) * width, y: ((clip.w - clip.y) / 2) * height, w: clip.w };
            });
            // All behind the camera it is still placed (the browser clips it all): hiding it would save nothing, as
            // the lyric style keeps drawing either way, and showing it again would make the browser redraw its layer.
            return quad as unknown as ScreenQuad;
        },
        render: scene => renderer.render(scene, camera),
        dispose: () => {
            releaseQuality();
            host.dispose();
        },
    };
};
