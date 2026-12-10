// Sidebar scanning and keyboard: state glyph, swatch only for rows in a pane, 活跃/全部 filter, Alt+K task search, Alt+1/2 pane focus.
//
// Known failure modes -> expected behaviour (pass criterion):
// 1. State only readable from the status text -> every row has a glyph; working / idle differ.
// 2. Every row carries a task color -> only the row shown in a pane has the swatch.
// 3. Completed/exited noise piles up -> 活跃 shows only live active & unapproved tasks, hides approved/exited/archived/empty projects & history footers, survives reload, and shows an empty state with one-click fallback to 全部.
// 4. Search steals or loses focus -> Alt+K opens, typing filters, Enter opens the task in the focused pane, Esc closes.
// 5. Pane focus needs the mouse in dual layout -> Alt+2 / Alt+1 move the focused pane.
import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeTask, createProject, expectStatus, pane, removeAllTasks, row, state, token } from './helpers.ts';

const OUT = path.resolve('.tmp/sidebar-ux');
fs.mkdirSync(OUT, { recursive: true });
const group = (page: Page, id: string) => page.locator(`[data-testid="project-group"][data-project-id="${id}"]`);

test.beforeEach(async ({ request }) => removeAllTasks(request));

const glyph = (page: Page, sessionId: string) => row(page, sessionId).getByTestId('row-glyph');

test('row glyph reflects state; the swatch is only on the row shown in a pane', async ({ page, request }) => {
  const project = await createProject(request, token('ux'));
  const busy = await createFakeTask(request, project.id, 'busy', 'sleep 30');
  const calm = await createFakeTask(request, project.id, 'calm', '');
  await page.goto('/');
  await expectStatus(page, busy.session.id, 'working');
  await expectStatus(page, calm.session.id, 'idle');
  await expect(glyph(page, busy.session.id)).toHaveAttribute('data-glyph', 'working');
  await expect(glyph(page, calm.session.id)).toHaveAttribute('data-glyph', 'idle');

  await row(page, calm.session.id).click();
  await expect(pane(page, 0)).toHaveAttribute('data-session-id', calm.session.id);
  await expect(row(page, calm.session.id).getByTestId('task-swatch')).toHaveCount(1);
  await expect(row(page, busy.session.id).getByTestId('task-swatch')).toHaveCount(0);
  // The full-color agent icon sits on the left of the two-line task row, ahead of the title.
  const calmRow = row(page, calm.session.id);
  await expect(calmRow.locator('.agent-mark').getByTestId('agent-icon')).toHaveCount(1);
  const iconBox = (await calmRow.locator('.agent-mark').boundingBox())!;
  const titleBox = (await calmRow.locator('.task-title').boundingBox())!;
  expect(iconBox.x + iconBox.width).toBeLessThanOrEqual(titleBox.x + 1);
});

test('活跃 shows only live active and unapproved tasks, hides approved/exited/archived/empty projects, survives reload, and reacts live to approve/follow-up', async ({ page, request }) => {
  const projectA = await createProject(request, token('fltA'));
  const projectB = await createProject(request, token('fltB'));
  const workingA = await createFakeTask(request, projectA.id, 'working-a', 'sleep 30');
  const idleA = await createFakeTask(request, projectA.id, 'idle-a', '');
  const reviewLiveA = await createFakeTask(request, projectA.id, 'review-live-a', 'finish-live');
  const reviewExitedA = await createFakeTask(request, projectA.id, 'review-exited-a', 'finish-exited');
  const approvedLiveA = await createFakeTask(request, projectA.id, 'approved-live-a', 'already-done');
  const deadA = await createFakeTask(request, projectA.id, 'dead-a', 'exit 0');
  const archivedA = await createFakeTask(request, projectA.id, 'archived-a', 'exit 0');
  const approvedLiveB = await createFakeTask(request, projectB.id, 'approved-live-b', 'done-in-b');
  const deadB = await createFakeTask(request, projectB.id, 'dead-b', 'exit 0');

  await page.goto('/');
  await expect(page.getByTestId('filter-all')).toHaveAttribute('aria-checked', 'true');
  await expectStatus(page, workingA.session.id, 'working');
  await expectStatus(page, idleA.session.id, 'idle');
  await expect(row(page, reviewLiveA.session.id)).toHaveAttribute('data-phase', 'review');
  await expect(row(page, reviewExitedA.session.id)).toHaveAttribute('data-phase', 'review');
  await expect(row(page, approvedLiveA.session.id)).toHaveAttribute('data-phase', 'review');
  await expect(row(page, approvedLiveB.session.id)).toHaveAttribute('data-phase', 'review');
  await expectStatus(page, deadA.session.id, 'exited');
  await expectStatus(page, archivedA.session.id, 'exited');
  await expectStatus(page, deadB.session.id, 'exited');

  // Exit reviewExitedA while keeping it unapproved (phase === 'review').
  await row(page, reviewExitedA.session.id).click();
  await page.keyboard.type('exit 0\r');
  await expectStatus(page, reviewExitedA.session.id, 'exited');
  await expect(row(page, reviewExitedA.session.id)).toHaveAttribute('data-phase', 'review');

  // Approve approvedLiveA and approvedLiveB (keeping their sessions live) and archive archivedA.
  expect((await request.post(`/api/tasks/${approvedLiveA.task.id}/approve`, { data: {} })).ok()).toBeTruthy();
  expect((await request.post(`/api/tasks/${approvedLiveB.task.id}/approve`, { data: {} })).ok()).toBeTruthy();
  expect((await request.post(`/api/tasks/${archivedA.task.id}/archive`, { data: {} })).ok()).toBeTruthy();
  await expect(row(page, approvedLiveA.session.id)).toHaveAttribute('data-phase', 'approved');
  await expect(row(page, approvedLiveB.session.id)).toHaveAttribute('data-phase', 'approved');
  await expect(page.getByTestId('archived-toggle')).toBeVisible();

  // Switch to 活跃: keep live active (working/idle) + unapproved review (live & exited); hide everything else.
  await page.getByTestId('filter-active').click();
  await expect(page.getByTestId('filter-active')).toHaveAttribute('aria-checked', 'true');
  await expect(row(page, workingA.session.id)).toHaveCount(1);
  await expect(row(page, idleA.session.id)).toHaveCount(1);
  await expect(row(page, reviewLiveA.session.id)).toHaveCount(1);
  await expect(row(page, reviewExitedA.session.id)).toHaveCount(1);
  await expect(row(page, approvedLiveA.session.id)).toHaveCount(0);
  await expect(row(page, deadA.session.id)).toHaveCount(0);
  await expect(row(page, archivedA.session.id)).toHaveCount(0);
  await expect(group(page, projectA.id).getByTestId('group-foot')).toHaveCount(0);
  await expect(group(page, projectB.id)).toHaveCount(0);
  await expect(page.getByTestId('archive-section')).toHaveCount(0);
  await page.locator('aside.sidebar').screenshot({ path: path.join(OUT, 'active-focused.png') });

  // Choice and focused visibility survive reload.
  await page.reload();
  await expect(page.getByTestId('filter-active')).toHaveAttribute('aria-checked', 'true');
  await expect(row(page, workingA.session.id)).toHaveCount(1);
  await expect(row(page, reviewExitedA.session.id)).toHaveCount(1);
  await expect(row(page, approvedLiveA.session.id)).toHaveCount(0);
  await expect(group(page, projectB.id)).toHaveCount(0);
  await expect(page.getByTestId('archive-section')).toHaveCount(0);

  // Approving reviewLiveA removes it from 活跃 immediately while keeping its pane open; a follow-up brings it back.
  await row(page, reviewLiveA.session.id).click();
  await expect(pane(page, 0)).toHaveAttribute('data-session-id', reviewLiveA.session.id);
  await pane(page, 0).getByTestId('review-approve').click();
  await expect(row(page, reviewLiveA.session.id)).toHaveCount(0);
  await expect(pane(page, 0)).toHaveAttribute('data-session-id', reviewLiveA.session.id);
  await pane(page, 0).locator('.xterm').click();
  await page.keyboard.type('follow up\r');
  await expect(row(page, reviewLiveA.session.id)).toHaveCount(1);

  // Switching back to 全部 restores approved tasks, empty/stopped projects, and the Archive section.
  await page.getByTestId('filter-all').click();
  await expect(row(page, approvedLiveA.session.id)).toHaveCount(1);
  await expect(group(page, projectB.id)).toHaveCount(1);
  await expect(page.getByTestId('archive-section')).toHaveCount(1);
});

test('活跃 shows empty state with one-click fallback when no active or unapproved tasks remain', async ({ page, request }) => {
  const project = await createProject(request, token('emptyAct'));
  const done = await createFakeTask(request, project.id, 'done-live', 'done-once');
  const dead = await createFakeTask(request, project.id, 'dead-only', 'exit 0');

  await page.goto('/');
  await expect(row(page, done.session.id)).toHaveAttribute('data-phase', 'review');
  await expectStatus(page, dead.session.id, 'exited');
  expect((await request.post(`/api/tasks/${done.task.id}/approve`, { data: {} })).ok()).toBeTruthy();
  await expect(row(page, done.session.id)).toHaveAttribute('data-phase', 'approved');

  await page.getByTestId('filter-active').click();
  await expect(page.getByTestId('project-group')).toHaveCount(0);
  await expect(page.getByTestId('side-active-empty')).toBeVisible();
  await page.locator('aside.sidebar').screenshot({ path: path.join(OUT, 'active-empty.png') });

  await page.getByTestId('side-show-all').click();
  await expect(page.getByTestId('filter-all')).toHaveAttribute('aria-checked', 'true');
  await expect(group(page, project.id)).toHaveCount(1);
  await expect(row(page, done.session.id)).toHaveCount(1);
});

test('全部 folds stopped tasks past the latest 2 and archives only non-review stopped tasks in one click', async ({ page, request }) => {
  const project = await createProject(request, token('fold'));
  const stoppedList: Awaited<ReturnType<typeof createFakeTask>>[] = [];
  for (let i = 1; i <= 5; i++) {
    const t = await createFakeTask(request, project.id, `旧会话-${i}`, 'exit 0');
    stoppedList.push(t);
  }
  const reviewTask = await createFakeTask(request, project.id, '待验收会话', 'hello');
  const liveTask = await createFakeTask(request, project.id, '正在工作会话', 'sleep 30');

  // Wait via API for all 5 short-lived sessions to exit (3 of them are folded out of the DOM by default).
  await expect
    .poll(async () => {
      const snap = await state(request);
      return stoppedList.every((s) => snap.sessions.find((x) => x.id === s.session.id)?.status === 'exited');
    })
    .toBe(true);

  await page.goto('/');
  await expect(page.getByTestId('filter-all')).toHaveAttribute('aria-checked', 'true');
  await expectStatus(page, liveTask.session.id, 'working');
  await expectStatus(page, reviewTask.session.id, 'needs_you');
  // Exit the review task's session while keeping its phase === 'review' (must stay visible and protected from bulk tidy).
  await row(page, reviewTask.session.id).click();
  await page.keyboard.type('exit 0\r');
  await expectStatus(page, reviewTask.session.id, 'exited');
  await expect(row(page, reviewTask.session.id)).toHaveAttribute('data-phase', 'review');
  // Move focus back to the live working session so no older stopped task is held open in the pane.
  await row(page, liveTask.session.id).click();

  const g = group(page, project.id);
  // Visible: liveTask + reviewTask + latest 2 stopped = 4 rows; oldest 3 stopped are folded.
  await expect(g.getByTestId('task-row')).toHaveCount(4);
  await expect(g.getByTestId('group-hidden')).toHaveText('展开其余 3 个已退出');
  await expect(g.getByTestId('group-archive-stopped')).toHaveText('归档已退出 (5)');
  await page.locator('aside.sidebar').screenshot({ path: path.join(OUT, 'progressive-fold.png') });

  // Local expand & collapse back.
  await g.getByTestId('group-hidden').click();
  await expect(g.getByTestId('task-row')).toHaveCount(7);
  await g.getByTestId('group-collapse-stopped').click();
  await expect(g.getByTestId('task-row')).toHaveCount(4);

  // One-click bulk archive moves all 5 non-review stopped tasks to 已归档 while preserving liveTask and reviewTask.
  await g.getByTestId('group-archive-stopped').click();
  await expect(g.getByTestId('task-row')).toHaveCount(2);
  await expect(row(page, liveTask.session.id)).toHaveCount(1);
  await expect(row(page, reviewTask.session.id)).toHaveCount(1);
  await expect(g.getByTestId('group-foot')).toHaveCount(0);
  await expect(page.getByTestId('archived-toggle')).toHaveText(/已归档\s*5/);
  await page.locator('aside.sidebar').screenshot({ path: path.join(OUT, 'after-bulk-tidy.png') });
});

test('Alt+K searches tasks: filter, Enter opens in the focused pane, Esc closes', async ({ page, request }) => {
  const project = await createProject(request, token('srch'));
  const needle = token('needle');
  const target = await createFakeTask(request, project.id, `alpha-${needle}`, '');
  const other = await createFakeTask(request, project.id, 'beta-other', '');
  await page.goto('/');
  await expectStatus(page, target.session.id, 'idle');
  await row(page, other.session.id).click();
  await expect(pane(page, 0)).toHaveAttribute('data-session-id', other.session.id);

  await page.keyboard.press('Alt+KeyK');
  const input = page.getByTestId('task-search-input');
  await expect(input).toBeFocused();
  await expect(page.getByTestId('task-search-item')).toHaveCount(2);
  await input.fill(needle.toUpperCase());
  await expect(page.getByTestId('task-search-item')).toHaveCount(1);
  await expect(page.getByTestId('task-search-item')).toHaveAttribute('data-session-id', target.session.id);
  await page.keyboard.press('Enter');
  await expect(input).toHaveCount(0);
  await expect(pane(page, 0)).toHaveAttribute('data-session-id', target.session.id);

  await page.keyboard.press('Alt+KeyK');
  await expect(input).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(input).toHaveCount(0);

  // The sidebar button opens it too; no match shows no items.
  await page.getByTestId('search-btn').click();
  await input.fill('no-such-task-anywhere');
  await expect(page.getByTestId('task-search-item')).toHaveCount(0);
  await page.keyboard.press('Escape');
});

test('Alt+K task search matches prompt content, multi-term cross-field, Chinese abbreviations, and scopes', async ({ page, request }) => {
  const visualDir = path.resolve('.tmp/task-search-mobile');
  fs.mkdirSync(visualDir, { recursive: true });
  const project = await createProject(request, token('srchplus'));
  const rich = await createFakeTask(
    request,
    project.id,
    '优化手机端任务搜索体验',
    '排查 Cloudflare Turnstile 验证超时与重试退避',
  );
  const arch = await createFakeTask(request, project.id, '历史归档登录任务', '旧版 OAuth 回调排查');
  await expect.poll(async () => (await state(request)).tasks.find((t) => t.id === arch.task.id)?.phase, { timeout: 15_000 }).toBe('review');
  const archRes = await request.post(`/api/tasks/${arch.task.id}/archive`, { data: {} });
  expect(archRes.ok()).toBeTruthy();

  await page.goto('/');
  await expect(row(page, rich.session.id)).toBeVisible({ timeout: 15_000 });

  await page.keyboard.press('Alt+KeyK');
  const input = page.getByTestId('task-search-input');

  // 1. Prompt body match shows snippet
  await input.fill('Turnstile');
  await expect(page.getByTestId('task-search-item')).toHaveCount(1);
  await expect(page.getByTestId('task-search-item').first()).toHaveAttribute('data-task-id', rich.task.id);
  await page.screenshot({ path: path.join(visualDir, '05-desktop-task-search-prompt.png') });

  // 2. Chinese abbreviation match ("手机搜索" -> "优化手机端任务搜索体验")
  await input.fill('手机搜索');
  await expect(page.getByTestId('task-search-item')).toHaveCount(1);
  await expect(page.getByTestId('task-search-item').first()).toHaveAttribute('data-task-id', rich.task.id);

  // 3. Cross-field multi-term (project name + prompt keyword)
  await input.fill(`${project.name} OAuth`);
  await expect(page.getByTestId('task-search-item')).toHaveCount(1);
  await expect(page.getByTestId('task-search-item').first()).toHaveAttribute('data-task-id', arch.task.id);

  // 4. Scope tabs filter active vs archived
  await page.getByTestId('task-search-clear').click();
  await page.getByTestId('task-search-scope-archived').click();
  await expect(page.getByTestId('task-search-item')).toHaveCount(1);
  await expect(page.getByTestId('task-search-item').first()).toHaveAttribute('data-task-id', arch.task.id);
  await page.keyboard.press('Escape');
});

test('Alt+K search filters/sort, nativeSessionId search, and copy session ID across search, sidebar, context menu, and pane header', async ({ page, request }) => {
  const visualDir = path.resolve('.tmp/search-session-id-e2e');
  fs.mkdirSync(visualDir, { recursive: true });

  // Intercept navigator.clipboard.writeText to assert exact copied values deterministically in headless Chromium.
  await page.addInitScript(() => {
    (window as unknown as { __copiedTexts: string[] }).__copiedTexts = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedTexts: string[] }).__copiedTexts.push(text);
        },
      },
    });
  });

  const projA = await createProject(request, token('bobo'));
  const projB = await createProject(request, token('other'));
  const mainA = await createFakeTask(request, projA.id, '排查实名认证回调问题', 'hello from project A');
  const mainB = await createFakeTask(request, projB.id, '修复支付回调超时', 'hello from project B');

  await expect.poll(async () => (await state(request)).sessions.find((s) => s.id === mainA.session.id)?.nativeSessionId, { timeout: 15_000 }).toBeTruthy();
  await expect.poll(async () => (await state(request)).sessions.find((s) => s.id === mainB.session.id)?.nativeSessionId, { timeout: 15_000 }).toBeTruthy();
  const snap = await state(request);
  const nativeA = snap.sessions.find((s) => s.id === mainA.session.id)!.nativeSessionId!;
  const nativeB = snap.sessions.find((s) => s.id === mainB.session.id)!.nativeSessionId!;

  // Create a delegated review child under mainA so kind filter can distinguish main vs delegated tasks.
  const revRes = await request.post(`/api/tasks/${mainA.task.id}/review`, { data: { agent: 'fake', note: '审查回调幂等性' } });
  expect(revRes.ok()).toBeTruthy();
  const child = (await revRes.json()) as { task: { id: string }; session: { id: string } };

  await page.goto('/');
  await expect(row(page, mainA.session.id)).toBeVisible({ timeout: 15_000 });
  await row(page, mainA.session.id).click();
  await expect(pane(page, 0)).toHaveAttribute('data-session-id', mainA.session.id);

  const readCopied = () => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts);

  // 1. Pane header one-click copy session ID (prefers nativeSessionId)
  const paneCopy = page.getByTestId('pane-copy-session-id');
  await expect(paneCopy).toBeVisible();
  await expect(paneCopy).toHaveAttribute('data-session-id-value', nativeA);
  await paneCopy.click();
  await expect.poll(readCopied).toEqual([nativeA]);
  await expect(page.getByTestId('notice')).toContainText('已复制会话 ID');
  await page.screenshot({ path: path.join(visualDir, '01-pane-header-copy-id.png') });

  // 2. Sidebar hover copy button & right-click menu (both native ID and Shoal internal ID)
  const rowA = row(page, mainA.session.id);
  await rowA.hover();
  const rowCopy = rowA.getByTestId('task-copy-id');
  await expect(rowCopy).toBeVisible();
  await rowCopy.click();
  await expect.poll(async () => (await readCopied()).at(-1)).toBe(nativeA);

  await rowA.click({ button: 'right' });
  const ctx = page.getByTestId('context-menu');
  await expect(ctx.getByTestId('ctx-task-copy-session')).toBeVisible();
  await expect(ctx.getByTestId('ctx-task-copy-shoal-session')).toBeVisible();
  await ctx.getByTestId('ctx-task-copy-shoal-session').click();
  await expect.poll(async () => (await readCopied()).at(-1)).toBe(mainA.session.id);
  await expect(page.getByTestId('notice')).toContainText('Shoal 内部 ID');

  // 3. Alt+K search modal: filters, sort toggle, nativeSessionId search, inline copy button, and Ctrl+Shift+C
  await page.keyboard.press('Alt+KeyK');
  const input = page.getByTestId('task-search-input');
  await expect(input).toBeFocused();
  await page.screenshot({ path: path.join(visualDir, '02-search-modal-all.png') });

  // Project filter dropdown narrows to projA (mainA + child)
  await page.getByTestId('task-search-project-filter').selectOption(projA.id);
  await expect(page.getByTestId('task-search-item')).toHaveCount(2);

  // Kind filter narrows to main tasks only
  await page.getByTestId('task-search-kind-filter').selectOption('main');
  await expect(page.getByTestId('task-search-item')).toHaveCount(1);
  await expect(page.getByTestId('task-search-item').first()).toHaveAttribute('data-task-id', mainA.task.id);

  // Reset filters and verify `project:` directive + sort toggle
  await page.getByTestId('task-search-filter-reset').click();
  await page.getByTestId('task-search-sort-toggle').click();
  await expect(page.getByTestId('task-search-sort-toggle')).toContainText('最近活跃');
  await input.fill(`project:${projB.name}`);
  await expect(page.getByTestId('task-search-item')).toHaveCount(1);
  await expect(page.getByTestId('task-search-item').first()).toHaveAttribute('data-task-id', mainB.task.id);

  // Search directly by nativeSessionId -> shows 会话 ID snippet & inline copy works without closing modal
  await input.fill(nativeB);
  await expect(page.getByTestId('task-search-item')).toHaveCount(1);
  await expect(page.getByTestId('task-search-item').first()).toContainText('会话 ID');
  await page.screenshot({ path: path.join(visualDir, '03-search-native-id-match.png') });

  const searchCopyBtn = page.getByTestId('task-search-item').first().getByTestId('task-search-copy-id');
  await searchCopyBtn.click();
  await expect.poll(async () => (await readCopied()).at(-1)).toBe(nativeB);
  // Modal stays open and displays confirmation in footer
  await expect(input).toBeVisible();
  await expect(page.getByTestId('task-search-footer-status')).toContainText('已复制会话 ID');
  await page.screenshot({ path: path.join(visualDir, '04-search-copied-feedback.png') });

  // Switch back to relevance sort and verify Ctrl+Shift+C copies currently selected result's session ID
  await page.getByTestId('task-search-sort-toggle').click();
  await expect(page.getByTestId('task-search-sort-toggle')).toContainText('相关度');
  await input.fill(mainA.task.title);
  await expect(page.getByTestId('task-search-item').first()).toHaveAttribute('data-task-id', mainA.task.id);
  await page.keyboard.press('Control+Shift+KeyC');
  await expect.poll(async () => (await readCopied()).at(-1)).toBe(nativeA);
  expect(child.task.id).toBeTruthy();
  await page.keyboard.press('Escape');
});

test('Alt+2 / Alt+1 move the focused pane in dual layout', async ({ page, request }) => {
  const project = await createProject(request, token('dual'));
  const a = await createFakeTask(request, project.id, 'left', '');
  await createFakeTask(request, project.id, 'right', '');
  await page.goto('/');
  await expectStatus(page, a.session.id, 'idle');
  await page.getByTestId('layout-2').click();
  await pane(page, 0).click();
  await expect(pane(page, 0)).toHaveAttribute('data-focused', 'true');

  await page.keyboard.press('Alt+Digit2');
  await expect(pane(page, 1)).toHaveAttribute('data-focused', 'true');
  await expect(pane(page, 0)).toHaveAttribute('data-focused', 'false');
  await page.keyboard.press('Alt+Digit1');
  await expect(pane(page, 0)).toHaveAttribute('data-focused', 'true');
});
