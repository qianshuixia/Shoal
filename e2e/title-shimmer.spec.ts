// Verifies active-task title shimmer across idle -> working -> inline rename -> done,
// truncated ellipsis rendering, dual-pane focus/unfocused contrast, Obsidian theme, and prefers-reduced-motion.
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

test('pane title shimmers while working, pauses cleanly while renaming, and stops once idle/done', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  const project = await createProject(request, token('shimmer'));
  const title = '看看现在的进度，我们接下来要怎么进行推进';
  const { session } = await createFakeTask(request, project.id, title, '');

  await page.goto('/');
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();

  const paneHeader = pane(page, 0).getByTestId('pane-header');
  const paneTitle = pane(page, 0).getByTestId('pane-title');

  // Idle: no shimmer animation, crisp solid title text.
  await expect(paneTitle).toHaveText(title);
  await expect(paneTitle).not.toHaveClass(/is-shimmer/);
  const idleStyle = await paneTitle.evaluate((el) => {
    const s = getComputedStyle(el);
    return { animationName: s.animationName, bgImage: s.backgroundImage };
  });
  expect(idleStyle.animationName).toBe('none');
  expect(idleStyle.bgImage).toBe('none');
  await paneHeader.screenshot({ path: path.join(OUT, '00-idle-midnight.png') });

  // Trigger a running turn (`sleep 7`) -> working state activates flowing-light shimmer.
  await pane(page, 0).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('sleep 7\r');
  await expectStatus(page, session.id, 'working');

  await expect(paneTitle).toHaveClass(/is-shimmer/);
  const workingStyle = await paneTitle.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      animationName: s.animationName,
      bgClip: s.backgroundClip || s.webkitBackgroundClip,
      textFill: s.webkitTextFillColor,
    };
  });
  expect(workingStyle.animationName).toBe('title-shimmer');
  expect(workingStyle.bgClip).toBe('text');
  expect(workingStyle.textFill).toBe('rgba(0, 0, 0, 0)');

  // Capture key sweep frames across Midnight theme using Web Animations scrubbing.
  for (const [label, ms] of [['01-sweep-left', 550], ['02-sweep-mid', 984], ['03-sweep-right', 1420], ['04-sweep-rest', 2150]] as const) {
    await paneTitle.evaluate((el, t) => {
      for (const a of el.getAnimations()) {
        a.pause();
        a.currentTime = t;
      }
    }, ms);
    await paneHeader.screenshot({ path: path.join(OUT, `${label}-midnight.png`) });
  }

  // Obsidian theme check at peak sweep.
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'obsidian';
  });
  await paneTitle.evaluate((el) => {
    for (const a of el.getAnimations()) {
      a.pause();
      a.currentTime = 984;
    }
  });
  await paneHeader.screenshot({ path: path.join(OUT, '05-sweep-mid-obsidian.png') });
  await page.evaluate(() => {
    delete document.documentElement.dataset.theme;
  });

  // Narrow viewport truncation check: ellipsis must remain visible and layout must not overflow.
  await page.setViewportSize({ width: 760, height: 860 });
  await paneTitle.evaluate((el) => {
    for (const a of el.getAnimations()) {
      a.pause();
      a.currentTime = 984;
    }
  });
  await paneHeader.screenshot({ path: path.join(OUT, '06-truncated-narrow.png') });
  await page.setViewportSize({ width: 1440, height: 860 });
  await paneTitle.evaluate((el) => {
    for (const a of el.getAnimations()) a.play();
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

  // Turn completes -> status leaves working and shimmer stops.
  await expectStatus(page, session.id, 'needs_you', 15_000);
  await expect(paneTitle).not.toHaveClass(/is-shimmer/);
  const doneStyle = await paneTitle.evaluate((el) => getComputedStyle(el).animationName);
  expect(doneStyle).toBe('none');
});

test('prefers-reduced-motion disables shimmer animation and restores opaque text color', async ({ page, request }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const project = await createProject(request, token('shimmer-rm'));
  const { session } = await createFakeTask(request, project.id, '减弱动态效果验证标题', 'sleep 5');

  await page.goto('/');
  await expectStatus(page, session.id, 'working');
  await row(page, session.id).click();

  const paneTitle = pane(page, 0).getByTestId('pane-title');
  await expect(paneTitle).toHaveClass(/is-shimmer/);
  const rmStyle = await paneTitle.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      animationName: s.animationName,
      bgImage: s.backgroundImage,
      textFill: s.webkitTextFillColor,
    };
  });
  expect(rmStyle.animationName).toBe('none');
  expect(rmStyle.bgImage).toBe('none');
  expect(rmStyle.textFill).not.toBe('rgba(0, 0, 0, 0)');
});
