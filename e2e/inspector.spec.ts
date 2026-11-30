// Right-hand Inspector panel ("变更 / 文件"):
// 3-mode layout, sidebar git-chip linkage, unified diff & quick edit, file tree & Ctrl+P,
// external disk-modification hot-reload & optimistic-lock conflict banner, Markdown XSS safety,
// terminal in-project file:line link routing, and the zero-terminal-resize invariant.
import { test, expect, type Page, type Route } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeTask, expectStatus, pane, removeAllTasks, row, termText, token } from './helpers.ts';

// CodeMirror binds save to Mod-s and the document end to Mod-End (Mod-ArrowDown on macOS), where Mod is Cmd there.
const SAVE_KEY = 'ControlOrMeta+s';
const DOC_END_KEY = process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End';
const OUT = path.resolve('.tmp/inspector');
const OPEN_LOG = path.resolve('.tmp/m1/open-log.jsonl');
fs.mkdirSync(OUT, { recursive: true });

const tempDirs: string[] = [];

function initGitProject(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `shoal-insp-${label}-`));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir });
  return dir;
}

// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test.describe.configure({ mode: 'serial' });

test.beforeEach(async ({ request }) => {
  await removeAllTasks(request);
});

test.afterAll(async ({ request }) => {
  await removeAllTasks(request);
  const st = await (await request.get('/api/state')).json();
  for (const p of st.projects) {
    if (String(p.name).startsWith('insp-')) await request.delete(`/api/projects/${p.id}`);
  }
  await new Promise((r) => setTimeout(r, 300));
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* ignore locked temp dir on Windows */ }
  }
});

test('3-mode layout, branch chip linkage, diff/edit/save/discard, tree & Ctrl+P, with zero terminal resize', async ({ page, request }) => {
  page.on('dialog', (d) => void d.accept());

  const dir = initGitProject('main');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'demo', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n.env\n.tmp/\ndist/\n');
  // Gitignored build / scratch output that Ctrl+P must still find (the reported case sits under .tmp/…/out/).
  fs.mkdirSync(path.join(dir, '.tmp', 'promo', 'out'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.tmp', 'promo', 'out', 'flow-demo-short.mp4'), Buffer.alloc(64, 1));
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist', 'app.ts'), 'export const built = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const a = 1;\nexport const b = 2;\n');
  fs.writeFileSync(path.join(dir, 'src', 'discard.ts'), 'export const keep = true;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: dir });

  // Create working-tree modifications + gitignored .env + untracked note.txt
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const a = 1;\nexport const b = 20;\nexport const c = 30;\n');
  fs.writeFileSync(path.join(dir, 'src', 'discard.ts'), 'export const keep = false;\n');
  fs.writeFileSync(path.join(dir, 'note.txt'), 'untracked note\n');
  fs.writeFileSync(path.join(dir, '.env'), 'API_TOKEN=local-dev\n');

  const projName = token('insp-main');
  const projRes = await request.post('/api/projects', { data: { name: projName, path: dir } });
  expect(projRes.ok()).toBeTruthy();
  const project = await projRes.json();
  const { task, session } = await createFakeTask(request, project.id, '检视任务', '');

  await page.goto('/');
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();
  await pane(page, 0).locator('.xterm-helper-textarea').waitFor({ state: 'attached' });

  // Clicking the sidebar Git branch chip opens Inspector directly on the Changes tab without folding the project!
  const group = page.locator(`[data-testid="project-group"][data-project-id="${project.id}"]`);
  await expect(group.getByTestId('project-dirty')).toHaveText('· 3');
  await group.getByTestId('project-branch').click();
  await expect(group).toHaveAttribute('data-collapsed', 'false');
  await expect(page.getByTestId('layout-inspect')).toHaveAttribute('aria-checked', 'true');

  const insp = page.getByTestId('inspector');
  await expect(insp).toBeVisible();
  await expect(insp.getByTestId('insp-tab-changes')).toHaveAttribute('aria-selected', 'true');
  await expect(insp.getByTestId('change-entry')).toHaveCount(3);

  // Select src/app.ts and inspect Unified Diff
  await insp.locator('[data-testid="change-entry"][data-path="src/app.ts"]').click();
  await expect(insp.getByTestId('code-editor')).toHaveAttribute('data-mode', 'diff');
  await expect(insp.locator('.cm-content')).toContainText('export const b = 20;');
  await page.screenshot({ path: path.join(OUT, '01-changes-diff.png') });

  // Let initial split resize settle, then lock in terminal geometry & PTY cols/rows
  await page.waitForTimeout(250);
  const bodyBefore = (await pane(page, 0).locator('.pane-body').boundingBox())!;
  const ptyBefore = await page.evaluate((id) => (window as any).__wbTermSize(id), session.id);
  expect(ptyBefore).toBeTruthy();

  // Switch to Edit mode inside Changes tab, modify text, and Ctrl+S save
  await insp.getByTestId('mode-edit').click();
  const cm = insp.locator('.cm-content');
  await cm.click();
  await page.keyboard.press(DOC_END_KEY);
  await page.keyboard.type('\nexport const savedFromInspector = 42;');
  await expect(insp.getByTestId('unsaved-dot')).toBeVisible();
  await page.keyboard.press(SAVE_KEY);
  await expect(insp.getByTestId('unsaved-dot')).toHaveCount(0);
  expect(fs.readFileSync(path.join(dir, 'src', 'app.ts'), 'utf8')).toContain('savedFromInspector = 42');

  // Discard src/discard.ts and verify file returns to HEAD
  const discardRow = insp.locator('[data-testid="change-entry"][data-path="src/discard.ts"]');
  await discardRow.hover();
  await discardRow.getByTestId('discard-file').click();
  await expect(insp.getByTestId('change-entry')).toHaveCount(2);
  expect(fs.readFileSync(path.join(dir, 'src', 'discard.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe('export const keep = true;\n');

  // Switch to Files tab: .env is visible, node_modules is dimmed, and Ctrl+P opens .env
  await insp.getByTestId('insp-tab-files').click();
  await expect(insp.locator('[data-testid="tree-entry"][data-path=".env"]')).toBeVisible();
  await expect(insp.locator('[data-testid="tree-entry"][data-path="node_modules"]')).toHaveClass(/ignored/);

  await insp.focus();
  await page.keyboard.press('Control+p');
  const finder = insp.getByTestId('file-finder');
  await expect(finder).toBeVisible();
  const finderInput = finder.getByTestId('file-finder-input');
  const finderItems = finder.getByTestId('file-finder-item');
  // Same name in a tracked and a gitignored folder: the tracked one ranks first, the ignored one is tagged.
  await finderInput.fill('app.ts');
  await expect(finderItems.first()).toHaveAttribute('data-path', 'src/app.ts');
  const builtItem = finder.locator('[data-testid="file-finder-item"][data-path="dist/app.ts"]');
  await expect(builtItem).toHaveAttribute('data-ignored', 'true');
  await expect(builtItem).toContainText('已忽略');
  await expect(finder.locator('[data-path^="node_modules/"]')).toHaveCount(0);
  // A file deep inside a gitignored folder is searchable and opens from the finder.
  await finderInput.fill('demo-short.mp4');
  await expect(finderItems).toHaveCount(1);
  await expect(finderItems.first()).toHaveAttribute('data-path', '.tmp/promo/out/flow-demo-short.mp4');
  await page.screenshot({ path: path.join(OUT, '02b-finder-ignored.png') });
  await finderInput.press('Enter');
  await expect(finder).toHaveCount(0);
  await expect(insp.getByTestId('insp-filepath')).toHaveText('.tmp/promo/out/flow-demo-short.mp4');

  await insp.focus();
  await page.keyboard.press('Control+p');
  await expect(finder).toBeVisible();
  await finder.getByTestId('file-finder-input').fill('.env');
  await finder.getByTestId('file-finder-input').press('Enter');
  await expect(finder).toHaveCount(0);
  await expect(insp.getByTestId('insp-filepath')).toHaveText('.env');
  await expect(insp.locator('.cm-content')).toContainText('API_TOKEN=local-dev');

  // Gitignored matches come from a server index rebuilt on every open: a render written after the first open is found,
  // and Enter pressed while that search is slow waits for it instead of opening the weak tracked match shown meanwhile.
  fs.writeFileSync(path.join(dir, '.tmp', 'promo', 'out', 'sapp-render.mp4'), Buffer.alloc(64, 2));
  const slowIgnored = async (route: Route) => {
    await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  };
  const isIgnoredSearch = (url: URL) => url.pathname.endsWith('/ignored-files');
  await page.route(isIgnoredSearch, slowIgnored);
  await insp.focus();
  await page.keyboard.press('Control+p');
  await expect(finder).toBeVisible();
  await finderInput.fill('sapp');
  await expect(finderItems.first()).toHaveAttribute('data-path', 'src/app.ts');
  await expect(finder.getByTestId('file-finder-searching')).toBeVisible();
  await finderInput.press('Enter');
  await expect(finder).toHaveCount(0);
  await expect(insp.getByTestId('insp-filepath')).toHaveText('.tmp/promo/out/sapp-render.mp4');
  // A tracked file named exactly as typed can't be outranked by any gitignored match, so Enter opens it at once.
  await insp.focus();
  await page.keyboard.press('Control+p');
  await expect(finder).toBeVisible();
  await finderInput.fill('app.ts');
  await expect(finder.getByTestId('file-finder-searching')).toBeVisible();
  await finderInput.press('Enter');
  await expect(finder).toHaveCount(0, { timeout: 400 });
  await expect(insp.getByTestId('insp-filepath')).toHaveText('src/app.ts');
  // Typing after an Enter that is still waiting takes the Enter back: the new query's best hit does not open by itself.
  await insp.focus();
  await page.keyboard.press('Control+p');
  await expect(finder).toBeVisible();
  await finderInput.fill('sapp');
  await finderInput.press('Enter');
  await finderInput.press('-');
  await expect(finderItems.first()).toHaveAttribute('data-path', '.tmp/promo/out/sapp-render.mp4');
  await expect(finder).toBeVisible();
  await expect(insp.getByTestId('insp-filepath')).toHaveText('src/app.ts');
  await finderInput.press('Escape');
  await expect(finder).toHaveCount(0);
  await page.unroute(isIgnoredSearch, slowIgnored);

  // A failed /files refresh keeps the last list but says it may be out of date; the next opening clears that.
  const isFileList = (url: URL) => url.pathname.endsWith('/files');
  const failFileList = (route: Route) => route.fulfill({ status: 500, body: 'boom' });
  await page.route(isFileList, failFileList);
  await insp.focus();
  await page.keyboard.press('Control+p');
  await expect(finder.getByTestId('file-finder-list-stale')).toBeVisible();
  await finderInput.fill('app.ts');
  await expect(finderItems.first()).toHaveAttribute('data-path', 'src/app.ts');
  await finderInput.press('Escape');
  await page.unroute(isFileList, failFileList);
  // A file only the fresh list can hold proves the successful response was applied before the notice is checked.
  const freshFile = path.join(dir, 'fresh-listing.md');
  fs.writeFileSync(freshFile, '');
  await insp.focus();
  await page.keyboard.press('Control+p');
  await finderInput.fill('fresh-listing');
  await expect(finderItems.first()).toHaveAttribute('data-path', 'fresh-listing.md');
  await expect(finder.getByTestId('file-finder-list-stale')).toHaveCount(0);
  await finderInput.press('Escape');
  await expect(finder).toHaveCount(0);
  fs.rmSync(freshFile);

  // ZERO TERMINAL FLICKER INVARIANT: every action inside Inspector caused 0 px geometry change and 0 PTY resize!
  const bodyAfter = (await pane(page, 0).locator('.pane-body').boundingBox())!;
  const ptyAfter = await page.evaluate((id) => (window as any).__wbTermSize(id), session.id);
  expect(Math.abs(bodyAfter.width - bodyBefore.width)).toBeLessThan(0.5);
  expect(Math.abs(bodyAfter.height - bodyBefore.height)).toBeLessThan(0.5);
  expect(ptyAfter).toEqual(ptyBefore);

  // Resizable divider persists split width and double-click resets to 50%
  const resizer = page.getByTestId('inspect-resizer');
  const rBox = (await resizer.boundingBox())!;
  await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + 100);
  await page.mouse.down();
  await page.mouse.move(rBox.x - 120, rBox.y + 100, { steps: 5 });
  await page.mouse.up();
  const savedSplit = Number(await page.evaluate(() => localStorage.getItem('wb.inspectSplit')));
  expect(savedSplit).toBeGreaterThan(52);
  await resizer.dblclick();
  expect(await page.evaluate(() => localStorage.getItem('wb.inspectSplit'))).toBe('50');

  // Alt+E toggles Inspector off and back on even while terminal is focused
  await pane(page, 0).locator('.xterm-helper-textarea').focus();
  await page.keyboard.press('Alt+e');
  await expect(page.getByTestId('inspector')).toHaveCount(0);
  await expect(page.getByTestId('layout-1')).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Alt+e');
  await expect(page.getByTestId('inspector')).toBeVisible();

  await request.delete(`/api/tasks/${task.id}`);
  await request.delete(`/api/projects/${project.id}`);
});

test('concurrent external disk edits: clean editor hot-reloads silently; dirty draft shows conflict banner without data loss', async ({ page, request }) => {
  const dir = initGitProject('conflict');
  const targetFile = path.join(dir, 'config.ts');
  fs.writeFileSync(targetFile, 'export const port = 3000;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

  const project = await (await request.post('/api/projects', { data: { name: token('insp-conf'), path: dir } })).json();
  const { task, session } = await createFakeTask(request, project.id, '并发任务', '');

  await page.goto('/');
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();
  await page.getByTestId('layout-inspect').click();

  const insp = page.getByTestId('inspector');
  await insp.locator('[data-testid="tree-entry"][data-path="config.ts"]').click();
  await expect(insp.locator('.cm-content')).toContainText('port = 3000');

  // 1. Clean editor: external Agent updates disk -> silently reloads within the 2.5s check!
  const t1 = new Date(Date.now() + 5000);
  fs.writeFileSync(targetFile, 'export const port = 4000; // updated by agent\n');
  fs.utimesSync(targetFile, t1, t1);
  await expect(insp.locator('.cm-content')).toContainText('updated by agent', { timeout: 8000 });
  await expect(insp.getByTestId('insp-conflict')).toHaveCount(0);

  // 2. Dirty editor: user types local unsaved draft, then external Agent updates disk -> conflict bar appears, draft stays intact!
  await page.waitForTimeout(200);
  const paneBoxBefore = (await pane(page, 0).locator('.pane-body').boundingBox())!;

  await insp.locator('.cm-content').click();
  await page.keyboard.press(DOC_END_KEY);
  await page.keyboard.type('\nexport const myUnsavedEdit = true;');
  await expect(insp.getByTestId('unsaved-dot')).toBeVisible();

  const t2 = new Date(Date.now() + 15000);
  fs.writeFileSync(targetFile, 'export const port = 5000; // second agent write\n');
  fs.utimesSync(targetFile, t2, t2);

  const conflictBar = insp.getByTestId('insp-conflict');
  await expect(conflictBar).toBeVisible({ timeout: 8000 });
  // User's unsaved text is NOT overwritten!
  await expect(insp.locator('.cm-content')).toContainText('myUnsavedEdit = true');
  // Left terminal geometry did NOT move a single pixel when conflict banner appeared!
  const paneBoxAfter = (await pane(page, 0).locator('.pane-body').boundingBox())!;
  expect(Math.abs(paneBoxAfter.height - paneBoxBefore.height)).toBeLessThan(0.5);
  await page.screenshot({ path: path.join(OUT, '02-conflict-banner.png') });

  // User clicks "保留并覆盖": forces save of user's draft to disk
  await conflictBar.getByTestId('conflict-overwrite').click();
  await expect(conflictBar).toHaveCount(0);
  await expect(insp.getByTestId('unsaved-dot')).toHaveCount(0);
  expect(fs.readFileSync(targetFile, 'utf8')).toContain('myUnsavedEdit = true');

  // Trigger another conflict and choose "重新加载磁盘版本"
  await insp.locator('.cm-content').click();
  await page.keyboard.press(DOC_END_KEY);
  await page.keyboard.type('\n// discard this');
  const t3 = new Date(Date.now() + 30000);
  fs.writeFileSync(targetFile, 'export const port = 9000; // disk wins\n');
  fs.utimesSync(targetFile, t3, t3);
  await expect(conflictBar).toBeVisible({ timeout: 8000 });
  await conflictBar.getByTestId('conflict-reload').click();
  await expect(conflictBar).toHaveCount(0);
  await expect(insp.locator('.cm-content')).toContainText('port = 9000; // disk wins');

  await request.delete(`/api/tasks/${task.id}`);
  await request.delete(`/api/projects/${project.id}`);
});

test('safe Markdown preview (blocks XSS), inline image preview, and terminal file:line link jumps into Inspector', async ({ page, request }) => {
  const dir = initGitProject('mdlink');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'pixel.png'), TINY_PNG);
  fs.writeFileSync(
    path.join(dir, 'docs', 'README.md'),
    [
      '# 安全预览测试',
      '',
      '| 模块 | 状态 |',
      '| --- | --- |',
      '| Inspector | Ready |',
      '',
      '![pixel](../assets/pixel.png)',
      '',
      '<img src="x" onerror="window.__xss=1">',
      '<script>window.__xss=2</script>',
      '[危险链接](javascript:window.__xss=3)',
    ].join('\n'),
  );
  const lines = Array.from({ length: 60 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\n') + '\n';
  const longFile = path.join(dir, 'src', 'long.ts');
  fs.writeFileSync(longFile, lines);

  const project = await (await request.post('/api/projects', { data: { name: token('insp-md'), path: dir } })).json();
  const { task, session } = await createFakeTask(request, project.id, '链接联动', '');

  await page.goto('/');
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();
  await page.getByTestId('layout-inspect').click();

  const insp = page.getByTestId('inspector');
  await insp.getByTestId('insp-tab-files').click();
  await insp.locator('[data-testid="tree-entry"][data-path="docs"]').click();
  await insp.locator('[data-testid="tree-entry"][data-path="docs/README.md"]').click();

  const md = insp.getByTestId('markdown-preview');
  await expect(md).toBeVisible();
  await expect(md.locator('h1')).toHaveText('安全预览测试');
  await expect(md.locator('table')).toContainText('Inspector');
  // Relative image rendered via /api/projects/:id/raw
  await expect.poll(() => md.locator('img.md-img').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
  // Click the neutralized javascript: span and verify zero XSS execution!
  await md.getByText('危险链接').click();
  expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();
  expect(await md.locator('script').count()).toBe(0);
  expect(await md.locator('img[onerror]').count()).toBe(0);
  await page.screenshot({ path: path.join(OUT, '03-markdown-safe.png') });

  // Direct image preview in tree
  await insp.locator('[data-testid="tree-entry"][data-path="assets"]').click();
  await insp.locator('[data-testid="tree-entry"][data-path="assets/pixel.png"]').click();
  await expect.poll(() => insp.getByTestId('image-preview').locator('img').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);

  // Switch back to single-pane terminal, emit an in-project file:48:3 link, and click it!
  await page.getByTestId('layout-1').click();
  await expect(page.getByTestId('inspector')).toHaveCount(0);

  const input = pane(page, 0).locator('.xterm-helper-textarea');
  await input.focus();
  await page.keyboard.type(`link ${longFile}:48:3 JUMPLINK`);
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await termText(page, session.id)).split('\n').some((l) => l.startsWith('JUMPLINK'))).toBe(true);

  // Compute screen coordinates of JUMPLINK in xterm
  const bufLines = (await termText(page, session.id)).split('\n');
  const screen = (await pane(page, 0).locator('.xterm-screen').boundingBox())!;
  const { cols, rows } = (await page.evaluate((id) => (window as any).__wbTermSize(id), session.id)) as { cols: number; rows: number };
  const cellW = screen.width / cols;
  const cellH = screen.height / rows;
  const r = bufLines.findIndex((l) => l.startsWith('JUMPLINK')) - (bufLines.length - rows);
  await page.mouse.click(screen.x + 2.5 * cellW, screen.y + (r + 0.5) * cellH);

  // Opens directly inside Shoal's Inspector at line 48 without spawning external VS Code!
  await expect(page.getByTestId('inspector')).toBeVisible();
  await expect(page.getByTestId('inspector').getByTestId('insp-filepath')).toHaveText('src/long.ts');
  await expect(page.getByTestId('inspector').locator('.cm-activeLine')).toContainText('line_48 = 48');
  const dirTag = path.basename(dir);
  const externalBefore = fs.existsSync(OPEN_LOG)
    ? fs.readFileSync(OPEN_LOG, 'utf8').split('\n').filter((l) => l.includes(dirTag)).length
    : 0;
  expect(externalBefore).toBe(0);

  // Fallback "外部打开" button still opens VS Code when explicitly clicked!
  await page.getByTestId('inspector').getByTestId('insp-open-external').click();
  await expect.poll(() =>
    fs.existsSync(OPEN_LOG) ? fs.readFileSync(OPEN_LOG, 'utf8').split('\n').filter((l) => l.includes(dirTag)).length : 0,
  ).toBe(1);

  await request.delete(`/api/tasks/${task.id}`);
  await request.delete(`/api/projects/${project.id}`);
});

test('massive changes virtualize smoothly, skip auto-diff, filter accurately, and avoid stale badge leaks across projects', async ({ page, request }) => {
  const massiveDir = initGitProject('massive');
  fs.writeFileSync(path.join(massiveDir, 'README.md'), '# Massive Repo\n');
  execFileSync('git', ['add', '.'], { cwd: massiveDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: massiveDir });
  const bulkDir = path.join(massiveDir, 'bulk');
  fs.mkdirSync(bulkDir, { recursive: true });
  for (let i = 0; i < 600; i++) {
    fs.writeFileSync(path.join(bulkDir, `file-${String(i).padStart(4, '0')}.ts`), `export const n = ${i};\n`);
  }

  const cleanDir = initGitProject('clean');
  fs.writeFileSync(path.join(cleanDir, 'README.md'), '# Clean Repo\n');
  execFileSync('git', ['add', '.'], { cwd: cleanDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: cleanDir });

  const massiveRes = await request.post('/api/projects', { data: { name: token('insp-massive'), path: massiveDir } });
  expect(massiveRes.ok()).toBeTruthy();
  const massiveProj = await massiveRes.json();

  const cleanRes = await request.post('/api/projects', { data: { name: token('insp-clean'), path: cleanDir } });
  expect(cleanRes.ok()).toBeTruthy();
  const cleanProj = await cleanRes.json();

  const { task, session } = await createFakeTask(request, massiveProj.id, '大仓库虚拟列表', '');

  await page.goto('/');
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();
  await pane(page, 0).locator('.xterm-helper-textarea').waitFor({ state: 'attached' });

  const massiveGroup = page.locator(`[data-testid="project-group"][data-project-id="${massiveProj.id}"]`);
  await expect(massiveGroup.getByTestId('project-dirty')).toHaveText('· 600');
  await massiveGroup.getByTestId('project-branch').click();

  const insp = page.getByTestId('inspector');
  await expect(insp).toBeVisible();
  await expect(insp.getByTestId('insp-dirty-count')).toHaveText('600');
  await expect(insp.getByTestId('insp-change-list')).toHaveClass(/\bis-virtual\b/);

  // Virtualization renders only visible slice + overscan, and >500 skips auto-picking a diff
  const domCount = await insp.getByTestId('change-entry').count();
  expect(domCount).toBeGreaterThan(0);
  expect(domCount).toBeLessThan(80);
  await expect(insp.getByTestId('insp-filepath')).toHaveCount(0);

  await page.waitForTimeout(250);
  const bodyBefore = (await pane(page, 0).locator('.pane-body').boundingBox())!;
  const ptyBefore = await page.evaluate((id) => (window as any).__wbTermSize(id), session.id);
  expect(ptyBefore).toBeTruthy();

  // Filter locates deep file and opens diff cleanly
  const filterInput = insp.getByTestId('change-filter-input');
  await filterInput.fill('file-0599.ts');
  await expect(insp.getByTestId('change-entry')).toHaveCount(1);
  await insp.locator('[data-testid="change-entry"][data-path="bulk/file-0599.ts"]').click();
  await expect(insp.getByTestId('insp-filepath')).toHaveText('bulk/file-0599.ts');
  await expect(insp.locator('.cm-content')).toContainText('export const n = 599;');

  // Switch rapidly to clean project -> badge clears and clean hint shows without leaking 600
  const select = insp.getByTestId('insp-project-select');
  await select.selectOption(cleanProj.id);
  await expect(insp).toHaveAttribute('data-project-id', cleanProj.id);
  await expect(insp.getByTestId('insp-dirty-count')).toHaveCount(0);
  await insp.getByTestId('insp-tab-changes').click();
  await expect(insp.getByTestId('insp-clean-hint')).toBeVisible();
  await expect(insp.getByTestId('insp-dirty-count')).toHaveCount(0);

  // Switch rapidly back to massive project -> dirty badge is 600 and clean hint never appears
  await select.selectOption(massiveProj.id);
  await expect(insp).toHaveAttribute('data-project-id', massiveProj.id);
  await expect(insp.getByTestId('insp-clean-hint')).toHaveCount(0);
  await expect(insp.getByTestId('insp-dirty-count')).toHaveText('600');
  await expect(insp.getByTestId('insp-change-list')).toBeVisible();
  await expect(insp.getByTestId('insp-clean-hint')).toHaveCount(0);

  const bodyAfter = (await pane(page, 0).locator('.pane-body').boundingBox())!;
  const ptyAfter = await page.evaluate((id) => (window as any).__wbTermSize(id), session.id);
  expect(Math.abs(bodyAfter.width - bodyBefore.width)).toBeLessThan(0.5);
  expect(Math.abs(bodyAfter.height - bodyBefore.height)).toBeLessThan(0.5);
  expect(ptyAfter).toEqual(ptyBefore);

  await request.delete(`/api/tasks/${task.id}`);
  await request.delete(`/api/projects/${massiveProj.id}`);
  await request.delete(`/api/projects/${cleanProj.id}`);
});

test('review popover and pane header rename work cleanly in inspect layout without focus loop or pageerror', async ({ page, request }) => {
  const dir = initGitProject('review-focus');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Review Focus Test\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

  const projRes = await request.post('/api/projects', { data: { name: token('insp-review-focus'), path: dir } });
  expect(projRes.ok()).toBeTruthy();
  const project = await projRes.json();

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const { task, session } = await createFakeTask(request, project.id, '文件模式验收下拉测试', 'echo review-dropdown-ok');

  await page.goto('/');
  await expect(row(page, session.id).getByTestId('status')).toHaveText('待验收', { timeout: 15_000 });
  await row(page, session.id).click();
  await pane(page, 0).locator('.xterm-helper-textarea').waitFor({ state: 'attached' });

  await page.getByTestId('layout-inspect').click();
  const insp = page.getByTestId('inspector');
  await expect(insp).toBeVisible();

  const p0 = pane(page, 0);
  await p0.getByTestId('review-toggle').click();
  const pop = p0.getByTestId('review-popover');
  await expect(pop).toBeVisible();
  expect(pageErrors).toEqual([]);

  await expect(pop.getByTestId('review-feedback')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(pop.getByTestId('review-forward')).toBeFocused();
  // Cross App's 1s `now` tick and ensure focus stays on the selected menu item rather than looping or jumping back.
  await page.waitForTimeout(1200);
  await expect(pop.getByTestId('review-forward')).toBeFocused();

  await pop.getByTestId('review-expand').click();
  await expect(pop.getByTestId('review-body')).toContainText('review-dropdown-ok');

  await page.keyboard.press('Escape');
  await expect(pop).toHaveCount(0);
  await expect(p0.locator('.xterm-helper-textarea')).toBeFocused();

  await p0.getByTestId('pane-rename').click();
  const titleInput = p0.getByTestId('title-input');
  await expect(titleInput).toBeVisible();
  await expect(titleInput).toBeFocused();
  await titleInput.fill('文件模式改名不丢焦');
  await titleInput.press('Enter');
  await expect(p0.getByTestId('pane-title')).toHaveText('文件模式改名不丢焦');

  await insp.getByTestId('insp-tab-files').click();
  await expect(p0.locator('.xterm-helper-textarea')).not.toBeFocused();
  const bodyBox = (await p0.locator('.pane-body').boundingBox())!;
  await page.mouse.click(bodyBox.x + 20, bodyBox.y + 20);
  await expect(p0.locator('.xterm-helper-textarea')).toBeFocused();

  expect(pageErrors).toEqual([]);

  await request.delete(`/api/tasks/${task.id}`);
  await request.delete(`/api/projects/${project.id}`);
});

test('Inspector sidebar drags to resize, compacts when narrow, drags-to-collapse while preserving width, persists across reload, and adapts in narrow viewports', async ({ page, request }) => {
  const shotDir = path.join(OUT, 'side-resize');
  fs.mkdirSync(shotDir, { recursive: true });

  const dir = initGitProject('side-resize');
  fs.mkdirSync(path.join(dir, 'docs', 'content', 'v1', 'zh'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs', 'growth', 'weekly'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'content', 'v1', 'export-formats.md'), '# Export\nline 1\nline 2\n');
  fs.writeFileSync(path.join(dir, 'docs', 'content', 'v1', 'zh', 'export-formats.md'), '# 导出格式\nline 1\n');
  fs.writeFileSync(path.join(dir, 'docs', 'growth', 'posting-paths.md'), '# Paths\nold\n');
  fs.writeFileSync(path.join(dir, 'docs', 'SESSION_HANDOFF_LONG_FILENAME.md'), '# Handoff\nalpha\n');
  fs.writeFileSync(path.join(dir, 'scripts', 'funnel-report.mjs'), 'export const run = () => 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

  // Create realistic dirty files matching the multi-folder changes list layout.
  fs.writeFileSync(path.join(dir, 'docs', 'content', 'v1', 'export-formats.md'), '# Export\nline 1 updated\nline 2\nline 3\n');
  fs.writeFileSync(path.join(dir, 'docs', 'content', 'v1', 'zh', 'export-formats.md'), '# 导出格式\nline 1 已更新\n');
  fs.writeFileSync(path.join(dir, 'docs', 'growth', 'posting-paths.md'), '# Paths\nnew path 1\nnew path 2\n');
  fs.writeFileSync(path.join(dir, 'docs', 'growth', 'weekly', '2026-W48.md'), '# Weekly W48\n' + 'item\n'.repeat(12));
  fs.writeFileSync(path.join(dir, 'docs', 'SESSION_HANDOFF_LONG_FILENAME.md'), '# Handoff\nalpha\nbeta\ngamma\n');
  fs.writeFileSync(path.join(dir, 'scripts', 'funnel-report.mjs'), 'export const run = () => 2;\n');

  const project = await (await request.post('/api/projects', { data: { name: token('insp-resize'), path: dir } })).json();
  const { task, session } = await createFakeTask(request, project.id, '侧栏缩放验收', '');

  await page.goto('/');
  await page.evaluate(() => {
    localStorage.removeItem('wb.inspSideOpen');
    localStorage.removeItem('wb.inspSideWidth');
  });
  await page.reload();
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();
  await page.getByTestId('layout-inspect').click();

  const insp = page.getByTestId('inspector');
  const side = insp.getByTestId('insp-side');
  const main = insp.getByTestId('insp-main');
  const resizer = insp.getByTestId('insp-side-resizer');
  const toggleBtn = insp.getByTestId('insp-toggle-side');

  await expect(insp.getByTestId('insp-tab-changes')).toHaveAttribute('aria-selected', 'true');
  await expect(side).toBeVisible();
  await expect(insp.getByTestId('change-entry')).toHaveCount(6);

  const remPx = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
  const bodyLeft = async () => (await insp.locator('.insp-body').boundingBox())!.x;
  const sideWidth = async () => (await side.boundingBox())!.width;
  const mainWidth = async () => (await main.boundingBox())!.width;

  // 1. Default width is 12.75rem and numstat chips are visible.
  await expect.poll(sideWidth).toBeCloseTo(12.75 * remPx, 0);
  const firstNumstat = insp.locator('.change-numstat').first();
  await expect(firstNumstat).toBeVisible();
  const initialMainW = await mainWidth();

  const dragResizerToRem = async (targetRem: number) => {
    const b = (await resizer.boundingBox())!;
    const left = await bodyLeft();
    await page.mouse.move(b.x + b.width / 2, b.y + 120);
    await page.mouse.down();
    await page.mouse.move(left + targetRem * remPx, b.y + 140, { steps: 6 });
    await page.mouse.up();
  };

  // 2. Drag narrower to 8.5rem -> enters compact container query (hides numstat, widens main area).
  await dragResizerToRem(8.5);
  await expect.poll(sideWidth).toBeCloseTo(8.5 * remPx, 0);
  await expect(firstNumstat).toBeHidden();
  expect(await mainWidth()).toBeGreaterThan(initialMainW + 50);
  await insp.screenshot({ path: path.join(shotDir, '01-narrow-side-changes.png') });

  // Files tab inherits the narrow width and hides Ctrl+P kbd hint cleanly.
  await insp.getByTestId('insp-tab-files').click();
  await expect(insp.locator('.tree-search-bar kbd')).toBeHidden();
  await insp.locator('[data-testid="tree-entry"][data-path="docs"]').click();
  await insp.locator('[data-testid="tree-entry"][data-path="docs/content"]').click();
  await insp.screenshot({ path: path.join(shotDir, '02-narrow-side-files.png') });

  // 3. Drag wider to 18rem -> numstat returns and width persists across reload.
  await insp.getByTestId('insp-tab-changes').click();
  await dragResizerToRem(18);
  await expect.poll(sideWidth).toBeCloseTo(18 * remPx, 0);
  await expect(firstNumstat).toBeVisible();

  await page.reload();
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();
  await page.getByTestId('layout-inspect').click();
  await expect(side).toBeVisible();
  await expect.poll(sideWidth).toBeCloseTo(18 * remPx, 0);

  // 4. Double-clicking resizer restores default 12.75rem.
  await resizer.dblclick();
  await expect.poll(sideWidth).toBeCloseTo(12.75 * remPx, 0);

  // 5. Drag wider to 16rem, then drag all the way left past collapse threshold (< 4.5rem):
  //    shows "松手收起" badge mid-drag, collapses on release, persists across reload,
  //    and re-expanding restores the pre-collapse 16rem width (not 7.5rem).
  await dragResizerToRem(16);
  await expect.poll(sideWidth).toBeCloseTo(16 * remPx, 0);
  const rb = (await resizer.boundingBox())!;
  const left = await bodyLeft();
  await page.mouse.move(rb.x + rb.width / 2, rb.y + 120);
  await page.mouse.down();
  await page.mouse.move(left + 2.5 * remPx, rb.y + 130, { steps: 8 });
  await expect(insp.getByTestId('insp-side-collapse-badge')).toBeVisible();
  await insp.screenshot({ path: path.join(shotDir, '03-drag-will-collapse.png') });
  await page.mouse.up();

  await expect(side).toHaveCount(0);
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
  const fullMainW = await mainWidth();
  const bodyW = (await insp.locator('.insp-body').boundingBox())!.width;
  expect(fullMainW).toBeGreaterThanOrEqual(bodyW - 2);
  await insp.screenshot({ path: path.join(shotDir, '04-collapsed-fullwidth.png') });

  // Persists collapsed state across reload.
  await page.reload();
  await expectStatus(page, session.id, 'idle');
  await row(page, session.id).click();
  await page.getByTestId('layout-inspect').click();
  await expect(side).toHaveCount(0);
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');

  // Re-expanding via active tab click restores the 16rem width.
  await insp.getByTestId('insp-tab-changes').click();
  await expect(side).toBeVisible();
  await expect.poll(sideWidth).toBeCloseTo(16 * remPx, 0);

  // 6. Alt+[ shortcut collapses and expands; collapsed empty-placeholder shows expand button on Files tab.
  await insp.getByTestId('insp-tab-files').click();
  await insp.focus();
  await page.keyboard.press('Alt+BracketLeft');
  await expect(side).toHaveCount(0);
  const expandBtn = insp.getByTestId('insp-expand-side');
  await expect(expandBtn).toBeVisible();
  await expandBtn.click();
  await expect(side).toBeVisible();

  // 7. Narrow viewport (900x680): even with a 16rem saved width, sidebar caps to <= 60% so main area stays usable
  //    and header buttons never clip out of viewport; collapsing gives full reading room.
  await insp.getByTestId('insp-tab-changes').click();
  await page.setViewportSize({ width: 900, height: 680 });
  const narrowBodyBox = (await insp.locator('.insp-body').boundingBox())!;
  const narrowSideBox = (await side.boundingBox())!;
  const narrowMainBox = (await main.boundingBox())!;
  expect(narrowSideBox.width).toBeLessThanOrEqual(narrowBodyBox.width * 0.6 + 1);
  expect(narrowMainBox.width).toBeGreaterThanOrEqual(narrowBodyBox.width * 0.4 - 2);
  const closeBox = (await insp.getByTestId('insp-close').boundingBox())!;
  expect(closeBox.x + closeBox.width).toBeLessThanOrEqual(900.5);
  await page.screenshot({ path: path.join(shotDir, '05-narrow-viewport-compact.png') });

  await toggleBtn.click();
  await expect(side).toHaveCount(0);
  await page.screenshot({ path: path.join(shotDir, '06-narrow-viewport-collapsed.png') });

  // Clean up persisted flags and test fixtures.
  await page.evaluate(() => {
    localStorage.removeItem('wb.inspSideOpen');
    localStorage.removeItem('wb.inspSideWidth');
  });
  await request.delete(`/api/tasks/${task.id}`);
  await request.delete(`/api/projects/${project.id}`);
});
