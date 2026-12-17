// End-to-end verification & visual capture for Lantern Fair (上元灯市) composer scene:
// default-on rendering, z-index & DockTray headroom clearance, slash menu overlay, quick toggle, and Settings sandbox.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeTask, createProject, expectStatus, removeAllTasks, row, token } from './helpers.ts';

const OUT = path.resolve('.tmp/composer-scenes-visual');
fs.mkdirSync(OUT, { recursive: true });

test.describe.configure({ mode: 'serial' });

test.beforeEach(async ({ request }) => {
  await removeAllTasks(request);
});

test.afterEach(async ({ page }) => {
  await page.evaluate(() => {
    try {
      localStorage.removeItem('wb.composerScene');
    } catch {
      // ignore
    }
  }).catch(() => {});
});

test('Lantern Fair is enabled by default, respects DockTray/scroll layering, toggles cleanly, and works in Settings sandbox', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  const project = await createProject(request, token('lf'));
  const { session } = await createFakeTask(request, project.id, '上元灯市验收任务', '');

  await page.goto('/');
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();

  const svInput = page.getByTestId('sv-input');
  if (!(await svInput.isVisible().catch(() => false))) {
    const modeBtn = page.locator('[data-testid="pane-mode-stream"], button:has-text("对话")').first();
    if (await modeBtn.isVisible().catch(() => false)) {
      await modeBtn.click();
    } else {
      await page.keyboard.press('Alt+m');
    }
  }
  await expect(svInput).toBeVisible({ timeout: 10_000 });

  // 1. Enabled by default without any localStorage key
  const liveComposer = page.getByTestId('sv-composer');
  await expect(liveComposer).toHaveAttribute('data-composer-scene', 'lantern-fair');
  const liveFrieze = liveComposer.locator('.cs-lf-frieze');
  await expect(liveFrieze).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(550);

  // Verify click-through and painted pixels
  expect(await liveFrieze.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none');
  const hasPixels = await liveComposer.evaluate((el) => {
    for (const c of el.querySelectorAll('canvas')) {
      if (c.width === 0 || c.height === 0) continue;
      const ctx = c.getContext('2d');
      if (!ctx) continue;
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      for (let i = 3; i < data.length; i += 16) {
        if (data[i] > 10) return true;
      }
    }
    return false;
  });
  expect(hasPixels).toBe(true);

  // 2. Verify z-index pyramid & dedicated headroom so DockTray and scroll messages are never overlapped
  const layering = await page.evaluate(() => {
    const composer = document.querySelector('[data-testid="sv-composer"]') as HTMLElement | null;
    const scroll = document.querySelector('.stream-view > .sv-scroll') as HTMLElement | null;
    const frieze = document.querySelector('.cs-lf-frieze') as HTMLElement | null;
    if (!composer || !scroll || !frieze) return null;
    return {
      composerMarginTop: parseFloat(getComputedStyle(composer).marginTop) || 0,
      scrollZ: Number(getComputedStyle(scroll).zIndex) || 0,
      friezeZ: Number(getComputedStyle(frieze).zIndex) || 0,
      scrollBottom: scroll.getBoundingClientRect().bottom,
      composerTop: composer.getBoundingClientRect().top,
    };
  });
  expect(layering).not.toBeNull();
  expect(layering!.composerMarginTop).toBeGreaterThanOrEqual(52);
  expect(layering!.scrollZ).toBeGreaterThan(layering!.friezeZ);
  expect(layering!.composerTop - layering!.scrollBottom).toBeGreaterThanOrEqual(52);

  // Verify DockTray clearance above composer
  await page.evaluate(() => {
    const dock = document.querySelector('.sv-dock');
    const composer = document.querySelector('[data-testid="sv-composer"]');
    if (!dock || !composer) return;
    const tray = document.createElement('div');
    tray.className = 'sv-todo-card sv-dock-tray is-collapsed';
    tray.dataset.testid = 'sv-visual-tray-check';
    tray.innerHTML = '<div class="sv-tray-bar"><button type="button" class="sv-tray-seg"><span>任务清单 6/6</span><span class="sv-todo-bar"><span class="sv-todo-bar-fill" style="width:100%"></span></span></button></div>';
    dock.insertBefore(tray, composer);
  });
  await page.waitForTimeout(200);
  const trayCheck = await page.evaluate(() => {
    const tray = document.querySelector('[data-testid="sv-visual-tray-check"]') as HTMLElement | null;
    const composer = document.querySelector('[data-testid="sv-composer"]') as HTMLElement | null;
    const frieze = document.querySelector('.cs-lf-frieze') as HTMLElement | null;
    if (!tray || !composer || !frieze) return null;
    return {
      trayZ: Number(getComputedStyle(tray).zIndex) || 0,
      friezeZ: Number(getComputedStyle(frieze).zIndex) || 0,
      gapPx: composer.getBoundingClientRect().top - tray.getBoundingClientRect().bottom,
    };
  });
  expect(trayCheck).not.toBeNull();
  expect(trayCheck!.trayZ).toBeGreaterThan(trayCheck!.friezeZ);
  expect(trayCheck!.gapPx).toBeGreaterThanOrEqual(56);
  await page.locator('.sv-dock').screenshot({ path: path.join(OUT, 'final-dock-lantern-with-tray.png') });
  await page.evaluate(() => document.querySelector('[data-testid="sv-visual-tray-check"]')?.remove());

  // 3. Slash menu opens cleanly above composer with position: absolute & z-index >= 30 while frieze yields
  await svInput.click();
  await svInput.fill('/');
  await page.waitForTimeout(250);
  await expect(liveFrieze).toHaveAttribute('data-obstructed', '');
  const slashMenu = liveComposer.locator('.sv-slash-menu');
  if (await slashMenu.isVisible().catch(() => false)) {
    const style = await slashMenu.evaluate((el) => {
      const s = getComputedStyle(el);
      return { position: s.position, zIndex: Number(s.zIndex) || 0 };
    });
    expect(style.position).toBe('absolute');
    expect(style.zIndex).toBeGreaterThanOrEqual(30);
  }
  await svInput.fill('');
  await page.waitForTimeout(200);
  await expect(liveFrieze).not.toHaveAttribute('data-obstructed', /.*/);

  // 4. Quick popover single-row toggle turns off cleanly (zero DOM & 0 margin-top) and back on
  await page.getByTestId('backdrop-toggle').click();
  const pop = page.getByTestId('backdrop-popover');
  await expect(pop).toBeVisible();
  const quickToggle = pop.getByTestId('composer-scene-quick-toggle');
  await expect(quickToggle).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: path.join(OUT, 'final-quick-popover.png') });

  await quickToggle.click();
  await expect(quickToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(liveComposer).not.toHaveAttribute('data-composer-scene', /.+/);
  await expect(page.locator('.cs-lf-frieze')).toHaveCount(0);
  expect(await liveComposer.evaluate((el) => parseFloat(getComputedStyle(el).marginTop) || 0)).toBe(0);

  await quickToggle.click();
  await expect(liveComposer).toHaveAttribute('data-composer-scene', 'lantern-fair');

  // 5. Open Settings -> 外观与氛围 and verify Lantern Fair sandbox controls
  await pop.getByTestId('backdrop-open-settings').click();
  const card = page.getByTestId('setting-composer-scene');
  await expect(card).toBeVisible({ timeout: 10_000 });
  await card.scrollIntoViewIfNeeded();
  const previewCard = card.getByTestId('composer-scene-preview-card');
  await expect(previewCard).toHaveAttribute('data-composer-scene', 'lantern-fair');

  await card.getByTestId('composer-scene-demo-thinking').click();
  await page.waitForTimeout(450);
  await card.getByTestId('composer-scene-demo-complete').click();
  await page.waitForTimeout(260);
  await card.screenshot({ path: path.join(OUT, 'final-settings-card.png') });
  await card.getByTestId('composer-scene-demo-compact').click();
  await page.waitForTimeout(220);

  // Toggle off & back on from Settings switch
  await card.getByTestId('composer-scene-opt-none').click();
  await expect(card.getByTestId('composer-scene-badge')).toHaveText('已关闭');
  await card.getByTestId('composer-scene-opt-lantern-fair').click();
  await expect(card.getByTestId('composer-scene-badge')).toHaveText('已开启');

  // No horizontal overflow
  const overflowX = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflowX).toBeLessThanOrEqual(1);
  expect(errors, `unexpected runtime errors: ${errors.join('; ')}`).toEqual([]);
});
