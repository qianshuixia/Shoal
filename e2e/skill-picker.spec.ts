// Skill picker in the stream composer: the 技能 button, scene tabs, and hand-typed commands afterwards.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeTask, createProject, expectStatus, removeAllTasks, row, token } from './helpers.ts';

test.beforeEach(async ({ request }) => {
  await removeAllTasks(request);
});

test('skill picker prefills a skill and does not leave later slash commands filtered to skills', async ({ page, request }) => {
  const project = await createProject(request, token('skills'));
  const skillDir = path.join(project.path, '.agents', 'skills', 'verify-demo');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: verify-demo\ndescription: 验证演示流程\n---\n');
  const { session } = await createFakeTask(request, project.id, '技能速选', '');

  await page.goto('/');
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();
  const input = page.getByTestId('sv-input');
  if (!(await input.isVisible().catch(() => false))) await page.keyboard.press('Alt+m');
  await expect(input).toBeVisible();

  const menu = page.getByTestId('sv-slash-menu');
  const names = menu.locator('.sv-slash-name');
  await input.fill('/');
  await expect(menu).toBeVisible();
  await expect(names.filter({ hasText: 'verify-demo' })).toHaveCount(1);
  const builtin = (await names.first().textContent())!;
  await input.fill('');

  await page.getByTestId('sv-skill-trigger').click();
  await expect(page.getByTestId('sv-slash-tab-skills')).toHaveAttribute('aria-selected', 'true');
  await names.filter({ hasText: 'verify-demo' }).click();
  await expect(input).toHaveValue('/verify-demo ');
  await expect(menu).toBeHidden();

  // A command typed by hand after using the picker searches everything again, built-ins included.
  await input.fill(builtin);
  await expect(page.getByTestId('sv-slash-tab-all')).toHaveAttribute('aria-selected', 'true');
  await expect(names.filter({ hasText: builtin })).not.toHaveCount(0);

  // Same after closing the picker without choosing anything.
  await input.fill('');
  await page.getByTestId('sv-skill-trigger').click();
  await expect(menu).toBeVisible();
  await input.press('Escape');
  await expect(menu).toBeHidden();
  await input.fill(builtin);
  await expect(names.filter({ hasText: builtin })).not.toHaveCount(0);
});
