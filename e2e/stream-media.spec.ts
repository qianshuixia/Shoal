import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeTask, createProject, expectStatus, pane, removeAllTasks, row, token } from './helpers.ts';

const OUT = path.resolve('.tmp/stream-media/e2e');
fs.mkdirSync(OUT, { recursive: true });

// Minimal valid 4x4 PNG (blue-teal gradient square) so Chromium decodes it natively without external assets.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAKklEQVR4nGNgYGBgYGL4z8DAwPD/P8N/BgYGBiYGBgYGBgYGBgYGJgYGAAMKAgmC2f0DAAAAAElFTkSuQmCC',
  'base64',
);

// Rich crisp SVG poster for visual verification screenshots.
const SAMPLE_SVG_A = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
  <defs>
    <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="55%" stop-color="#1e3a5f"/>
      <stop offset="100%" stop-color="#0ea5e9"/>
    </linearGradient>
  </defs>
  <rect width="640" height="360" rx="20" fill="url(#g1)"/>
  <circle cx="510" cy="110" r="88" fill="#38bdf8" fill-opacity="0.22"/>
  <circle cx="510" cy="110" r="46" fill="#7dd3fc" fill-opacity="0.35"/>
  <text x="44" y="165" fill="#f8fafc" font-family="Segoe UI, sans-serif" font-size="38" font-weight="700">Shoal Stream Media</text>
  <text x="44" y="212" fill="#bae6fd" font-family="Segoe UI, sans-serif" font-size="20">Inline Preview · Gallery · Context Menu</text>
</svg>`;

const SAMPLE_SVG_B = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320" viewBox="0 0 480 320">
  <defs>
    <linearGradient id="g2" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1e1b4b"/>
      <stop offset="100%" stop-color="#a855f7"/>
    </linearGradient>
  </defs>
  <rect width="480" height="320" rx="18" fill="url(#g2)"/>
  <text x="36" y="156" fill="#faf5ff" font-family="Segoe UI, sans-serif" font-size="30" font-weight="700">Generated Art v1</text>
  <text x="36" y="198" fill="#e9d5ff" font-family="Segoe UI, sans-serif" font-size="17">assets/生成 图.svg</text>
</svg>`;

// Minimal valid 44-byte silent WAV header + 800 bytes of PCM silence (playable natively in Chromium <audio>).
function makeSilentWav(): Buffer {
  const dataSize = 800;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  buf.fill(128, 44);
  return buf;
}

test.beforeEach(async ({ request }) => removeAllTasks(request));

test('StreamView renders inline local media, deduped gallery, UserBubble previews & fallback, lightbox, and full right-click file operations', async ({ page, request }) => {
  const projName = token('media');
  const project = await createProject(request, projName);
  const assetsDir = path.join(project.path, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const inlinePoster = path.join(assetsDir, 'poster.svg');
  const galleryImg = path.join(assetsDir, '生成 图.svg');
  const galleryPng = path.join(assetsDir, 'card.png');
  const galleryAudio = path.join(assetsDir, 'voice.wav');
  const badUserPng = path.join(assetsDir, 'corrupt.png');
  fs.writeFileSync(inlinePoster, SAMPLE_SVG_A, 'utf8');
  fs.writeFileSync(galleryImg, SAMPLE_SVG_B, 'utf8');
  fs.writeFileSync(galleryPng, TINY_PNG);
  fs.writeFileSync(galleryAudio, makeSilentWav());
  fs.writeFileSync(badUserPng, Buffer.from('not-a-valid-png-image'));

  // External image outside the project directory (e.g. Temp screenshot / generated asset dir).
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-ext-media-'));
  const extImg = path.join(extDir, 'ext-shot.png');
  fs.writeFileSync(extImg, TINY_PNG);

  // Markdown payload emitted by fake-agent `mdfile` command.
  const mdPath = path.join(extDir, 'reply.md');
  const replyMd = [
    '已完成本次生图与音频导出，以下是预览：',
    '',
    `![主视觉海报](./assets/poster.svg)`,
    '',
    '其他产物文件：',
    `- 生成图：[生成 图.svg](assets/%E7%94%9F%E6%88%90%20%E5%9B%BE.svg)`,
    `- 重复引用主海报（不应在画廊重复出现）：[poster.svg](./assets/poster.svg)`,
    `- 卡片图：\`assets/card.png\``,
    `- 项目外截图：${extImg}`,
    `- 旁白音频：[voice.wav](./assets/voice.wav)`,
    `- 素材目录：[素材目录](./assets)`,
    `- 不存在的占位路径（404 后自动隐藏）：\`assets/does-not-exist.png\``,
  ].join('\n');
  fs.writeFileSync(mdPath, replyMd, 'utf8');

  try {
    await page.goto('/');
    const { session } = await createFakeTask(request, project.id, '对话媒体与右键操作验证', `mdfile "${mdPath}"`);
    const sid = session.id;

    const p0 = pane(page, 0);
    await row(page, sid).click();
    await expect(p0).toHaveAttribute('data-session-id', sid);
    await p0.getByTestId('pane-mode-stream').click();
    const sv = p0.getByTestId('stream-view');
    await expect(sv).toBeVisible();
    await expectStatus(page, sid, 'needs_you');

    // 1. Inline Markdown image renders directly inside the assistant message.
    const assistant = sv.getByTestId('sv-assistant').first();
    await expect(assistant).toBeVisible();
    const inlineCard = assistant.locator('.sv-media-card.is-inline');
    await expect(inlineCard).toHaveCount(1);
    await expect(inlineCard.locator('img')).toBeVisible();

    // 2. Bottom gallery shows 4 existing unique media items (poster.svg excluded as inline, does-not-exist.png hidden on 404).
    const gallery = assistant.getByTestId('sv-media-gallery');
    await expect(gallery).toBeVisible();
    await expect(gallery.getByTestId('sv-media-card')).toHaveCount(4, { timeout: 10_000 });
    await expect(gallery.locator('[data-media-kind="image"]')).toHaveCount(3);
    await expect(gallery.locator('[data-media-kind="audio"]')).toHaveCount(1);

    // Verify all gallery images actually decoded with non-zero naturalWidth!
    const decodedWidths = await assistant.locator('.sv-media-img').evaluateAll((imgs) =>
      imgs.map((el) => (el as HTMLImageElement).naturalWidth),
    );
    expect(decodedWidths.length).toBe(4);
    for (const w of decodedWidths) expect(w).toBeGreaterThan(0);

    // 3. Send a user message with BOTH a valid external image AND a corrupt PNG -> valid shows visual preview, corrupt degrades to chip!
    const input = sv.getByTestId('sv-input');
    await input.fill(`帮我检查这两张附件\n${extImg} ${badUserPng}`);
    await input.press('Enter');
    await expect(sv.getByTestId('sv-assistant')).toHaveCount(2, { timeout: 10_000 });
    await expectStatus(page, sid, 'needs_you');

    const latestUser = sv.getByTestId('sv-user').last();
    await expect(latestUser.getByTestId('sv-user-media').getByTestId('sv-media-card')).toHaveCount(1, { timeout: 10_000 });
    await expect(latestUser.getByTestId('sv-user-file')).toHaveCount(1, { timeout: 10_000 });
    await expect(latestUser.getByTestId('sv-user-file')).toContainText('corrupt.png');

    await gallery.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(OUT, '01-media-gallery.png') });

    // 4. Click inline image -> opens ImageLightbox -> press Escape closes it.
    await inlineCard.locator('.sv-media-img-stage').click();
    const lightbox = page.getByTestId('image-lightbox');
    await expect(lightbox).toBeVisible();
    await page.screenshot({ path: path.join(OUT, '02-lightbox.png') });
    await page.keyboard.press('Escape');
    await expect(lightbox).toHaveCount(0);

    // 5. Right-click project-internal media card -> full menu including rename & delete!
    const cardPngItem = gallery.locator('[data-testid="sv-media-card"]', { hasText: 'card.png' });
    await cardPngItem.click({ button: 'right' });
    const ctx = page.getByTestId('context-menu');
    await expect(ctx).toBeVisible();
    await expect(ctx.getByTestId('ctx-zoom-image')).toBeVisible();
    await expect(ctx.getByTestId('ctx-inspect-file')).toBeVisible();
    await expect(ctx.getByTestId('ctx-copy-file')).toBeVisible();
    await expect(ctx.getByTestId('ctx-copy-image')).toBeVisible();
    await expect(ctx.getByTestId('ctx-copy-abs-path')).toBeVisible();
    await expect(ctx.getByTestId('ctx-copy-rel-path')).toBeVisible();
    await expect(ctx.getByTestId('ctx-quote-composer')).toBeVisible();
    await expect(ctx.getByTestId('ctx-rename')).toBeVisible();
    await expect(ctx.getByTestId('ctx-delete')).toBeVisible();
    await page.screenshot({ path: path.join(OUT, '03-context-menu.png') });

    // Quote into composer -> local image thumbnail appears in composer!
    await ctx.getByTestId('ctx-quote-composer').click();
    await expect(sv.getByTestId('sv-attach-chip')).toHaveCount(1);
    await expect(sv.getByTestId('sv-attach-chip').locator('img.sv-attach-thumb')).toBeVisible();

    // 6. Right-click project-external image -> NO Inspector / rename / delete, HAS open/copy/quote!
    const extCard = gallery.locator('[data-testid="sv-media-card"]', { hasText: 'ext-shot.png' });
    await extCard.click({ button: 'right' });
    await expect(ctx).toBeVisible();
    await expect(ctx.getByTestId('ctx-inspect-file')).toHaveCount(0);
    await expect(ctx.getByTestId('ctx-rename')).toHaveCount(0);
    await expect(ctx.getByTestId('ctx-delete')).toHaveCount(0);
    await expect(ctx.getByTestId('ctx-copy-file')).toBeVisible();
    await expect(ctx.getByTestId('ctx-open-default')).toBeVisible();
    await expect(ctx.getByTestId('ctx-reveal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(ctx).toHaveCount(0);

    // 7. Rename project-internal file via context menu -> disk updated & card updated!
    await cardPngItem.click({ button: 'right' });
    await ctx.getByTestId('ctx-rename').click();
    const renameInput = page.getByTestId('name-prompt-input');
    await expect(renameInput).toBeVisible();
    await renameInput.fill('card-renamed.png');
    await page.getByTestId('name-prompt-submit').click();
    await expect(gallery.locator('[data-testid="sv-media-card"]', { hasText: 'card-renamed.png' })).toBeVisible();
    expect(fs.existsSync(path.join(assetsDir, 'card-renamed.png'))).toBe(true);
    expect(fs.existsSync(galleryPng)).toBe(false);

    // 8. Delete renamed project-internal file via context menu -> disk deleted & shows deleted pill with recheck!
    page.once('dialog', (d) => d.accept());
    const renamedCard = gallery.locator('[data-testid="sv-media-card"]', { hasText: 'card-renamed.png' });
    await renamedCard.click({ button: 'right' });
    await ctx.getByTestId('ctx-delete').click();
    await expect(gallery.getByTestId('sv-media-deleted')).toContainText('card-renamed.png');
    expect(fs.existsSync(path.join(assetsDir, 'card-renamed.png'))).toBe(false);

    // 9. Right-click directory link -> delete is refused and assetsDir stays intact!
    const dirLink = assistant.locator('.sv-file-link', { hasText: '素材目录' });
    await dirLink.click({ button: 'right' });
    await expect(ctx.getByTestId('ctx-delete')).toBeVisible();
    await ctx.getByTestId('ctx-delete').click();
    await expect(page.getByText('对话中仅支持删除文件')).toBeVisible();
    expect(fs.existsSync(assetsDir)).toBe(true);
    expect(fs.existsSync(inlinePoster)).toBe(true);
  } finally {
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});
