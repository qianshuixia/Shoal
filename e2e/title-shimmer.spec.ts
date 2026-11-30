// Verifies active-task full-header & title flowing-light shimmer across idle -> working -> inline rename -> done,
// truncated ellipsis rendering, Obsidian theme, and prefers-reduced-motion.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeTask, createProject, expectStatus, pane, removeAllTasks, row, token } from './helpers.ts';

const OUT = path.resolve('.tmp/title-shimmer');
fs.mkdirSync(OUT, { recursive: true });

test.describe.configure({ mode: 'serial' });

test.beforeEach(async ({ request }) => {
  await removeAllTasks(request);
});

test('full pane header and title shimmer while working, pause cleanly on rename, and stop once idle/done', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  const project = await createProject(request, token('shimmer'));
  const title = '看看现在的进度，我们接下来要怎么进行推进';
  const { session } = await createFakeTask(request, project.id, title, '');

  await page.goto('/');
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();

  const paneHeader = pane(page, 0).getByTestId('pane-header');
  const paneTitle = pane(page, 0).getByTestId('pane-title');

  // Idle: no header or title shimmer animation, crisp solid header & title text.
  await expect(paneHeader).not.toHaveClass(/is-shimmer/);
  await expect(paneTitle).toHaveText(title);
  await expect(paneTitle).not.toHaveClass(/is-shimmer/);
  const idleStyle = await paneHeader.evaluate((el) => {
    const titleEl = el.querySelector('[data-testid="pane-title"]')!;
    return {
      beforeContent: getComputedStyle(el, '::before').content,
      afterContent: getComputedStyle(el, '::after').content,
      titleAnim: getComputedStyle(titleEl).animationName,
      titleBg: getComputedStyle(titleEl).backgroundImage,
    };
  });
  expect(idleStyle.beforeContent).toBe('none');
  expect(idleStyle.afterContent).toBe('none');
  expect(idleStyle.titleAnim).toBe('none');
  expect(idleStyle.titleBg).toBe('none');
  await paneHeader.screenshot({ path: path.join(OUT, '00-idle-midnight.png') });

  // Trigger a running turn (`sleep 7`) -> working state activates full-header & title flowing-light shimmer.
  await pane(page, 0).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('sleep 7\r');
  await expectStatus(page, session.id, 'working');

  await expect(paneHeader).toHaveClass(/is-shimmer/);
  await expect(paneTitle).toHaveClass(/is-shimmer/);
  const workingStyle = await paneHeader.evaluate((el) => {
    const before = getComputedStyle(el, '::before');
    const after = getComputedStyle(el, '::after');
    const titleEl = el.querySelector('[data-testid="pane-title"]')!;
    const ts = getComputedStyle(titleEl);
    return {
      beforeAnim: before.animationName,
      afterAnim: after.animationName,
      titleAnim: ts.animationName,
      bgImage: ts.backgroundImage,
      willChange: ts.willChange,
    };
  });
  expect(workingStyle.beforeAnim).toBe('header-shimmer');
  expect(workingStyle.afterAnim).toBe('header-shimmer');
  expect(workingStyle.titleAnim).toBe('title-shimmer');
  // Composited-only title pulse (no per-frame background-clip: text repaint).
  expect(workingStyle.bgImage).toBe('none');
  expect(workingStyle.willChange).toContain('opacity');

  const scrubHeader = async (ms: number) => {
    await paneHeader.evaluate((el, t) => {
      for (const a of el.getAnimations({ subtree: true })) {
        a.pause();
        a.currentTime = t;
      }
    }, ms);
  };

  // Capture key sweep frames across the full header (left -> mid -> right -> rest) on Midnight theme.
  for (const [label, ms] of [
    ['01-sweep-left', 460],
    ['02-sweep-mid', 924],
    ['03-sweep-right', 1390],
    ['04-sweep-rest', 2020],
  ] as const) {
    await scrubHeader(ms);
    await paneHeader.screenshot({ path: path.join(OUT, `${label}-midnight.png`) });
  }

  // Obsidian theme check at peak sweep across full header.
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'obsidian';
  });
  await scrubHeader(924);
  await paneHeader.screenshot({ path: path.join(OUT, '05-sweep-mid-obsidian.png') });
  await page.evaluate(() => {
    delete document.documentElement.dataset.theme;
  });

  // Narrow viewport truncation check: ellipsis must remain visible and layout must not overflow.
  await page.setViewportSize({ width: 760, height: 860 });
  await scrubHeader(924);
  await paneHeader.screenshot({ path: path.join(OUT, '06-truncated-narrow.png') });
  await page.setViewportSize({ width: 1440, height: 860 });
  await paneHeader.evaluate((el) => {
    for (const a of el.getAnimations({ subtree: true })) a.play();
  });

  // Inline rename while working: input text stays solid and readable, no shimmer on input.
  await paneTitle.dblclick();
  const titleInput = pane(page, 0).getByTestId('title-input');
  await expect(titleInput).toBeVisible();
  const inputStyle = await titleInput.evaluate((el) => {
    const s = getComputedStyle(el);
    return { animationName: s.animationName, textFill: s.webkitTextFillColor };
  });
  expect(inputStyle.animationName).toBe('none');
  expect(inputStyle.textFill).not.toBe('rgba(0, 0, 0, 0)');
  await page.keyboard.press('Escape');
  await expect(paneTitle).toHaveClass(/is-shimmer/);

  // Turn completes -> status leaves working and full-header & title shimmer stop.
  await expectStatus(page, session.id, 'needs_you', 15_000);
  await expect(paneHeader).not.toHaveClass(/is-shimmer/);
  await expect(paneTitle).not.toHaveClass(/is-shimmer/);
  const doneStyle = await paneHeader.evaluate((el) => ({
    beforeContent: getComputedStyle(el, '::before').content,
    afterContent: getComputedStyle(el, '::after').content,
    titleAnim: getComputedStyle(el.querySelector('[data-testid="pane-title"]')!).animationName,
  }));
  expect(doneStyle.beforeContent).toBe('none');
  expect(doneStyle.afterContent).toBe('none');
  expect(doneStyle.titleAnim).toBe('none');
});

test('prefers-reduced-motion disables header and title shimmer animations while restoring opaque text color', async ({ page, request }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const project = await createProject(request, token('shimmer-rm'));
  const { session } = await createFakeTask(request, project.id, '减弱动态效果验证标题', 'sleep 5');

  await page.goto('/');
  await expectStatus(page, session.id, 'working');
  await row(page, session.id).click();

  const paneHeader = pane(page, 0).getByTestId('pane-header');
  const paneTitle = pane(page, 0).getByTestId('pane-title');
  await expect(paneHeader).toHaveClass(/is-shimmer/);
  await expect(paneTitle).toHaveClass(/is-shimmer/);
  const rmStyle = await paneHeader.evaluate((el) => {
    const before = getComputedStyle(el, '::before');
    const after = getComputedStyle(el, '::after');
    const ts = getComputedStyle(el.querySelector('[data-testid="pane-title"]')!);
    return {
      beforeDisplay: before.display,
      afterDisplay: after.display,
      beforeAnim: before.animationName,
      afterAnim: after.animationName,
      titleAnim: ts.animationName,
      bgImage: ts.backgroundImage,
      textFill: ts.webkitTextFillColor,
    };
  });
  expect(rmStyle.beforeDisplay).toBe('none');
  expect(rmStyle.afterDisplay).toBe('none');
  expect(rmStyle.beforeAnim).toBe('none');
  expect(rmStyle.afterAnim).toBe('none');
  expect(rmStyle.titleAnim).toBe('none');
  expect(rmStyle.bgImage).toBe('none');
  expect(rmStyle.textFill).not.toBe('rgba(0, 0, 0, 0)');
});
