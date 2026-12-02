import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { createProject, removeAllTasks, token } from './helpers.ts';

const ARTIFACT_DIR = path.resolve('.tmp/room-hall');

test.describe('multi-agent shared group chat hall e2e', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeEach(async ({ request }) => {
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    await removeAllTasks(request);
    // Clean any leftover test rooms & custom test roles
    const roomsRes = await request.get('/api/rooms');
    if (roomsRes.ok()) {
      const { rooms } = (await roomsRes.json()) as { rooms: Array<{ id: string }> };
      for (const r of rooms) await request.delete(`/api/rooms/${r.id}`);
    }
    const rolesRes = await request.get('/api/roles');
    if (rolesRes.ok()) {
      const { roles } = (await rolesRes.json()) as { roles: Array<{ id: string; builtin?: boolean }> };
      for (const r of roles) if (!r.builtin) await request.delete(`/api/roles/${r.id}`);
    }
  });

  test('role badges, @mention autocomplete, parallel read-only + serial write lock, execution steps, compaction & pause', async ({ page, request }) => {
    const project = await createProject(request, token('room-e2e'));

    // Create 3 deterministic fake-agent roles (1 read-only + 2 write-capable) via REST so test runs fast & reliably
    const mkRole = async (body: Record<string, unknown>) => {
      const res = await request.post('/api/roles', { data: body });
      expect(res.ok(), await res.text()).toBeTruthy();
      return res.json() as Promise<{ id: string; name: string }>;
    };
    const roBot = await mkRole({
      name: '测试顾问',
      avatar: 'bulb',
      color: '#e2a856',
      description: '只读顾问测试角色',
      systemPrompt: '你是只读测试顾问',
      agent: 'fake',
      readOnly: true,
    });
    const wBot1 = await mkRole({
      name: '前端工匠',
      avatar: 'palette',
      color: '#e06c9f',
      description: '可写前端测试角色',
      systemPrompt: '你是前端测试角色',
      agent: 'fake',
      readOnly: false,
    });
    const wBot2 = await mkRole({
      name: '后端工匠',
      avatar: 'gear',
      color: '#6c9ce0',
      description: '可写后端测试角色',
      systemPrompt: '你是后端测试角色',
      agent: 'fake',
      readOnly: false,
    });

    await page.goto('/');
    await page.getByTestId('tab-rooms').click();
    await expect(page.getByTestId('room-hall')).toBeVisible();

    // 1. Inspect Role Registry lanyard cards, verify per-CLI model list + reasoning effort selector, & capture visual proof
    await page.getByTestId('room-subtab-roles').click();
    await expect(page.getByTestId('role-registry')).toBeVisible();
    await expect(page.getByTestId(`role-card-${roBot.id}`)).toBeVisible();
    await expect(page.getByTestId(`role-card-${wBot1.id}`)).toBeVisible();
    await page.screenshot({ path: path.join(ARTIFACT_DIR, '01-role-registry.png') });

    // 1b. Open Role Editor modal, verify switching CLIs dynamically lists each CLI's models & reasoning efforts
    await page.getByTestId(`role-edit-${roBot.id}`).click();
    const roleModal = page.getByTestId('role-editor-modal');
    await expect(roleModal).toBeVisible();
    // Test switching to codex -> loads Codex models + efforts, then claude -> loads Claude models + efforts, then back to fake
    await roleModal.locator('[data-testid="role-input-agent-option"][data-agent="codex"]').click();
    await expect(roleModal.getByTestId('role-input-model').locator('option')).not.toHaveCount(1, { timeout: 10_000 });
    await expect(roleModal.getByTestId('role-input-effort')).toBeEnabled();
    await page.screenshot({ path: path.join(ARTIFACT_DIR, '04-role-editor-codex-models.png') });

    await roleModal.locator('[data-testid="role-input-agent-option"][data-agent="claude"]').click();
    await expect(roleModal.getByTestId('role-input-model').locator('option[value="opus"]')).toHaveCount(1, { timeout: 10_000 });
    await expect(roleModal.getByTestId('role-input-effort').locator('option[value="xhigh"]')).toHaveCount(1);

    // Switch back to fake, pick fake-pro + high effort, save, and verify displayed on lanyard card
    await roleModal.locator('[data-testid="role-input-agent-option"][data-agent="fake"]').click();
    await expect(roleModal.getByTestId('role-input-model').locator('option[value="fake-pro"]')).toHaveCount(1, { timeout: 10_000 });
    await roleModal.getByTestId('role-input-model').selectOption('fake-pro');
    await roleModal.getByTestId('role-input-effort').selectOption('high');
    await roleModal.getByTestId('role-save-btn').click();
    await expect(roleModal).toBeHidden();
    await expect(page.getByTestId(`role-card-${roBot.id}`)).toContainText('fake-pro');
    await expect(page.getByTestId(`role-card-${roBot.id}`)).toContainText('推理:high');

    // 2. Create a shared room via UI modal
    await page.getByTestId('room-create-btn').click();
    const modal = page.getByTestId('room-create-modal');
    await expect(modal).toBeVisible();
    await modal.getByTestId('room-create-project').selectOption(project.id);
    await modal.getByTestId('room-create-title').fill('全栈联调大厅');
    // Uncheck default non-fake roles and check our 3 fake roles
    const labels = modal.locator('.room-role-check');
    const count = await labels.count();
    for (let i = 0; i < count; i++) {
      const lb = labels.nth(i);
      const txt = await lb.innerText();
      const want = txt.includes('@测试顾问') || txt.includes('@前端工匠') || txt.includes('@后端工匠');
      const cb = lb.locator('input[type="checkbox"]');
      if (want && !(await cb.isChecked())) await cb.check();
      if (!want && (await cb.isChecked())) await cb.uncheck();
    }
    await modal.getByTestId('room-create-submit').click();
    await expect(modal).toBeHidden();
    await expect(page.getByTestId('room-active-title')).toHaveText('全栈联调大厅');

    // 3. Test @mention autocomplete popup & live Dispatch Plan Preview (parallel read-only + serial write lock!)
    const composer = page.getByTestId('room-composer-input');
    await composer.click();
    await composer.type('请 @测试');
    await expect(page.getByTestId('room-mention-popup')).toBeVisible();
    await page.getByTestId(`room-mention-opt-${roBot.id}`).click();
    await composer.type('分析需求，同时请 @前端工匠 和 @后端工匠 配合落地');

    const preview = page.getByTestId('room-dispatch-preview');
    await expect(preview).toBeVisible();
    await expect(preview).toContainText('并行（只读）：@测试顾问');
    await expect(preview).toContainText('串行（写锁保护）：@前端工匠 → @后端工匠');

    // 4. Send message and wait for all 3 bots to finish cleanly without deadlock or infinite loop
    await page.getByTestId('room-send-btn').click();
    await expect(page.getByTestId('room-msg-human')).toHaveCount(1);
    await expect(page.getByTestId('room-msg-bot')).toHaveCount(3, { timeout: 30_000 });

    // Verify all 3 roles replied exactly once (zero infinite loop!)
    const rolesReplied = await page.getByTestId('room-msg-bot').evaluateAll(els =>
      els.map(el => el.getAttribute('data-role')),
    );
    expect(new Set(rolesReplied)).toEqual(new Set([roBot.id, wBot1.id, wBot2.id]));

    // Verify diagnostics rail shows all 3 members
    await expect(page.getByTestId('room-diag-rail')).toBeVisible();
    await expect(page.getByTestId(`room-diag-member-${roBot.id}`)).toBeVisible();
    await expect(page.getByTestId(`room-diag-member-${wBot1.id}`)).toBeVisible();
    await expect(page.getByTestId(`room-diag-member-${wBot2.id}`)).toBeVisible();

    // 4b. Open embedded terminal right inside RoomHall (MUST stay on rooms tab, never jump to work tab!)
    const firstMsgTermBtn = page.locator('[data-testid^="room-msg-term-"]').first();
    await firstMsgTermBtn.click();
    await expect(page.getByTestId('tab-rooms')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('room-hall')).toBeVisible();
    const termPane = page.getByTestId('room-term-pane');
    await expect(termPane).toBeVisible();
    await expect(page.getByTestId('room-term-body').locator('.xterm')).toBeVisible();
    const initialSid = await termPane.getAttribute('data-session-id');
    expect(initialSid).toBeTruthy();

    // Switch between member terminals inside the embedded terminal tab strip
    await page.getByTestId(`room-term-tab-${wBot1.id}`).click();
    await expect(page.getByTestId('room-term-role')).toHaveText('@前端工匠');
    const switchedSid = await termPane.getAttribute('data-session-id');
    expect(switchedSid).toBeTruthy();

    // Toggle wide mode & capture visual proof of embedded terminal split inside RoomHall
    const narrowBox = await termPane.boundingBox();
    await page.getByTestId('room-term-wide').click();
    const wideBox = await termPane.boundingBox();
    expect((wideBox?.width ?? 0)).toBeGreaterThan((narrowBox?.width ?? 0) + 40);
    await page.getByTestId('room-term-wide').click();
    await page.screenshot({ path: path.join(ARTIFACT_DIR, '03-room-embedded-terminal.png') });

    // Close embedded terminal -> diagnostics rail restores automatically
    await page.getByTestId('room-term-close').click();
    await expect(termPane).toBeHidden();
    await expect(page.getByTestId('room-diag-rail')).toBeVisible();

    // Also verify opening embedded terminal from diagnostics member card stays in RoomHall
    await page.getByTestId(`room-member-term-${wBot2.id}`).click();
    await expect(page.getByTestId('tab-rooms')).toHaveAttribute('aria-selected', 'true');
    await expect(termPane).toBeVisible();
    await expect(page.getByTestId('room-term-role')).toHaveText('@后端工匠');
    await page.getByTestId('room-term-close').click();
    await expect(termPane).toBeHidden();
    await expect(page.getByTestId('room-diag-rail')).toBeVisible();

    // 5. Add a few more messages & test Room Compaction Checkpoint + Lossless Reset + Emergency Pause/Resume
    for (let i = 1; i <= 5; i++) {
      await composer.fill(`补充讨论消息 #${i}：确认 server/rooms.ts 与前端状态同步`);
      await page.getByTestId('room-send-btn').click();
    }
    await expect(page.getByTestId('room-msg-human')).toHaveCount(6, { timeout: 10_000 });

    await page.getByTestId('room-diag-compact-det').click();
    await expect(page.getByTestId('room-checkpoint-card')).toHaveCount(1, { timeout: 10_000 });

    // Lossless reset on read-only bot
    await page.getByTestId(`room-member-reset-${roBot.id}`).click();
    await expect(page.getByTestId('room-msg-system').filter({ hasText: '无损上下文重置接力' })).toHaveCount(1, { timeout: 10_000 });

    // Emergency Pause & Resume
    await page.getByTestId('room-pause-btn').click();
    await expect(page.getByTestId('room-resume-btn')).toBeVisible();
    await page.getByTestId('room-resume-btn').click();
    await expect(page.getByTestId('room-pause-btn')).toBeVisible();

    // Verify Room member tasks did NOT leak into regular Workbench sidebar
    await page.screenshot({ path: path.join(ARTIFACT_DIR, '02-room-hall-live.png') });
    await page.getByTestId('tab-work').click();
    await expect(page.locator('[data-testid="task-row"]')).toHaveCount(0);
  });

  test('a working bot shows its live thinking and tool steps, not just a spinner', async ({ page, request }) => {
    const project = await createProject(request, token('room-live'));
    const roleRes = await request.post('/api/roles', {
      data: { name: '过程核查员', avatar: 'bulb', color: '#56b6c2', description: '实时过程测试角色', systemPrompt: '你是测试角色', agent: 'fake', readOnly: true },
    });
    expect(roleRes.ok(), await roleRes.text()).toBeTruthy();
    const bot = (await roleRes.json()) as { id: string };
    const roomRes = await request.post('/api/rooms', { data: { projectId: project.id, title: '实时过程大厅', roleIds: [bot.id] } });
    expect(roomRes.ok(), await roomRes.text()).toBeTruthy();
    const room = (await roomRes.json()) as { id: string };

    await page.goto('/');
    await page.getByTestId('tab-rooms').click();
    await page.getByTestId(`room-item-${room.id}`).click();
    await expect(page.getByTestId('room-active-title')).toHaveText('实时过程大厅');

    // The room wraps the message in its own context, so the fake bot is driven by the `[[stream 6]]` marker: it writes an
    // agy-style thinking + tool step to its transcript and holds there for 6s before answering.
    await page.getByTestId('room-composer-input').fill('@过程核查员 核查一下环境 [[stream 6]]');
    await page.getByTestId('room-send-btn').click();

    const live = page.getByTestId(`room-live-bot-${bot.id}`);
    await expect(live).toBeVisible({ timeout: 15_000 });
    const steps = page.getByTestId(`room-live-steps-${bot.id}`);
    await expect(steps).toContainText('确认执行环境与架构', { timeout: 15_000 });
    await expect(steps).toContainText('Checking environment details');
    await expect(page.getByTestId(`room-live-note-${bot.id}`)).toContainText('先确认一下当前环境和关键文件');
    await page.screenshot({ path: path.join(ARTIFACT_DIR, '05-room-live-progress.png') });

    // The turn then finishes normally: the live card goes away and the reply lands in the room.
    await expect(page.getByTestId('room-msg-bot')).toHaveCount(1, { timeout: 30_000 });
    await expect(page.getByTestId('room-msg-bot')).toContainText('验证结论');
    await expect(live).toBeHidden();
  });

  test('isolates drafts per room, supports Chinese @ without space, and guards archive & two-step delete', async ({ page, request }) => {
    const project = await createProject(request, token('room-iso'));
    const roleRes = await request.post('/api/roles', {
      data: { name: '独立核验官', avatar: 'shield', color: '#56b89a', description: '隔离测试角色', systemPrompt: '只读核验', agent: 'fake', readOnly: true },
    });
    expect(roleRes.ok(), await roleRes.text()).toBeTruthy();
    const bot = (await roleRes.json()) as { id: string };

    const r1 = (await (await request.post('/api/rooms', { data: { projectId: project.id, title: '草稿隔离房A', roleIds: [bot.id] } })).json()) as { id: string };
    const r2 = (await (await request.post('/api/rooms', { data: { projectId: project.id, title: '草稿隔离房B', roleIds: [bot.id] } })).json()) as { id: string };

    await page.goto('/');
    await page.getByTestId('tab-rooms').click();
    await page.getByTestId(`room-item-${r1.id}`).click();
    await expect(page.getByTestId('room-active-title')).toHaveText('草稿隔离房A');

    // Type Chinese @ without leading space in Room A
    const composer = page.getByTestId('room-composer-input');
    await composer.fill('请让@独立核验官看看这个架构');
    await expect(page.getByTestId('room-dispatch-preview')).toContainText('@独立核验官');

    // Switch to Room B -> Room B composer MUST be empty (zero draft leakage!)
    await page.getByTestId(`room-item-${r2.id}`).click();
    await expect(page.getByTestId('room-active-title')).toHaveText('草稿隔离房B');
    await expect(composer).toHaveValue('');
    await composer.fill('房间B的独立草稿');

    // Switch back to Room A -> Room A draft is preserved!
    await page.getByTestId(`room-item-${r1.id}`).click();
    await expect(composer).toHaveValue('请让@独立核验官看看这个架构');

    // Archive Room A -> shows read-only archived banner -> unarchive
    await page.getByTestId('room-settings-btn').click();
    await page.getByTestId('room-archive-btn').click();
    await expect(page.getByTestId('room-archived-toggle')).toBeVisible();
    await page.getByTestId('room-archived-toggle').click();
    await page.getByTestId(`room-item-${r1.id}`).click();
    await expect(page.getByTestId('room-archived-banner')).toBeVisible();
    await page.getByTestId('room-archived-banner').getByRole('button', { name: '取消归档' }).click();
    await expect(page.getByTestId('room-composer-input')).toBeVisible();

    // Two-step delete confirmation: first click reveals confirm button without deleting yet
    await page.getByTestId('room-settings-btn').click();
    await page.getByTestId('room-delete-btn').click();
    await expect(page.getByTestId('room-delete-confirm-btn')).toBeVisible();
    await page.getByTestId('room-delete-confirm-btn').click();
    await expect(page.getByTestId(`room-item-${r1.id}`)).toHaveCount(0);
  });
});
