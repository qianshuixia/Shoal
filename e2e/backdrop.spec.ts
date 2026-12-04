// End-to-end verification of ambient backdrop effects, topbar quick icon popover with hover live preview,
// Settings -> 外观与氛围 tab with mini workbench stage, persistence, reduced-motion freeze, and visual captures.
import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeTask, createProject, expectStatus, pane, removeAllTasks, row, token } from './helpers.ts';

const OUT = path.resolve('.tmp/backdrop-visual');
fs.mkdirSync(OUT, { recursive: true });

test.describe.configure({ mode: 'serial' });

async function sampleCanvasStats(page: Page, testId: string) {
  return page.getByTestId(testId).evaluate((el) => {
    const c = el as HTMLCanvasElement;
    const ctx = c.getContext('2d');
    if (!ctx || c.width === 0 || c.height === 0) return { nonZero: 0, total: 0, meanAlpha: 0, maxAlpha: 0 };
    // Sample down to at most 360x200 stride so pixel inspection stays instant.
    const stepX = Math.max(1, Math.floor(c.width / 320));
    const stepY = Math.max(1, Math.floor(c.height / 180));
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let nonZero = 0;
    let total = 0;
    let sumAlpha = 0;
    let maxAlpha = 0;
    for (let y = 0; y < c.height; y += stepY) {
      for (let x = 0; x < c.width; x += stepX) {
        const a = data[(y * c.width + x) * 4 + 3];
        total++;
        if (a > 0) nonZero++;
        sumAlpha += a;
        if (a > maxAlpha) maxAlpha = a;
      }
    }
    return {
      nonZero,
      total,
      meanAlpha: total ? sumAlpha / total : 0,
      maxAlpha,
      width: c.width,
      height: c.height,
      frames: Number(c.dataset.frames ?? '0'),
      running: c.dataset.running ?? '',
      pointerEvents: getComputedStyle(c).pointerEvents,
    };
  });
}

test.beforeEach(async ({ request }) => {
  await removeAllTasks(request);
});

test.afterEach(async ({ page }) => {
  // Always restore local appearance preferences so subsequent specs stay on defaults.
  await page.evaluate(() => {
    try {
      localStorage.removeItem('wb.backdrop');
      localStorage.removeItem('wb.backdropIntensity');
      localStorage.removeItem('wb.theme');
    } catch {
      // ignore if about:blank
    }
  }).catch(() => {});
});

test('default none backdrop has zero overhead, hover previews cleanly, and enabling meteors renders without blocking terminal input', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  const project = await createProject(request, token('bd'));
  const { session } = await createFakeTask(request, project.id, '氛围背景视觉验证任务', '');

  await page.goto('/');
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();

  // Type a couple lines into the terminal so screenshots show realistic code readability under each backdrop.
  await pane(page, 0).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('hello\r');
  await expectStatus(page, session.id, 'needs_you', 10_000);

  // 1. Default effect is "none" (pure dark background, zero canvas/frame overhead) with default intensity "balanced".
  const canvas = page.getByTestId('ambient-backdrop');
  const frame = page.getByTestId('ambient-frame');
  await expect(canvas).toHaveCount(0);
  await expect(frame).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.dataset.backdrop)).toBe('none');
  expect(await page.evaluate(() => document.documentElement.dataset.backdropIntensity)).toBe('balanced');

  // 2. Open topbar quick ambience popover: hover previews snow live without persisting; Escape reverts to none.
  await page.getByTestId('backdrop-toggle').click();
  const pop = page.getByTestId('backdrop-popover');
  await expect(pop).toBeVisible();
  await expect(pop.getByTestId('backdrop-popover-preview')).toHaveAttribute('data-preview-effect', 'none');
  await expect(pop.getByTestId('backdrop-quick-intensity-balanced')).toBeDisabled();

  await pop.getByTestId('backdrop-quick-snow').hover();
  await expect(pop.getByTestId('backdrop-popover-preview')).toHaveAttribute('data-preview-effect', 'snow');
  await expect(canvas).toHaveAttribute('data-effect', 'snow');
  // Still not written to localStorage on hover alone.
  expect(await page.evaluate(() => localStorage.getItem('wb.backdrop'))).toBeNull();
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(OUT, '02-popover-hover-snow.png') });

  // Escape closes popover and reverts live backdrop back to none (unmounted).
  await page.keyboard.press('Escape');
  await expect(pop).toHaveCount(0);
  await expect(canvas).toHaveCount(0);

  // 2b. Enable meteors (defaults to balanced intensity), verify animation, subtlety, and static frame safety.
  await page.getByTestId('backdrop-toggle').click();
  await expect(pop).toBeVisible();
  await pop.getByTestId('backdrop-quick-meteors').click();
  await expect(canvas).toBeVisible();
  await expect(canvas).toHaveAttribute('data-effect', 'meteors');
  await expect(canvas).toHaveAttribute('data-intensity', 'balanced');

  // Low ("subtle") tier unmounts ambient-frame for minimal overhead; balanced restores it.
  await pop.getByTestId('backdrop-quick-intensity-subtle').click();
  await expect(canvas).toHaveAttribute('data-intensity', 'subtle');
  await expect(frame).toHaveCount(0);
  await pop.getByTestId('backdrop-quick-intensity-balanced').click();
  await expect(frame).toBeVisible();
  await page.keyboard.press('Escape');

  // Wait ~850ms so the opening meteor sweeps into view and multiple animation frames render.
  await page.waitForTimeout(850);
  const stats1 = await sampleCanvasStats(page, 'ambient-backdrop');
  expect(stats1.pointerEvents).toBe('none');
  expect(stats1.running).toBe('true');
  expect(stats1.frames).toBeGreaterThan(2);
  expect(stats1.nonZero).toBeGreaterThan(20);
  expect(stats1.meanAlpha).toBeLessThan(48);
  await page.screenshot({ path: path.join(OUT, '01-work-meteors-midnight-t1.png') });
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(OUT, '01-work-meteors-midnight-t2.png') });

  const frameStyle = await frame.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { pointerEvents: cs.pointerEvents, backdropFilter: cs.backdropFilter, animationName: cs.animationName };
  });
  expect(frameStyle.pointerEvents).toBe('none');
  expect(frameStyle.backdropFilter).toBe('none');
  expect(frameStyle.animationName).toBe('none');

  // 3. Select abyss + vivid via quick popover and verify persistence across reload.
  await page.getByTestId('backdrop-toggle').click();
  await expect(pop).toBeVisible();
  await pop.getByTestId('backdrop-quick-abyss').click();
  await pop.getByTestId('backdrop-quick-intensity-vivid').click();
  await expect(canvas).toHaveAttribute('data-effect', 'abyss');
  await expect(canvas).toHaveAttribute('data-intensity', 'vivid');

  await page.reload();
  await expect(page.getByTestId('ambient-backdrop')).toHaveAttribute('data-effect', 'abyss');
  await expect(page.getByTestId('ambient-backdrop')).toHaveAttribute('data-intensity', 'vivid');

  // 4. Turning off ("纯净") unmounts both canvas and atmospheric frame completely (zero overhead) while terminal remains interactive.
  await page.getByTestId('backdrop-toggle').click();
  await page.getByTestId('backdrop-quick-none').click();
  await expect(page.getByTestId('ambient-backdrop')).toHaveCount(0);
  await expect(page.getByTestId('ambient-frame')).toHaveCount(0);
  await expect(page.getByTestId('backdrop-quick-intensity-balanced')).toBeDisabled();
  await page.keyboard.press('Escape');

  await pane(page, 0).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('still interactive\r');
  await expectStatus(page, session.id, 'needs_you', 10_000);
});

test('Settings 外观与氛围 tab previews all effects across Midnight & Obsidian themes and handles reduced motion & 800px width', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  const project = await createProject(request, token('bd-set'));
  await createProject(request, token('bd-card2'));
  await createProject(request, token('bd-card3'));
  const { session } = await createFakeTask(request, project.id, '多特效实景验收', '');

  await page.goto('/');
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();
  await pane(page, 0).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('render check\r');
  await expectStatus(page, session.id, 'needs_you', 10_000);

  // Jump straight from topbar quick popover into Settings -> 外观与氛围.
  await page.getByTestId('backdrop-toggle').click();
  await page.getByTestId('backdrop-open-settings').click();

  const settings = page.getByTestId('settings-view');
  await expect(settings).toBeVisible();
  await expect(settings.getByTestId('settings-nav-appearance')).toBeVisible();
  const apSec = settings.getByTestId('appearance-settings-section');
  await expect(apSec).toBeVisible();

  // Preview stage switches between Terminal and Conversation perspectives and responds to card hover.
  await apSec.getByTestId('setting-backdrop-embers').hover();
  await expect(apSec.getByTestId('appearance-preview-stage')).toHaveAttribute('data-preview-effect', 'embers');
  await apSec.getByTestId('appearance-preview-mode-stream').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '03-settings-appearance-embers-stream.png') });
  await apSec.getByTestId('appearance-preview-mode-term').click();

  // Apply and capture Snow across Low / Mid / High tiers + every other effect at High (vivid) tier for visual review.
  await page.getByTestId('tab-work').click();
  await page.getByTestId('backdrop-toggle').click();
  await page.getByTestId('backdrop-quick-snow').click();
  for (const tier of ['subtle', 'balanced', 'vivid'] as const) {
    await page.getByTestId(`backdrop-quick-intensity-${tier}`).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(450);
    const st = await sampleCanvasStats(page, 'ambient-backdrop');
    expect(st.nonZero).toBeGreaterThan(20);
    expect(st.meanAlpha).toBeLessThan(68);
    if (tier === 'subtle') {
      await expect(page.getByTestId('ambient-frame')).toHaveCount(0);
    } else {
      await expect(page.getByTestId('ambient-frame')).toHaveAttribute('data-effect', 'snow');
      await expect(page.getByTestId('ambient-frame')).toHaveAttribute('data-intensity', tier);
    }
    await page.screenshot({ path: path.join(OUT, `04-work-snow-${tier}-midnight.png`) });
    if (tier !== 'vivid') await page.getByTestId('backdrop-toggle').click();
  }

  for (const fx of ['rain', 'embers', 'abyss', 'meteors'] as const) {
    await page.getByTestId('backdrop-toggle').click();
    await page.getByTestId(`backdrop-quick-${fx}`).click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(fx === 'rain' ? 1200 : 550);
    const st = await sampleCanvasStats(page, 'ambient-backdrop');
    expect(st.nonZero).toBeGreaterThan(15);
    expect(st.meanAlpha).toBeLessThan(68);
    await expect(page.getByTestId('ambient-frame')).toHaveAttribute('data-effect', fx);
    await expect(page.getByTestId('ambient-frame')).toHaveAttribute('data-intensity', 'vivid');
    await page.screenshot({ path: path.join(OUT, `05-work-${fx}-vivid-midnight.png`) });
  }

  // Obsidian theme check with snow (vivid) + meteors (vivid).
  await page.getByTestId('theme-toggle').click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('obsidian');
  await page.getByTestId('backdrop-toggle').click();
  await page.getByTestId('backdrop-quick-snow').click();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(OUT, '06-work-snow-vivid-obsidian.png') });
  await page.getByTestId('backdrop-toggle').click();
  await page.getByTestId('backdrop-quick-meteors').click();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(650);
  await page.screenshot({ path: path.join(OUT, '06-work-meteors-vivid-obsidian.png') });
  await page.getByTestId('theme-toggle').click();

  // Minimum supported desktop width (800px): topbar controls including backdrop toggle stay inside viewport.
  await page.setViewportSize({ width: 800, height: 600 });
  const backdropBtnBox = (await page.getByTestId('backdrop-toggle').boundingBox())!;
  const layoutInspBox = (await page.getByTestId('layout-inspect').boundingBox())!;
  expect(backdropBtnBox.x + backdropBtnBox.width).toBeLessThanOrEqual(800.5);
  expect(layoutInspBox.x + layoutInspBox.width).toBeLessThanOrEqual(800.5);

  // Reduced motion renders a composed static snapshot without running continuous rAF loop.
  await page.setViewportSize({ width: 1440, height: 860 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  const rmCanvas = page.getByTestId('ambient-backdrop');
  await expect(rmCanvas).toBeVisible();
  await page.waitForTimeout(200);
  const rmStats = await sampleCanvasStats(page, 'ambient-backdrop');
  expect(rmStats.running).toBe('false');
  expect(rmStats.nonZero).toBeGreaterThan(10);
});

test('snow backdrop draws no ghost ledge bands across scrolling sidebar cards or search header and clears pane ledges on view switch', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  const createdProjectIds: string[] = [];
  for (let i = 0; i < 12; i++) {
    const p = await createProject(request, token(`sg-${i}`));
    createdProjectIds.push(p.id);
  }
  const { session } = await createFakeTask(request, createdProjectIds[0], '侧栏滚动无残影测试', '');

  try {
    await page.goto('/');
    await expectStatus(page, session.id, 'idle');
    // Switch filter to "全部" so at least 12 project cards render and overflow .side-list.
    await page.getByTestId('filter-all').click();
    await expect.poll(() => page.locator('.side-list .group').count()).toBeGreaterThanOrEqual(12);

    // Enable vivid snow backdrop.
    await page.getByTestId('backdrop-toggle').click();
    await page.getByTestId('backdrop-quick-snow').click();
    await page.getByTestId('backdrop-quick-intensity-vivid').click();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);

    const maxHorizontalRunRatio = async (rect: { x: number; y: number; width: number; height: number }, alphaMin = 24) =>
      page.getByTestId('ambient-backdrop').evaluate(
        (el, arg) => {
          const c = el as HTMLCanvasElement;
          const ctx = c.getContext('2d');
          if (!ctx || c.width === 0 || c.height === 0) return 0;
          const sx = c.width / window.innerWidth;
          const sy = c.height / window.innerHeight;
          const x0 = Math.max(0, Math.floor(arg.rect.x * sx));
          const x1 = Math.min(c.width, Math.ceil((arg.rect.x + arg.rect.width) * sx));
          const y0 = Math.max(0, Math.floor(arg.rect.y * sy));
          const y1 = Math.min(c.height, Math.ceil((arg.rect.y + arg.rect.height) * sy));
          const w = x1 - x0;
          const h = y1 - y0;
          if (w <= 0 || h <= 0) return 0;
          const data = ctx.getImageData(x0, y0, w, h).data;
          let bestRun = 0;
          for (let y = 0; y < h; y++) {
            let run = 0;
            for (let x = 0; x < w; x++) {
              const a = data[(y * w + x) * 4 + 3];
              if (a >= arg.alphaMin) {
                run++;
                if (run > bestRun) bestRun = run;
              } else {
                run = 0;
              }
            }
          }
          return bestRun / w;
        },
        { rect, alphaMin },
      );

    const topbarBox = (await page.locator('.topbar').boundingBox())!;
    const sideBox = (await page.locator('.sidebar').boundingBox())!;
    const sideListBox = (await page.locator('.side-list').boundingBox())!;
    const paneBox = (await page.locator('.pane').first().boundingBox())!;
    // Inspect from top of .side-head (+6px below topbar sill) to well above bottom snowdrift.
    const sideInterior = {
      x: sideBox.x + 6,
      y: sideBox.y + 6,
      width: sideBox.width - 20,
      height: Math.max(100, sideListBox.y + sideListBox.height - sideBox.y - 64),
    };
    const paneRoofTop = Math.max(topbarBox.y + topbarBox.height + 2, paneBox.y - 6);
    const paneRoofStrip = {
      x: paneBox.x + 12,
      y: paneRoofTop,
      width: paneBox.width - 24,
      height: Math.max(4, paneBox.y + 2 - paneRoofTop),
    };

    // 1. Before scroll: stable pane roof retains its snow veil, while sidebar interior has no horizontal snow bands.
    expect(await maxHorizontalRunRatio(paneRoofStrip, 20)).toBeGreaterThan(0.65);
    expect(await maxHorizontalRunRatio(sideInterior, 24)).toBeLessThan(0.45);

    // 2. Scroll .side-list mid-way (so top project card sits clipped behind .side-head search bar) and inspect immediately + after settle.
    const maxScroll = await page.locator('.side-list').evaluate((el) => {
      const target = Math.max(40, Math.floor((el.scrollHeight - el.clientHeight) * 0.45));
      el.scrollTop = target;
      el.dispatchEvent(new Event('scroll'));
      return el.scrollTop;
    });
    expect(maxScroll).toBeGreaterThan(20);
    expect(await maxHorizontalRunRatio(sideInterior, 24)).toBeLessThan(0.45);
    await page.screenshot({ path: path.join(OUT, '07-sidebar-scroll-mid-snow-vivid.png') });

    // Trigger wheel scroll down & up like the user interaction and verify zero ghost bands during and after motion.
    await page.mouse.move(sideListBox.x + sideListBox.width * 0.5, sideListBox.y + sideListBox.height * 0.5);
    await page.mouse.wheel(0, 180);
    await page.waitForTimeout(80);
    expect(await maxHorizontalRunRatio(sideInterior, 24)).toBeLessThan(0.45);
    await page.mouse.wheel(0, -140);
    await page.waitForTimeout(350);
    expect(await maxHorizontalRunRatio(sideInterior, 24)).toBeLessThan(0.45);
    await page.screenshot({ path: path.join(OUT, '07-sidebar-scroll-settle-snow-vivid.png') });

    // 3. Switching away from work view (to Settings) immediately clears the stale pane roof snow cap.
    await page.getByTestId('tab-settings').click();
    await expect(page.getByTestId('settings-view')).toBeVisible();
    await page.waitForTimeout(150);
    expect(await maxHorizontalRunRatio(paneRoofStrip, 24)).toBeLessThan(0.45);
  } finally {
    for (const id of createdProjectIds) {
      await request.delete(`/api/projects/${id}`).catch(() => {});
    }
  }
});
