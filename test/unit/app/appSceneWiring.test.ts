import { describe, expect, it } from 'vitest';
import { readSource } from '../helpers/sourceText';

// test/unit/app/appSceneWiring.test.ts
// App.tsx 把整幕交给 AppScene（src/components/app/AppScene.tsx）的那条接线。App 挂不进单测，读源码核对：
// App 交出去的每个 prop 都是幕声明的那个、交的就是同名的那一个，幕里每一个都用到；两个 <audio> 元素经 audioElement
// 原样送到 AppShell。对着去了注释的源码做，接线行被整行注释掉时必红。

const app = readSource('src/App.tsx');
const scene = readSource('src/components/app/AppScene.tsx');
const shell = readSource('src/components/app/AppShell.tsx');

/** 源码里打开过的组件标签，按出现顺序。 */
const openedTags = (source: string) => (
    (source.match(/(^|[^\w>])<[A-Z][A-Za-z0-9]*\b/gm) ?? []).map((tag) => tag.slice(tag.indexOf('<') + 1))
);

/** `<Tag` 到它自己的收尾（`/>`，或单独一行的 `>`）之间逐行读出的属性：名字，和花括号里的原文。 */
const attributesOf = (source: string, tag: string) => {
    const start = source.indexOf(`<${tag}\n`);
    expect(start, `<${tag}`).toBeGreaterThan(-1);
    const attributes: Array<{ name: string; value: string }> = [];
    for (const line of source.slice(start + tag.length + 2).split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '/>' || trimmed === '>') break;
        const match = /^([A-Za-z]+)=\{(.*)\}$/.exec(trimmed);
        if (match) attributes.push({ name: match[1], value: match[2] });
    }
    return attributes;
};

const SCENE_SIGNATURE = '}: AppSceneProps) => (';

/** 幕声明的 prop，按声明顺序。 */
const declaredProps = () => {
    const start = scene.indexOf('type AppSceneProps = {');
    expect(start).toBeGreaterThan(-1);
    return scene.slice(start, scene.indexOf('\n};', start)).split('\n').slice(1)
        .map((line) => /^ {4}([A-Za-z]+):/.exec(line)?.[1]);
};

/** 幕从入参里解构出来的 prop，按解构顺序。 */
const takenProps = () => {
    const start = scene.indexOf('const AppScene = ({');
    expect(start).toBeGreaterThan(-1);
    const end = scene.indexOf(SCENE_SIGNATURE, start);
    expect(end).toBeGreaterThan(start);
    return scene.slice(start + 'const AppScene = ({'.length, end).split(/[,\s]+/).filter(Boolean);
};

describe('App hands the whole scene to AppScene', () => {
    const handed = attributesOf(app, 'AppScene');
    const names = handed.map(({ name }) => name);

    it('renders the scene as its root, and keeps none of it behind', () => {
        expect(app).toMatch(/import AppScene from '\.\/components\/app\/AppScene';/);
        expect(app).toMatch(/return \(\s*<AppScene\s/);
        // Every element of the scene is opened in AppScene.tsx and nowhere in App.tsx; what App still
        // opens is the decks it builds for the scene, and the scene itself.
        expect(openedTags(app).filter((tag) => openedTags(scene).includes(tag))).toEqual([]);
        expect(openedTags(app)).toEqual(['AudioDecks', 'AppScene']);
    });

    it('hands over exactly the props the scene declares, each under its own name', () => {
        const declared = declaredProps();
        const taken = takenProps();
        expect(declared.every(Boolean)).toBe(true);
        expect(new Set(names).size).toBe(names.length);
        const sorted = (values: Array<string | undefined>) => [...values].sort();
        expect(sorted(names)).toEqual(sorted(declared));
        expect(sorted(taken)).toEqual(sorted(declared));
        // The two the shell used to be given worked out, still worked out where App has the values for them.
        expect(handed.filter(({ name: prop, value }) => prop !== value)).toEqual([
            { name: 'useCustomWindowRadius', value: 'isElectronWindow && transparentPlayerBackground && !wallpaperMode' },
            { name: 'showMainWindowClickThroughToggle', value: 'isMainWindowClickThroughEnabled ? isClickThroughToggleHotspotActive : isTitlebarRevealed' },
        ]);
    });

    it('has the scene use every prop it is handed', () => {
        const body = scene.slice(scene.indexOf(SCENE_SIGNATURE) + SCENE_SIGNATURE.length);
        expect(takenProps().filter((prop) => !new RegExp(`\\b${prop}\\b`).test(body))).toEqual([]);
    });

    it('carries the audio element through untouched: App builds it, the scene hands it to the shell, the shell renders it', () => {
        expect(handed).toEqual(expect.arrayContaining([{ name: 'audioElement', value: 'audioElement' }]));
        expect(attributesOf(scene, 'AppShell')).toEqual(expect.arrayContaining([{ name: 'audioElement', value: 'audioElement' }]));
        expect(shell).toMatch(/audioElement: React\.ReactNode;/);
        expect(shell).toMatch(/\{audioElement\}/);
    });

    it('gives the shell what it was given from App before, under the same names', () => {
        const fromApp = [
            'appStyle', 'isElectronWindow', 'hideFullscreenButton', 'usesCustomWindowChrome', 'useCustomWindowRadius',
            'showTransparentWindowBorder', 'isPlayerView', 'isTitlebarRevealed', 'alwaysShowMainWindowTitlebar',
            'isMainWindowClickThroughEnabled', 'showMainWindowClickThroughToggle', 'isDaylight', 'theme',
        ];
        expect(attributesOf(scene, 'AppShell').filter(({ name }) => fromApp.includes(name)))
            .toEqual(fromApp.map((name) => ({ name, value: name })));
        // The two callbacks the scene builds for the shell: the window toggle, and the transport
        // buttons of its click-through strip, run on the refs App handed it.
        expect(scene).toMatch(/onToggleMainWindowClickThrough=\{\(\) => \{/);
        expect(scene).toMatch(
            /onClickThroughTransportAction=\{\(action: TransportButtonAction\) => runTransportButtonAction\(\{ \.\.\.transportCommandRefs, isNowPlayingControlDisabledRef, audioRef \}, action\)\}/,
        );
    });
});
