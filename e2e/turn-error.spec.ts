// Verifies that CLI network/runtime interruptions (agy ERROR_MESSAGE retries + error Stop hook)
// surface visibly in Dialog mode (StreamView), sidebar TaskRow, and Pane header — never silently
// dropping errors or falsely marking the task as 待验收 — and recover cleanly via one-click「继续任务」.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeTask, createProject, pane, removeAllTasks, row, token } from './helpers.ts';

const OUT = path.resolve('.tmp/turn-error-e2e');
fs.mkdirSync(OUT, { recursive: true });

test.beforeEach(async ({ request }) => removeAllTasks(request));

test('Dialog mode surfaces network interruption card, sidebar/header badges, detail expansion, and one-click continue recovery', async ({ page, request }) => {
  const project = await createProject(request, token('turnerr'));
  await page.goto('/');

  const { session } = await createFakeTask(request, project.id, '网络中断可见性验证', 'neterr');
  const sid = session.id;

  const p0 = pane(page, 0);
  const taskRow = row(page, sid);
  await taskRow.click();
  await expect(p0).toHaveAttribute('data-session-id', sid);

  // Switch to Dialog mode ("对话")
  await p0.getByTestId('pane-mode-stream').click();
  const sv = p0.getByTestId('stream-view');
  await expect(sv).toBeVisible();

  // 1. Error card appears in conversation flow with merged retry count, and task is NOT falsely marked 待验收.
  const errCard = sv.getByTestId('sv-error');
  await expect(errCard).toBeVisible({ timeout: 10_000 });
  await expect(errCard).toContainText('网络连接异常，请求失败');
  await expect(errCard).toContainText('重试 3 次后中断');
  await expect(errCard.getByTestId('sv-error-continue')).toBeVisible();
  await expect(errCard.getByTestId('sv-error-terminal')).toBeVisible();

  // Sidebar & Pane header show 「已中断」, NOT 「待验收」.
  await expect(taskRow).toHaveAttribute('data-phase', 'active');
  await expect(taskRow.getByTestId('status')).toHaveText('已中断');
  await expect(p0.getByTestId('pane-turn-error')).toHaveText('已中断');
  await expect(p0.getByTestId('review-approve')).toHaveCount(0);

  await page.screenshot({ path: path.join(OUT, '01-interrupted-collapsed.png') });

  // 2. Expand raw error detail and verify EOF diagnostics are visible.
  await errCard.getByTestId('sv-error-toggle').click();
  const detail = errCard.getByTestId('sv-error-detail');
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('oauth2.googleapis.com/token');
  await page.screenshot({ path: path.join(OUT, '02-interrupted-expanded.png') });

  // 3. Click 「继续任务」 -> sends 「继续」, transient error collapses into recovered pill, turn finishes as 待验收.
  await errCard.getByTestId('sv-error-continue').click();
  await expect(sv).toContainText('网络已恢复，36 组双端协议已全部生成并通过校验。', { timeout: 10_000 });
  await expect(sv.getByTestId('sv-error-recovered')).toBeVisible();
  await expect(sv.getByTestId('sv-error-recovered')).toContainText('自动恢复');
  await expect(taskRow).toHaveAttribute('data-phase', 'review');
  await expect(p0.getByTestId('pane-turn-error')).toHaveCount(0);
  await expect(p0.getByTestId('review-approve')).toBeVisible();

  await page.screenshot({ path: path.join(OUT, '03-recovered-after-continue.png') });
});
