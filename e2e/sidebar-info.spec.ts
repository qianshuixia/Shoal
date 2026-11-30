// Sidebar info: git branch chip on the project head, latest prompt under the task title.
//
// Known failure modes -> expected behaviour (pass criterion):
// 1. A git project shows no branch / a long branch name overflows the head -> chip with the middle-truncated name
//    (head 10 + … + tail 10), full name and the dirty count in its title.
// 2. A non-git project shows a chip (or an error) -> no chip.
// 3. The count goes stale after files change under the agent -> follows within the 10 s poll (the medium-hard case).
// 4. A narrow sidebar pushes the head's buttons out or cuts the project name -> at 13rem the + / remove buttons stay
//    inside the sidebar and the branch chip shrinks before the name does (ends narrower than it).
// 5. The preview shows after the task ended, or when it only repeats the title -> hidden for exited tasks and
//    for a title that equals the prompt.
// 6. A follow-up prompt typed in the terminal leaves the old preview -> replaced.
// 7. A preview row drifts the glyph / status / agent icon off the title line, or plain rows change height
//    -> plain row stays 1.875rem; glyph stays level with the title.
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createFakeTask, createProject, expectStatus, pane, removeAllTasks, row, token } from './helpers.ts';

const OUT = path.resolve('.tmp/sidebar-info');
fs.mkdirSync(OUT, { recursive: true });

test.beforeEach(async ({ request }) => removeAllTasks(request));

const BRANCH = 'feat/some-very-long-branch-name-here';
const group = (page: import('@playwright/test').Page, id: string) =>
  page.locator(`[data-testid="project-group"][data-project-id="${id}"]`);

test('git chip: branch, dirty count that follows changes, no chip outside a repo', async ({ page, request }) => {
  const name = token('git');
  const dir = path.join(OUT, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', BRANCH], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  const res = await request.post('/api/projects', { data: { name, path: dir } });
  expect(res.ok()).toBeTruthy();
  const project = await res.json();
  // Outside this checkout: the sandbox under .tmp/ sits inside the workbench's own repo, which git would report.
  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-nogit-'));
  const plain = await (await request.post('/api/projects', { data: { name: token('nogit'), path: plainDir } })).json();

  await page.goto('/');
  const chip = group(page, project.id).getByTestId('project-branch');
  await expect(chip).toContainText('feat/some-…-name-here');
  await expect(chip).not.toContainText('very-long');
  await expect(chip).toHaveAttribute('title', `分支 ${BRANCH}，1 个文件有未提交的改动`);
  await expect(chip).toHaveAttribute('data-private', '');
  await expect(group(page, project.id).getByTestId('project-dirty')).toHaveText('· 1');
  await expect(group(page, plain.id).getByTestId('project-branch')).toHaveCount(0);

  // Another file appears while the page is open: the poll picks it up.
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  await expect(group(page, project.id).getByTestId('project-dirty')).toHaveText('· 2', { timeout: 25_000 });
  await expect(chip).toHaveAttribute('title', `分支 ${BRANCH}，2 个文件有未提交的改动`);

  // Narrow sidebar with a collapsed count badge: the buttons must stay inside it.
  await createFakeTask(request, project.id, '任务', 'hello');
  await group(page, project.id).getByTestId('project-toggle').click();
  await page.evaluate(() => localStorage.setItem('wb.sideWidth', '13'));
  await page.reload();
  const side = (await page.locator('aside.sidebar').boundingBox())!;
  const remove = (await group(page, project.id).getByTestId('project-remove').boundingBox())!;
  const add = (await group(page, project.id).getByTestId('project-add-task').boundingBox())!;
  expect(remove.x + remove.width).toBeLessThanOrEqual(side.x + side.width + 0.5);
  expect(add.x + add.width).toBeLessThanOrEqual(side.x + side.width + 0.5);
  // The chip gives way first: it ends up narrower than the project name (13rem with a count badge leaves room for neither in full).
  const nameBox = (await group(page, project.id).locator('.group-name').boundingBox())!;
  const chipBox = (await group(page, project.id).getByTestId('project-branch').boundingBox())!;
  expect(chipBox.width).toBeLessThan(nameBox.width);
  await page.screenshot({ path: path.join(OUT, 'git-narrow.png'), clip: { x: side.x, y: side.y, width: side.width, height: 300 } });
  await page.evaluate(() => localStorage.removeItem('wb.sideWidth'));
});

test('git chip: long CJK project names never crush the dirty pill into a circle or overlap the task count', async ({ page, request }) => {
  const mkRepo = async (name: string, branch: string, dirtyCount: number) => {
    const dir = path.join(OUT, token('cjk'));
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', branch], { cwd: dir });
    for (let i = 0; i < dirtyCount; i++) fs.writeFileSync(path.join(dir, `f-${i}.txt`), String(i));
    const res = await request.post('/api/projects', { data: { name, path: dir } });
    expect(res.ok()).toBeTruthy();
    return (await res.json()) as { id: string };
  };

  const pWechat = await mkRepo('wechat-article-个人创作资料中心', 'main', 12);
  const pXiapost = await mkRepo('xiapost-浅水虾自媒体分发平台', 'main', 3);
  const t1 = await createFakeTask(request, pXiapost.id, '任务一', 'exit 0');
  const t2 = await createFakeTask(request, pXiapost.id, '任务二', 'exit 0');

  await page.goto('/');
  await expectStatus(page, t1.session.id, 'exited');
  await expectStatus(page, t2.session.id, 'exited');
  await group(page, pXiapost.id).getByTestId('project-toggle').click();

  for (const [widthRem, file] of [['15.75', 'git-long-cjk-default.png'], ['13', 'git-long-cjk-narrow.png']] as const) {
    await page.evaluate((w) => localStorage.setItem('wb.sideWidth', w), widthRem);
    await page.reload();
    const side = (await page.locator('aside.sidebar').boundingBox())!;
    for (const pid of [pWechat.id, pXiapost.id]) {
      const g = group(page, pid);
      const nameBox = (await g.locator('.group-name').boundingBox())!;
      const chipBox = (await g.getByTestId('project-branch').boundingBox())!;
      const dirtyBox = (await g.getByTestId('project-dirty').boundingBox())!;
      const addBox = (await g.getByTestId('project-add-task').boundingBox())!;
      // Dirty count stays strictly inside the pill border, the pill never collapses into a ~14px circle, and the project name stays readable.
      expect(nameBox.width).toBeGreaterThanOrEqual(48);
      expect(chipBox.width).toBeGreaterThanOrEqual(24);
      expect(dirtyBox.x).toBeGreaterThanOrEqual(chipBox.x - 0.5);
      expect(dirtyBox.x + dirtyBox.width).toBeLessThanOrEqual(chipBox.x + chipBox.width + 0.5);
      expect(addBox.x + addBox.width).toBeLessThanOrEqual(side.x + side.width + 0.5);
    }
    const countBox = (await group(page, pXiapost.id).locator('.group-count').boundingBox())!;
    const xiaChip = (await group(page, pXiapost.id).getByTestId('project-branch').boundingBox())!;
    expect(xiaChip.x + xiaChip.width).toBeLessThanOrEqual(countBox.x + 0.5);
    await page.screenshot({ path: path.join(OUT, file), clip: { x: side.x, y: side.y, width: side.width, height: 380 } });
  }
  await page.evaluate(() => localStorage.removeItem('wb.sideWidth'));
});

test('task preview: shows the latest prompt, follows follow-ups, hides when redundant or exited', async ({ page, request }) => {
  const project = await createProject(request, token('prev'));
  const withPrompt = await createFakeTask(request, project.id, '登录问题', 'fix the login redirect loop');
  const same = await createFakeTask(request, project.id, 'sleep 60', 'sleep 60');
  const plainTask = await createFakeTask(request, project.id, '没有需求', '');
  const gone = await createFakeTask(request, project.id, '已结束', 'exit 0');
  await page.goto('/');
  await expectStatus(page, gone.session.id, 'exited');
  await expectStatus(page, withPrompt.session.id, 'needs_you');

  const preview = (sid: string) => row(page, sid).getByTestId('task-preview');
  await expect(preview(withPrompt.session.id)).toHaveText('fix the login redirect loop');
  await expect(preview(same.session.id)).toHaveCount(0);
  await expect(preview(plainTask.session.id)).toHaveCount(0);
  await expect(preview(gone.session.id)).toHaveCount(0);

  // Layout: two-line card rows keep agent icon left of title, glyph & status aligned on the second line,
  // and preview left-aligned directly under the title.
  const plainBox = (await row(page, plainTask.session.id).boundingBox())!;
  expect(plainBox.height).toBeGreaterThanOrEqual(40);
  const prow = row(page, withPrompt.session.id);
  const prowBox = (await prow.boundingBox())!;
  expect(prowBox.height).toBeGreaterThan(plainBox.height + 8);
  const midY = async (loc: ReturnType<typeof prow.locator>) => { const b = (await loc.boundingBox())!; return b.y + b.height / 2; };
  const titleBox = (await prow.locator('.task-title').boundingBox())!;
  const agentBox = (await prow.locator('.agent-mark').boundingBox())!;
  expect(agentBox.x + agentBox.width).toBeLessThanOrEqual(titleBox.x + 1);
  const statusY = await midY(prow.getByTestId('status'));
  expect(statusY).toBeGreaterThan(titleBox.y + titleBox.height / 2);
  expect(Math.abs((await midY(prow.getByTestId('row-glyph'))) - statusY)).toBeLessThan(2);
  expect(Math.abs((await preview(withPrompt.session.id).boundingBox())!.x - titleBox.x)).toBeLessThan(1.5);

  // Opening the row (in-pane colour, swatch) keeps the preview aligned with the title.
  await prow.click();
  await expect(prow).toHaveClass(/in-pane/);
  const tx2 = (await prow.locator('.task-title').boundingBox())!.x;
  expect(Math.abs((await preview(withPrompt.session.id).boundingBox())!.x - tx2)).toBeLessThan(1.5);
  await page.locator('aside.sidebar').screenshot({ path: path.join(OUT, 'preview.png') });

  // A follow-up typed into the terminal replaces the preview; slash commands and system XML notifications do not.
  await pane(page, 0).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('/status\r');
  await page.keyboard.type('now add a regression test\r');
  await expect(preview(withPrompt.session.id)).toHaveText('now add a regression test');
  await page.keyboard.type('<task-notification><task-id>abc</task-id></task-notification>\r');
  await expect(preview(withPrompt.session.id)).toHaveText('now add a regression test');

  // Approving a task collapses it back to a clean single line.
  expect((await request.post(`/api/tasks/${withPrompt.task.id}/approve`, { data: {} })).ok()).toBeTruthy();
  await expect(row(page, withPrompt.session.id)).toHaveAttribute('data-phase', 'approved');
  await expect(preview(withPrompt.session.id)).toHaveCount(0);

  // Ending the task hides the preview; the data stays on the task.
  await page.keyboard.type('exit 0\r');
  await expectStatus(page, withPrompt.session.id, 'exited');
  await expect(preview(withPrompt.session.id)).toHaveCount(0);
  await page.locator('aside.sidebar').screenshot({ path: path.join(OUT, 'preview-exited.png') });
});

test('project cards: Files & Diff row with +/- stats, pin ordering, sidebar collapse, dual themes, and non-wrapping inspector tabs', async ({ page, request }) => {
  const visualOut = path.resolve('.tmp/ui-redesign');
  fs.mkdirSync(visualOut, { recursive: true });
  await page.setViewportSize({ width: 1480, height: 900 });

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-card-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-card-b-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dirA });
  execFileSync('git', ['config', 'user.email', 't@e'], { cwd: dirA });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dirA });
  fs.writeFileSync(path.join(dirA, 'app.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
  execFileSync('git', ['add', '.'], { cwd: dirA });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dirA });
  // Create tracked modification (+2 -1) and an untracked file.
  fs.writeFileSync(path.join(dirA, 'app.ts'), 'const a = 1;\nconst b = 20;\nconst d = 4;\nconst c = 3;\n');
  fs.writeFileSync(path.join(dirA, 'notes.md'), '# hello\n');

  const pA = await (await request.post('/api/projects', { data: { name: 'alpha-repo', path: dirA } })).json();
  const pB = await (await request.post('/api/projects', { data: { name: 'beta-clean', path: dirB } })).json();
  const t1 = await createFakeTask(request, pA.id, '重构侧边栏项目卡片与顶栏胶囊', 'sleep 30');
  const t2 = await createFakeTask(request, pA.id, '顶部下拉数据面板重新设计', '');
  const t3 = await createFakeTask(request, pB.id, '审查 md 编辑器', 'hello');

  await page.goto('/');
  await expectStatus(page, t1.session.id, 'working');
  await expectStatus(page, t2.session.id, 'idle');
  await expect(row(page, t3.session.id)).toHaveAttribute('data-phase', 'review');

  // Feed quota so top capsule renders model + quota countdown cleanly.
  await row(page, t2.session.id).click();
  await pane(page, 0).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('limits 22 14\r');
  await expect(page.locator('[data-testid="quota"][data-agent="fake"]')).toBeVisible();

  // 1. Files & Diff row shows +/- line stats & dirty badge; clicking opens Inspector on Changes tab with non-wrapping tabs.
  const gA = group(page, pA.id);
  const filesRow = gA.getByTestId('project-files-row');
  await expect(filesRow).toContainText('Files & Diff');
  await expect(gA.getByTestId('project-files-dirty')).toHaveText('2');
  await expect(gA.getByTestId('project-diff-stat')).toContainText('+2');
  await expect(gA.getByTestId('project-diff-stat')).toContainText('-1');

  await page.screenshot({ path: path.join(visualOut, '01-midnight-work.png') });

  await filesRow.click();
  const insp = page.getByTestId('inspector');
  await expect(insp).toBeVisible();
  await expect(insp.getByTestId('insp-tab-changes')).toHaveAttribute('aria-selected', 'true');
  await expect(insp.getByTestId('change-entry')).toHaveCount(2);
  // Opening Inspector's changes API must preserve the sidebar's +/- line totals instead of wiping them.
  await expect(gA.getByTestId('project-diff-stat')).toContainText('+2');
  await expect(gA.getByTestId('project-diff-stat')).toContainText('-1');
  // Inspector tabs stay single-line (height < 30px, never wrapped into two vertical rows).
  for (const tid of ['insp-tab-overview', 'insp-tab-changes', 'insp-tab-files']) {
    const box = (await insp.getByTestId(tid).boundingBox())!;
    expect(box.height).toBeLessThan(30);
  }
  await page.screenshot({ path: path.join(visualOut, '02-midnight-inspect.png') });

  // Switch back to single-pane for pin, theme, and sidebar-collapse checks.
  await page.getByTestId('layout-1').click();

  // 2. Pinning beta-clean floats it above alpha-repo and persists across reload.
  await group(page, pB.id).getByTestId('project-pin').click();
  await expect(group(page, pB.id)).toHaveAttribute('data-pinned', 'true');
  const orderAfterPin = await page.getByTestId('project-group').evaluateAll((els) => els.map((e) => e.getAttribute('data-project-id')));
  expect(orderAfterPin[0]).toBe(pB.id);
  await page.reload();
  await expect(group(page, pB.id)).toHaveAttribute('data-pinned', 'true');
  const orderAfterReload = await page.getByTestId('project-group').evaluateAll((els) => els.map((e) => e.getAttribute('data-project-id')));
  expect(orderAfterReload[0]).toBe(pB.id);

  // 3. Theme toggle switches Midnight (default) <-> Obsidian and updates documentElement dataset.
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme ?? 'midnight')).toBe('midnight');
  await page.getByTestId('theme-toggle').click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('obsidian');
  await page.screenshot({ path: path.join(visualOut, '03-obsidian-work.png') });
  await page.getByTestId('theme-toggle').click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme ?? 'midnight')).toBe('midnight');

  // 4. Sidebar collapse hides aside cleanly and restores on second click.
  await page.getByTestId('sidebar-toggle').click();
  await expect(page.locator('aside.sidebar')).toBeHidden();
  await page.screenshot({ path: path.join(visualOut, '04-sidebar-collapsed.png') });
  await page.getByTestId('sidebar-toggle').click();
  await expect(page.locator('aside.sidebar')).toBeVisible();

  // 5. Minimum supported desktop width (800px) with default 17rem sidebar: topbar controls and Inspector close button stay inside viewport.
  await page.setViewportSize({ width: 800, height: 600 });
  await page.evaluate(() => localStorage.removeItem('wb.sideWidth'));
  await page.reload();
  const layoutInsp = page.getByTestId('layout-inspect');
  const layoutInspBox = (await layoutInsp.boundingBox())!;
  expect(layoutInspBox.x + layoutInspBox.width).toBeLessThanOrEqual(800.5);
  await layoutInsp.click();
  const closeBtn = page.getByTestId('inspector').getByTestId('insp-close');
  const closeBox = (await closeBtn.boundingBox())!;
  expect(closeBox.x + closeBox.width).toBeLessThanOrEqual(800.5);
  await closeBtn.click();
  await expect(page.getByTestId('inspector')).toHaveCount(0);

  // Reset persisted localStorage flags so sibling specs start clean.
  await page.evaluate(() => {
    localStorage.removeItem('wb.pinnedProjects');
    localStorage.removeItem('wb.sideCollapsed');
    localStorage.removeItem('wb.sideWidth');
    localStorage.removeItem('wb.theme');
  });
});
