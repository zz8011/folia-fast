import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveCargoTargetDir as resolveWindowToLayerTargetDir } from '../../../packaging/linux/build-windowtolayer.mjs';
import { resolveCargoTargetDir as resolveWallpaperHelperTargetDir } from '../../../packaging/windows/build-wallpaper-helper.mjs';

// test/unit/packaging/cargoTargetDir.test.ts
// 两个打包脚本不能把 release 产物硬编码在 <workspace>/target/release：机器配了全局 Cargo target-dir
// （~/.cargo/config.toml 或 CARGO_TARGET_DIR）时，cargo 会把产物放到别处，硬编码会复制不到东西。
// 这里钉住两个脚本共用的 resolveCargoTargetDir：从 cargo metadata 的 target_directory 取真实位置。

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '../../..');
const SCRIPTS = ['packaging/linux/build-windowtolayer.mjs', 'packaging/windows/build-wallpaper-helper.mjs'];

describe('packaging cargo target dir', () => {
    it('两个打包脚本都不再硬编码 <workspace>/target/release', () => {
        for (const script of SCRIPTS) {
            const source = readFileSync(path.join(ROOT, script), 'utf8');
            expect(source).toContain('resolveCargoTargetDir');
            expect(source).toContain("'metadata', '--format-version=1', '--no-deps', '--manifest-path', manifestPath");
            expect(source).not.toContain("path.join(SRC_DIR, 'target', 'release'");
        }
    });

    it('自定义 CARGO_TARGET_DIR 下解析到外部的 target_directory', () => {
        const tempRoot = mkdtempSync(path.join(tmpdir(), 'folia-cargo-target-dir-'));
        const manifestDir = path.join(tempRoot, 'fixture');
        const externalTarget = path.join(tempRoot, 'external-target');
        mkdirSync(path.join(manifestDir, 'src'), { recursive: true });
        writeFileSync(path.join(manifestDir, 'Cargo.toml'), '[package]\nname = "cargo-target-dir-fixture"\nversion = "0.1.0"\nedition = "2021"\n');
        writeFileSync(path.join(manifestDir, 'src', 'main.rs'), 'fn main() {}\n');
        const manifestPath = path.join(manifestDir, 'Cargo.toml');
        const previous = process.env.CARGO_TARGET_DIR;
        process.env.CARGO_TARGET_DIR = externalTarget;
        try {
            expect(resolveWindowToLayerTargetDir(manifestPath)).toBe(externalTarget);
            expect(resolveWallpaperHelperTargetDir(manifestPath)).toBe(externalTarget);
        } finally {
            if (previous === undefined) {
                delete process.env.CARGO_TARGET_DIR;
            } else {
                process.env.CARGO_TARGET_DIR = previous;
            }
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('P1-1：相对 CARGO_TARGET_DIR 以 manifest 目录为 cwd 解析（Windows 脚本）', () => {
        const tempRoot = mkdtempSync(path.join(tmpdir(), 'folia-cargo-rel-target-'));
        const manifestDir = path.join(tempRoot, 'fixture');
        mkdirSync(path.join(manifestDir, 'src'), { recursive: true });
        writeFileSync(path.join(manifestDir, 'Cargo.toml'), '[package]\nname = "cargo-rel-target-fixture"\nversion = "0.1.0"\nedition = "2021"\n');
        writeFileSync(path.join(manifestDir, 'src', 'main.rs'), 'fn main() {}\n');
        const manifestPath = path.join(manifestDir, 'Cargo.toml');
        const previous = process.env.CARGO_TARGET_DIR;
        process.env.CARGO_TARGET_DIR = 'custom-rel-target';
        try {
            expect(resolveWallpaperHelperTargetDir(manifestPath)).toBe(path.join(realpathSync(manifestDir), 'custom-rel-target'));
        } finally {
            if (previous === undefined) {
                delete process.env.CARGO_TARGET_DIR;
            } else {
                process.env.CARGO_TARGET_DIR = previous;
            }
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('P1-2：经 symlink / 大小写差异路径直接执行仍进入 isMain（不静默跳过）', () => {
        if (process.platform !== 'win32') {
            const tempRoot = mkdtempSync(path.join(tmpdir(), 'folia-cargo-symlink-'));
            const linkPath = path.join(tempRoot, 'build-wallpaper-helper-link.mjs');
            symlinkSync(path.join(ROOT, 'packaging', 'windows', 'build-wallpaper-helper.mjs'), linkPath);
            try {
                const stdout = execFileSync(process.execPath, [linkPath], { encoding: 'utf8' });
                expect(stdout).toContain('[wallpaper-helper] non-Windows host, skipping build');
            } finally {
                rmSync(tempRoot, { recursive: true, force: true });
            }
            return;
        }

        // Windows 不走 symlink（无 Developer Mode 时 symlinkSync 会 EPERM），改用大小写差异路径
        // 直接执行 Linux 脚本：win32 下 isMain 大小写规范化后仍进入口分支，且 non-Linux 必走 skip。
        const casePath = path.join(ROOT, 'PACKAGING', 'linux', 'build-windowtolayer.mjs');
        const stdout = execFileSync(process.execPath, [casePath], { encoding: 'utf8' });
        expect(stdout).toContain('[windowtolayer] non-Linux host, skipping build');
    });
});
