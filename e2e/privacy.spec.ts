// Privacy mode (lightweight project-only default + full redaction mode) and project rename.
//
// Known failure modes -> expected behaviour (pass criterion):
// 1. Lightweight privacy (default) blurs unrelated content -> protected project names/paths blur while task titles,
//    pane titles, and git branches stay crisp and readable.
// 2. Per-project public exemption fails -> marking a project public keeps its name/path clear in lightweight mode,
//    while still blurring other protected projects; switching to full mode masks everything except branches/models.
// 3. State or mode is lost on reload -> privacy on/off, selected mode, and project privacyPublic survive reload.
// 4. Project rename does not work or leaks / fails to persist -> renaming via hover pencil button and context menu
//    updates sidebar and pane header immediately and survives reload.
// 5. Renaming a task in full privacy mode is blind -> the rename input clears on focus and re-blurs on save.
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Locator, type Page } from '@playwright/test';
import type { UsageReport, UsageRow } from '../shared/protocol.ts';
import { createFakeTask, createProject, pane, removeAllTasks, row, token } from './helpers.ts';

const SHOT_DIR = path.resolve('.tmp/privacy-rename-verify');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const filterOf = (l: Locator) => l.evaluate((el) => getComputedStyle(el).filter);
const expectBlur = async (l: Locator) => expect.poll(() => filterOf(l)).toContain('blur');
const expectClear = async (l: Locator) => expect.poll(() => filterOf(l)).toBe('none');

const counts = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1 };
const usageRow = (key: string, label: string, extra: Partial<UsageRow> = {}): UsageRow => ({ key, label, ...counts, ...extra });

test.describe.configure({ mode: 'serial' });
test.beforeEach(async ({ request }) => removeAllTasks(request));

async function mockUsage(page: Page, projectId: string, projectName: string, taskTitle: string) {
  const report: UsageReport = {
    from: null, to: null, since: null, scannedAt: Date.now(), total: counts,
    byVendor: [], byModel: [],
    byAgent: [usageRow('claude', 'Claude Code')],
    byTask: [usageRow('t1', taskTitle, { project: projectName, projectId })],
    byProject: [usageRow(projectId, projectName)],
    hours: [],
  };
  await page.route('**/api/usage*', (route) => route.fulfill({ json: report }));
}

test('lightweight privacy blurs only protected project names/paths, supports per-project public exemption and full mode, and survives reload', async ({ page, request }) => {
  const secretProj = await createProject(request, token('secret-proj'));
  const publicProj = await createProject(request, token('public-proj'));
  const title = token('增长任务标题');
  const { task, session } = await createFakeTask(request, secretProj.id, title);
  await mockUsage(page, secretProj.id, secretProj.name, title);
  await page.goto('/');
  await row(page, session.id).click();

  const secretGroup = page.locator('.group-name').filter({ hasText: secretProj.name });
  const secretGroupEl = page.getByTestId('project-group').filter({ has: secretGroup });
  const publicGroup = page.locator('.group-name').filter({ hasText: publicProj.name });
  const publicGroupEl = page.getByTestId('project-group').filter({ has: publicGroup });
  const rowTitle = row(page, session.id).locator('.task-title');
  const paneProject = pane(page, 0).getByTestId('pane-project');
  const paneTitle = pane(page, 0).getByTestId('pane-title');
  const toggle = page.getByTestId('privacy-toggle');

  // Off by default: everything is clear and tooltips are present.
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  for (const l of [secretGroup, publicGroup, rowTitle, paneProject, paneTitle]) await expectClear(l);
  await expect(secretGroupEl.getByTestId('project-toggle')).toHaveAttribute('title', secretProj.path);
  await expect(paneProject).toHaveAttribute('title', secretProj.path);

  // 1. Default click turns on lightweight privacy: project names & paths blur, task titles stay clear.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.app')).toHaveClass(/privacy-projects/);
  await expectBlur(secretGroup);
  await expectBlur(publicGroup);
  await expectBlur(paneProject);
  await expectClear(rowTitle);
  await expectClear(paneTitle);
  await expect(secretGroupEl.getByTestId('project-toggle')).not.toHaveAttribute('title', /.+/);
  await expect(secretGroupEl.getByTestId('project-add-task')).not.toHaveAttribute('title', /.+/);
  await expect(paneProject).not.toHaveAttribute('title', /.+/);
  // Non-project tooltips stay usable in lightweight mode.
  await expect(rowTitle).toHaveAttribute('title', /双击改名/);
  await expect(paneTitle).toHaveAttribute('title', /双击改名/);

  // 2. Mark publicProj as publicly visible via topbar privacy popover: only secretProj stays blurred.
  await page.getByTestId('privacy-menu-btn').click();
  await expect(page.getByTestId('privacy-popover')).toBeVisible();
  await page.getByTestId(`privacy-project-toggle-${publicProj.id}`).click();
  await expectClear(publicGroup);
  await expectBlur(secretGroup);
  await expect(publicGroupEl.getByTestId('project-toggle')).toHaveAttribute('title', publicProj.path);
  await page.screenshot({ path: path.join(SHOT_DIR, '01-privacy-popover-mixed.png') });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('privacy-popover')).toHaveCount(0);
  await page.screenshot({ path: path.join(SHOT_DIR, '02-lightweight-privacy.png') });

  // Git branch chip is never blurred in either lightweight or full mode.
  const branchChip = secretGroupEl.getByTestId('project-branch');
  if (await branchChip.count()) await expectClear(branchChip);

  // Stats in lightweight mode: protected project blurred, task title clear, agent clear.
  await page.getByTestId('tab-stats').click();
  await page.getByTestId('group-byTask').click();
  const labelOf = (name: string) => page.getByTestId('usage-row').locator('.row-label').filter({ hasText: name });
  await expectClear(labelOf(title));
  await expectBlur(page.getByTestId('usage-row').locator('.row-sub').filter({ hasText: secretProj.name }));
  await page.getByTestId('group-byProject').click();
  await expectBlur(labelOf(secretProj.name));
  await expect(labelOf(secretProj.name)).not.toHaveAttribute('title', /.+/);
  await page.getByTestId('group-byAgent').click();
  await expectClear(labelOf('Claude'));
  await page.getByTestId('tab-work').click();

  // Reload preserves lightweight privacy + per-project public exemption.
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.app')).toHaveClass(/privacy-projects/);
  await expectBlur(secretGroup);
  await expectClear(publicGroup);
  await expectClear(rowTitle);

  // 3. Switch to full privacy mode: even publicProj and task titles blur, and tooltips hide.
  await page.getByTestId('privacy-menu-btn').click();
  await page.getByTestId('privacy-mode-full').click();
  await page.keyboard.press('Escape');
  await expect(page.locator('.app')).toHaveClass(/privacy-full/);
  await expect(toggle).toHaveText('隐私·全');
  for (const l of [secretGroup, publicGroup, rowTitle, paneProject, paneTitle]) await expectBlur(l);
  if (await branchChip.count()) await expectClear(branchChip);
  await page.screenshot({ path: path.join(SHOT_DIR, '03-full-privacy.png') });
  await expect(rowTitle).not.toHaveAttribute('title', /.+/);
  await expect(paneTitle).not.toHaveAttribute('title', /.+/);

  // Reload preserves full mode.
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.app')).toHaveClass(/privacy-full/);
  await expectBlur(rowTitle);
  await expectBlur(publicGroup);

  // Stats in full mode: task titles also blur.
  await page.getByTestId('tab-stats').click();
  await page.getByTestId('group-byTask').click();
  await expectBlur(labelOf(title));
  await expect(labelOf(title)).not.toHaveAttribute('title', /.+/);
  await page.getByTestId('tab-work').click();

  // Turn off: everything clears and tooltips return.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  for (const l of [secretGroup, publicGroup, rowTitle, paneProject, paneTitle]) await expectClear(l);
  await expect(secretGroupEl.getByTestId('project-toggle')).toHaveAttribute('title', secretProj.path);

  await request.delete(`/api/projects/${secretProj.id}`);
  await request.delete(`/api/projects/${publicProj.id}`);
});

test('project rename works via context menu and hover button, and persists across reload', async ({ page, request }) => {
  const project = await createProject(request, token('orig-proj'));
  const { session } = await createFakeTask(request, project.id, token('任务A'));
  await page.goto('/');
  await row(page, session.id).click();

  const groupEl = page.getByTestId('project-group').filter({ hasText: project.name });
  const paneProject = pane(page, 0).getByTestId('pane-project');

  // Rename via context menu.
  const firstRenamed = token('改名后项目1');
  await groupEl.locator('.group-head').click({ button: 'right' });
  await page.screenshot({ path: path.join(SHOT_DIR, '04-project-context-menu.png') });
  await page.getByTestId('ctx-project-rename').click();
  const promptInput = page.getByTestId('name-prompt-input');
  await expect(promptInput).toBeFocused();
  await promptInput.fill(firstRenamed);
  await page.getByTestId('name-prompt-submit').click();
  await expect(page.locator('.group-name').filter({ hasText: firstRenamed })).toBeVisible();
  await expect(paneProject).toContainText(firstRenamed);

  // Rename again via hover pencil button.
  const secondRenamed = token('最终项目名');
  const updatedGroup = page.getByTestId('project-group').filter({ hasText: firstRenamed });
  await updatedGroup.locator('.group-head').hover();
  await updatedGroup.getByTestId('project-rename').click();
  await expect(page.getByTestId('name-prompt-input')).toBeFocused();
  await page.getByTestId('name-prompt-input').fill(secondRenamed);
  await page.getByTestId('name-prompt-submit').click();
  await expect(page.locator('.group-name').filter({ hasText: secondRenamed })).toBeVisible();
  await expect(paneProject).toContainText(secondRenamed);

  // Survives page reload.
  await page.reload();
  await expect(page.locator('.group-name').filter({ hasText: secondRenamed })).toBeVisible();

  await request.delete(`/api/projects/${project.id}`);
});

test('renaming tasks in full privacy mode and filling project dialog: focused input clears, blurred when unfocused', async ({ page, request }) => {
  const project = await createProject(request, token('priv'));
  const { task, session } = await createFakeTask(request, project.id, token('改名前'));
  await page.goto('/');
  await page.getByTestId('privacy-menu-btn').click();
  await page.getByTestId('privacy-mode-full').click();
  await page.keyboard.press('Escape');

  const rowTitle = row(page, session.id).locator('.task-title');
  await expectBlur(rowTitle);

  await rowTitle.dblclick();
  const input = page.getByTestId('title-input');
  await expect(input).toBeFocused();
  await expectClear(input);
  const next = token('改名后');
  await input.fill(next);
  await input.press('Enter');
  await expect(page.getByTestId('title-input')).toHaveCount(0);
  await expect(rowTitle).toHaveText(next);
  await expectBlur(rowTitle);
  await expect(rowTitle).not.toHaveAttribute('title', /.+/);

  // Dialog fields: project name / path inputs blur in lightweight mode too when not focused, clear when focused.
  await page.getByTestId('privacy-menu-btn').click();
  await page.getByTestId('privacy-mode-projects').click();
  await page.keyboard.press('Escape');

  await page.getByTestId('new-project-btn').click();
  const name = page.getByTestId('project-name');
  const pathInput = page.getByTestId('project-path');
  await name.fill('abc');
  await pathInput.fill('G:\\secret');
  await expectBlur(name);
  await expectClear(pathInput);
  await request.delete(`/api/projects/${project.id}`);
});
