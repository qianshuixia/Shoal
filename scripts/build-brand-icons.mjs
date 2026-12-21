#!/usr/bin/env node
// Single-source brand icon build pipeline for Shoal.
// Reads canonical SVGs from brand/ and generates desktop (Windows .ico + PNGs, macOS .icns) and Web/PWA assets
// using the repository's installed @tauri-apps/cli (`tauri icon`) + pure-Node multi-resolution PNG-in-ICO packer.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRAND_DIR = path.join(ROOT, 'brand');
const TAURI_ICONS_DIR = path.join(ROOT, 'desktop', 'src-tauri', 'icons');
const WEB_PUBLIC_DIR = path.join(ROOT, 'web', 'public');
const TAURI_CLI = path.join(ROOT, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');

function runTauriIcon(args) {
  execFileSync(process.execPath, [TAURI_CLI, 'icon', ...args], {
    cwd: ROOT,
    stdio: 'pipe',
  });
}

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error(`Invalid PNG file: ${filePath}`);
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

// Packs an array of square PNG buffers into a valid Windows ICO file (PNG-in-ICO, supported since Vista+).
function packPngIco(pngBuffers) {
  const count = pngBuffers.length;
  const headerSize = 6 + count * 16;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = icon
  header.writeUInt16LE(count, 4);

  let offset = headerSize;
  for (let i = 0; i < count; i++) {
    const png = pngBuffers[i];
    const w = png.readUInt32BE(16);
    const h = png.readUInt32BE(20);
    const entryOffset = 6 + i * 16;
    header.writeUInt8(w >= 256 ? 0 : w, entryOffset);
    header.writeUInt8(h >= 256 ? 0 : h, entryOffset + 1);
    header.writeUInt8(0, entryOffset + 2); // palette colors
    header.writeUInt8(0, entryOffset + 3); // reserved
    header.writeUInt16LE(1, entryOffset + 4); // color planes
    header.writeUInt16LE(32, entryOffset + 6); // bpp
    header.writeUInt32LE(png.length, entryOffset + 8);
    header.writeUInt32LE(offset, entryOffset + 12);
    offset += png.length;
  }
  return Buffer.concat([header, ...pngBuffers]);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-brand-icons-'));
try {
  const appSvg = path.join(BRAND_DIR, 'shoal-app-icon.svg');
  const macSvg = path.join(BRAND_DIR, 'shoal-app-icon-macos.svg');
  const maskSvg = path.join(BRAND_DIR, 'shoal-app-icon-maskable.svg');
  const fav16Svg = path.join(BRAND_DIR, 'shoal-favicon-16.svg');

  const appOut = path.join(tmpDir, 'app');
  const macOut = path.join(tmpDir, 'mac');
  const maskOut = path.join(tmpDir, 'mask');
  const favOut = path.join(tmpDir, 'fav');
  for (const d of [appOut, macOut, maskOut, favOut]) fs.mkdirSync(d, { recursive: true });

  // 1. Standard Windows/Web icon PNGs (32, 48, 128, 192, 256, 512)
  runTauriIcon([appSvg, '-o', appOut, '-p', '32', '-p', '48', '-p', '128', '-p', '192', '-p', '256', '-p', '512']);
  // 2. Dedicated pixel-snapped 16/24 PNGs for crisp small Windows .ico layers
  runTauriIcon([fav16Svg, '-o', favOut, '-p', '16', '-p', '24']);
  // 3. macOS inset .icns (tauri icon default generates icon.icns)
  runTauriIcon([macSvg, '-o', macOut]);
  // 4. Maskable + Apple Touch Icon (full-bleed safe-circle background)
  runTauriIcon([maskSvg, '-o', maskOut, '-p', '180', '-p', '512']);

  fs.mkdirSync(TAURI_ICONS_DIR, { recursive: true });
  fs.mkdirSync(WEB_PUBLIC_DIR, { recursive: true });

  // Copy desktop PNGs & ICNS
  fs.copyFileSync(path.join(appOut, '32x32.png'), path.join(TAURI_ICONS_DIR, '32x32.png'));
  fs.copyFileSync(path.join(appOut, '128x128.png'), path.join(TAURI_ICONS_DIR, '128x128.png'));
  fs.copyFileSync(path.join(appOut, '256x256.png'), path.join(TAURI_ICONS_DIR, '128x128@2x.png'));
  fs.copyFileSync(path.join(appOut, '512x512.png'), path.join(TAURI_ICONS_DIR, 'icon.png'));
  fs.copyFileSync(path.join(macOut, 'icon.icns'), path.join(TAURI_ICONS_DIR, 'icon.icns'));

  // Build crisp multi-resolution Windows ICO (16/24 from favicon-16 + 32/48/256 from app-icon)
  const icoLayers = [
    fs.readFileSync(path.join(favOut, '16x16.png')),
    fs.readFileSync(path.join(favOut, '24x24.png')),
    fs.readFileSync(path.join(appOut, '32x32.png')),
    fs.readFileSync(path.join(appOut, '48x48.png')),
    fs.readFileSync(path.join(appOut, '256x256.png')),
  ];
  fs.writeFileSync(path.join(TAURI_ICONS_DIR, 'icon.ico'), packPngIco(icoLayers));

  // Sync canonical desktop & Web SVG / PWA PNGs
  fs.copyFileSync(appSvg, path.join(ROOT, 'desktop', 'icon.svg'));
  fs.copyFileSync(fav16Svg, path.join(WEB_PUBLIC_DIR, 'shoal-icon.svg'));
  fs.copyFileSync(path.join(appOut, '192x192.png'), path.join(WEB_PUBLIC_DIR, 'icon-192.png'));
  fs.copyFileSync(path.join(appOut, '512x512.png'), path.join(WEB_PUBLIC_DIR, 'icon-512.png'));
  fs.copyFileSync(path.join(maskOut, '512x512.png'), path.join(WEB_PUBLIC_DIR, 'icon-maskable-512.png'));
  fs.copyFileSync(path.join(maskOut, '180x180.png'), path.join(WEB_PUBLIC_DIR, 'apple-touch-icon.png'));

  // Self-verify all outputs
  const checks = [
    [path.join(TAURI_ICONS_DIR, '32x32.png'), 32],
    [path.join(TAURI_ICONS_DIR, '128x128.png'), 128],
    [path.join(TAURI_ICONS_DIR, '128x128@2x.png'), 256],
    [path.join(TAURI_ICONS_DIR, 'icon.png'), 512],
    [path.join(WEB_PUBLIC_DIR, 'icon-192.png'), 192],
    [path.join(WEB_PUBLIC_DIR, 'icon-512.png'), 512],
    [path.join(WEB_PUBLIC_DIR, 'icon-maskable-512.png'), 512],
    [path.join(WEB_PUBLIC_DIR, 'apple-touch-icon.png'), 180],
  ];
  for (const [fp, expected] of checks) {
    const dim = readPngDimensions(fp);
    if (dim.width !== expected || dim.height !== expected) {
      throw new Error(`Unexpected size for ${fp}: ${dim.width}x${dim.height} (expected ${expected})`);
    }
  }
  const icoBuf = fs.readFileSync(path.join(TAURI_ICONS_DIR, 'icon.ico'));
  if (icoBuf.readUInt16LE(2) !== 1 || icoBuf.readUInt16LE(4) !== 5) {
    throw new Error('Generated icon.ico header validation failed');
  }
  const icnsBuf = fs.readFileSync(path.join(TAURI_ICONS_DIR, 'icon.icns'));
  if (icnsBuf.subarray(0, 4).toString('ascii') !== 'icns') {
    throw new Error('Generated icon.icns header validation failed');
  }
  console.log('Shoal brand icons built & verified successfully (8 PNGs, 5-layer .ico, .icns, 2 SVGs).');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
