#!/usr/bin/env node
// Build the Windows wallpaper helper (Windows desktop wallpaper mode.
//
// Builds the Rust crate in packaging/windows/wallpaper-helper/ with `cargo build --release` and
// copies folia-wallpaper-helper.exe into build/ so electron-builder's win extraResources packages
// it as resources/folia-wallpaper-helper.exe. Mirrors packaging/linux/build-windowtolayer.mjs:
// shared by local `npm run build:electron*` and the CI release workflow, and its output doubles
// as the dev-path override for FOLIA_WALLPAPER_HELPER_PATH (see resolveWallpaperHelperPath in
// electron/main.cjs). No-op on non-Windows hosts (the Linux/macOS build must not depend on a
// Rust Windows toolchain).
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC_DIR = path.join(ROOT, 'packaging', 'windows', 'wallpaper-helper');
const OUT_DIR = path.join(ROOT, 'build');
const OUT_BIN = path.join(OUT_DIR, 'folia-wallpaper-helper.exe');
const MANIFEST_PATH = path.join(SRC_DIR, 'Cargo.toml');

// 经符号链接或 Windows 大小写路径直接执行时，path.resolve(argv[1]) 与 import.meta.url 是同一
// 文件的不同写法，直接比较会误判成非入口并静默跳过构建；两侧 canonicalize 后再比。
function canonicalizePath(candidate) {
  try {
    const realpath = realpathSync.native ?? realpathSync;
    return realpath(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

const isMain = process.argv[1] && (() => {
  const entry = canonicalizePath(process.argv[1]);
  const modulePath = canonicalizePath(fileURLToPath(import.meta.url));
  return process.platform === 'win32'
    ? entry.toLowerCase() === modulePath.toLowerCase()
    : entry === modulePath;
})();

function run(command, args) {
  execFileSync(command, args, { stdio: 'inherit', cwd: SRC_DIR });
}

// Same target-dir resolution as packaging/linux/build-windowtolayer.mjs: cargo honors a global /
// `CARGO_TARGET_DIR` target-dir, so never assume the release binary sits under <workspace>/target.
export function resolveCargoTargetDir(manifestPath) {
  const stdout = execFileSync('cargo', ['metadata', '--format-version=1', '--no-deps', '--manifest-path', manifestPath], { encoding: 'utf8', cwd: path.dirname(manifestPath) });
  const targetDirectory = JSON.parse(stdout).target_directory;
  if (typeof targetDirectory !== 'string' || targetDirectory.length === 0) {
    throw new Error(`[wallpaper-helper] cargo metadata returned no target_directory for ${manifestPath}`);
  }
  return targetDirectory;
}

if (isMain) {
  if (process.platform !== 'win32') {
    console.log('[wallpaper-helper] non-Windows host, skipping build');
    process.exit(0);
  }

  mkdirSync(OUT_DIR, { recursive: true });
  run('cargo', ['build', '--release']);
  copyFileSync(path.join(resolveCargoTargetDir(MANIFEST_PATH), 'release', 'folia-wallpaper-helper.exe'), OUT_BIN);
  console.log(`[wallpaper-helper] built ${OUT_BIN}`);
}
