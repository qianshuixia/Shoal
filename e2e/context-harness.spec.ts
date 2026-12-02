// Context Harness E2E: same-CLI lossless phase relay (zero PTY resize),
// global anomaly audit governance panel, editable optimization draft modal,
// and TaskUsageDetail diagnostic bundle copy.
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { UsageReport } from '../shared/protocol.ts';
import { createFakeTask, createProject, fakeLines, pane, removeAllTasks, row, state, termText, token } from './helpers.ts';

const OUT = path.resolve('.tmp/context-harness-audit');
fs.mkdirSync(OUT, { recursive: true });

async function usage(request: APIRequestContext, q = ''): Promise<UsageReport> {
  const res = await request.get(`/api/usage${q}`);
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
}

async function typeLine(page: Page, sessionId: string, text: string) {
  const before = fakeLines(sessionId).length;
  await page.keyboard.type(text + '\r');
  await expect.poll(() => fakeLines(sessionId).length).toBe(before + 1);
}

test.describe('上下文工程闭环（阶段接力 + 异常审计治理）', () => {
  test.describe.configure({ mode: 'serial' });
  test.beforeEach(async ({ request }) => removeAllTasks(request));

  test('同 CLI 阶段接力保留任务与零终端缩放 + 异常审计治理与优化草稿派发', async ({ page, request }) => {
    const project = await createProject(request, token('harness'));
    const { task, session: s1 } = await createFakeTask(request, project.id, '上下文闭环测试任务', '验证阶段接力与异常审计');
    await page.goto('/');
    await row(page, s1.id).click();
    await expect.poll(() => termText(page, s1.id)).toContain('FAKE AGENT');

    // 1. Seed a real usage flow with oversized_tool_output + cache_miss_spike anomalies.
    await typeLine(page, s1.id, 'usage-flow');
    await expect.poll(async () => (await usage(request)).byTask.find((t) => t.key === task.id)?.requests ?? 0, { timeout: 20_000 }).toBe(2);

    // 2. Save a deterministic milestone checkpoint before relay.
    const cpRes = await request.post(`/api/tasks/${task.id}/checkpoint`, {
      data: { note: '已完成 Phase 1 数据校准，接下来验证接力卡片继承。' },
    });
    expect(cpRes.ok(), await cpRes.text()).toBeTruthy();

    // Measure PTY container height before relay to ensure HandoffBar overlay causes zero PTY resize.
    const p0 = pane(page, 0);
    const termBoxBefore = await p0.locator('.pane-body').boundingBox();
    expect(termBoxBefore).not.toBeNull();

    // 3. Trigger same-CLI phase relay via API (or Inspector button) and verify same taskId + new session + overlay bar.
    const relayRes = await request.post(`/api/tasks/${task.id}/relay`, {
      data: { note: '请从检查点继续收尾。' },
    });
    expect(relayRes.ok(), await relayRes.text()).toBeTruthy();
    const relayJson = await relayRes.json();
    expect(relayJson.task.id).toBe(task.id);
    expect(relayJson.session.id).not.toBe(s1.id);
    expect(relayJson.session.agent).toBe('fake');

    const s2 = relayJson.session.id as string;
    await expect(p0).toHaveAttribute('data-session-id', s2, { timeout: 15_000 });
    await expect.poll(() => fakeLines(s2).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    const firstRelayLine = fakeLines(s2)[0];
    expect(firstRelayLine).toContain('# 阶段接力检查点：');
    expect(firstRelayLine).toContain('已完成 Phase 1 数据校准');
    expect(firstRelayLine).toContain('请从检查点继续收尾');

    // HandoffBar should render inside .pane-stage as an overlay without shrinking .pane-body!
    const handoffBar = p0.getByTestId('pane-handoff');
    await expect(handoffBar).toBeVisible();
    const termBoxAfter = await p0.locator('.pane-body').boundingBox();
    expect(termBoxAfter).not.toBeNull();
    expect(Math.abs(termBoxAfter!.height - termBoxBefore!.height)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: path.join(OUT, 'e2e-relay-handoff-overlay.png') });

    // 4. Open Stats -> 「异常审计」 tab, verify grouped signatures and cost-weighted metrics.
    await page.getByTestId('tab-stats').click();
    await expect(page.getByTestId('stats-view')).toBeVisible();
    await page.getByTestId('stats-sec-audit').click();
    const auditPanel = page.getByTestId('usage-audit-panel');
    await expect(auditPanel).toBeVisible();
    await expect(auditPanel).toContainText('覆盖');

    const oversizedGroup = auditPanel.locator('[data-testid^="audit-group-oversized_tool_output"]').first();
    await expect(oversizedGroup).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: path.join(OUT, 'e2e-audit-panel.png') });

    // 5. Mark a signature ignored (auto-hidden when 隐藏已忽略 is checked), then reveal & reopen.
    await oversizedGroup.getByRole('button', { name: '忽略' }).click();
    await expect(oversizedGroup).toBeHidden();
    await auditPanel.getByLabel('隐藏已忽略').uncheck();
    await expect(oversizedGroup).toBeVisible();
    await expect(oversizedGroup).toContainText('已忽略');
    await oversizedGroup.getByRole('button', { name: '重开' }).click();
    await expect(oversizedGroup).toContainText('待处理');
    await auditPanel.getByLabel('隐藏已忽略').check();

    // 6. Click 「派发优化任务」 -> Editable Draft Modal -> select fake agent -> submit -> verify new task created.
    await oversizedGroup.locator('[data-testid^="audit-dispatch-"]').click();
    const modal = page.getByTestId('audit-draft-modal');
    await expect(modal).toBeVisible();
    await modal.locator('select').nth(1).selectOption('fake');
    await page.screenshot({ path: path.join(OUT, 'e2e-audit-draft-modal.png') });

    const beforeTaskCount = (await state(request)).tasks.length;
    await modal.getByTestId('audit-draft-submit').click();
    await expect(modal).toBeHidden({ timeout: 15_000 });
    await expect.poll(async () => (await state(request)).tasks.length, { timeout: 15_000 }).toBe(beforeTaskCount + 1);

    // Submitting opens the new optimization task in Workbench; switch back to Stats -> Audit to verify 「已派修」 & drill into TaskUsageDetail.
    await page.getByTestId('tab-stats').click();
    await expect(page.getByTestId('usage-audit-panel')).toBeVisible();
    await expect(oversizedGroup).toContainText('已派修');

    // 7. Click affected task pill -> drill into TaskUsageDetail -> verify 「复制诊断包」 & 「阶段接力」 buttons.
    await oversizedGroup.locator('.td-step-jump').first().click();
    await expect(page.getByTestId('task-usage-detail')).toBeVisible();
    await expect(page.getByTestId('td-copy-bundle')).toBeVisible();
    await expect(page.getByTestId('td-relay-btn')).toBeVisible();
    await page.screenshot({ path: path.join(OUT, 'e2e-task-detail-actions.png') });
  });
});
