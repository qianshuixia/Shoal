import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CockpitGroupOverrideStore,
  buildProjectGrouping,
  loadCockpitConfig,
  loadCompiledMemoryForProject,
  parseProjectsRegistryContent,
  validatePlaybookParams,
} from './cockpitConfig.ts';

const tmpDirs: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoal-cockpit-cfg-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('cockpitConfig', () => {
  it('returns clean unconfigured state when cockpit.json does not exist', () => {
    const dir = mkTmp();
    const cfg = loadCockpitConfig(dir);
    expect(cfg.hasCockpitConfig).toBe(false);
    expect(cfg.configError).toBeUndefined();
    expect(cfg.connectors).toEqual([]);
    expect(cfg.playbooks).toEqual([]);
    expect(cfg.schedules).toEqual([]);
    const grouped = buildProjectGrouping([{ id: 'p1', name: 'Demo', path: dir, createdAt: 1 }], cfg);
    expect(grouped.hasProjectGroups).toBe(false);
  });

  it('stays fail-closed (hasCockpitConfig=true) when cockpit.json has syntax errors', () => {
    const dir = mkTmp();
    fs.writeFileSync(path.join(dir, 'cockpit.json'), '{ invalid json', 'utf8');
    const cfg = loadCockpitConfig(dir);
    expect(cfg.hasCockpitConfig).toBe(true);
    expect(cfg.configError).toBeTruthy();
    expect(cfg.playbooks).toEqual([]);
  });

  it('parses restricted YAML projects.yaml with inline arrays, block extra_paths, and comments', () => {
    const yaml = `
# comment header
version: 1
types:
  web-site: Web
projects:
  - id: alpha-site
    name: Alpha Site
    path: /tmp/alpha
    extra_paths:
      - /tmp/alpha-wt1
      - /tmp/alpha-wt2
    types: [web-site, seo]
    domain: alpha.example
    stage: growth
  - id: beta-tool
    name: "Beta: Tool"
    path: /tmp/beta
    group: tools
    types: [dev-tool]
`;
    const entries = parseProjectsRegistryContent(yaml, 'projects.yaml');
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      id: 'alpha-site',
      name: 'Alpha Site',
      path: '/tmp/alpha',
      extraPaths: ['/tmp/alpha-wt1', '/tmp/alpha-wt2'],
      types: ['web-site', 'seo'],
      domain: 'alpha.example',
      stage: 'growth',
    });
    expect(entries[1]).toMatchObject({
      id: 'beta-tool',
      name: 'Beta: Tool',
      group: 'tools',
    });
  });

  it('maps Shoal projects via canonical realpath + extra_paths without mutating store', () => {
    const dir = mkTmp();
    const repoA = path.join(dir, 'repo-a');
    const repoAWt = path.join(dir, 'repo-a-wt');
    const repoB = path.join(dir, 'repo-b');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoAWt, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    const regFile = path.join(dir, 'projects.yaml');
    fs.writeFileSync(
      regFile,
      `version: 1
projects:
  - id: alpha
    name: Alpha
    path: ${repoA.replaceAll('\\', '/')}
    extra_paths:
      - ${repoAWt.replaceAll('\\', '/')}
    types: [web-site]
    stage: growth
  - id: beta
    name: Beta
    path: ${repoB.replaceAll('\\', '/')}
    types: [dev-tool]
`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        projectsRegistry: {
          path: regFile,
          defaultGroup: { id: 'other', name: '其他', order: 99 },
          groups: [
            { id: 'web', name: '站群', order: 1, matchTypes: ['web-site'] },
            { id: 'tools', name: '工具', order: 2, matchTypes: ['dev-tool'] },
          ],
        },
      }),
      'utf8',
    );

    const cfg = loadCockpitConfig(dir);
    expect(cfg.hasCockpitConfig).toBe(true);
    expect(cfg.warnings).toEqual([]);

    const grouped = buildProjectGrouping(
      [{ id: 'shoal-p1', name: 'Alpha Worktree', path: repoAWt, createdAt: 1 }],
      cfg,
    );
    expect(grouped.hasProjectGroups).toBe(true);
    expect(grouped.projectLinks['shoal-p1']).toMatchObject({
      groupId: 'web',
      registryId: 'alpha',
      stage: 'growth',
    });
    const toolsGroup = grouped.groups.find(g => g.id === 'tools');
    expect(toolsGroup?.unregisteredProjects.map(p => p.registryId)).toEqual(['beta']);
  });

  it('enforces Phase 1 guardrails: rejects CLI schedules, free-text cli_session params, and untargeted exclusive scripts', () => {
    const dir = mkTmp();
    fs.writeFileSync(
      path.join(dir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        playbooks: [
          {
            id: 'bad-cli-freetext',
            name: 'Bad CLI',
            kind: 'cli_session',
            riskLevel: 'write-local',
            agent: 'codex',
            promptTemplate: '{{free}}',
            allowMobile: true,
            paramsSchema: [{ name: 'free', label: 'Free', type: 'string', required: true }],
          },
          {
            id: 'good-cli',
            name: 'Good CLI',
            kind: 'cli_session',
            riskLevel: 'write-local',
            agent: 'codex',
            promptTemplate: 'Run {{mode}}',
            allowMobile: true,
            paramsSchema: [
              { name: 'projectId', label: 'Project', type: 'projectId', required: true },
              { name: 'mode', label: 'Mode', type: 'string', enum: ['T+7', 'T+14'], required: true },
            ],
          },
          {
            id: 'bad-exclusive-no-target',
            name: 'No Lock Target',
            kind: 'script',
            riskLevel: 'write-local',
            command: ['node', 'x.mjs'],
          },
          {
            id: 'good-read',
            name: 'Good Read',
            kind: 'script',
            riskLevel: 'read',
            command: ['node', 'r.mjs'],
            allowMobile: true,
            paramsSchema: [{ name: 'date', label: 'Date', type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }],
          },
        ],
        schedules: [
          { id: 'bad-sched-cli', name: 'No CLI cron', cron: '0 9 * * *', playbookId: 'good-cli' },
          { id: 'good-sched', name: 'Read cron', cron: '0 9 * * *', playbookId: 'good-read' },
        ],
      }),
      'utf8',
    );
    const cfg = loadCockpitConfig(dir);
    expect(cfg.playbooksById.has('bad-cli-freetext')).toBe(false);
    expect(cfg.playbooksById.has('bad-exclusive-no-target')).toBe(false);
    expect(cfg.playbooksById.has('good-cli')).toBe(true);
    expect(cfg.playbooksById.has('good-read')).toBe(true);
    expect(cfg.schedulesById.has('bad-sched-cli')).toBe(false);
    expect(cfg.schedulesById.has('good-sched')).toBe(true);
    expect(cfg.warnings.length).toBeGreaterThanOrEqual(3);

    expect(() =>
      validatePlaybookParams(cfg.playbooksById.get('good-read')!, { date: '2026-06-01', extra: 1 }),
    ).toThrow(/未知参数/);
    expect(validatePlaybookParams(cfg.playbooksById.get('good-read')!, { date: '2026-06-01' })).toEqual({
      date: '2026-06-01',
    });
  });

  it('loads compiledMemory deterministically (global first, project second), maps extra_paths, and truncates over 6KB cleanly', () => {
    const dir = mkTmp();
    const repoA = path.join(dir, 'repo-a');
    const repoAWt = path.join(dir, 'repo-a-wt');
    const compiledDir = path.join(dir, 'compiled');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoAWt, { recursive: true });
    fs.mkdirSync(compiledDir, { recursive: true });

    const regFile = path.join(dir, 'projects.yaml');
    fs.writeFileSync(
      regFile,
      `version: 1
projects:
  - id: alpha-site
    name: Alpha
    path: ${repoA.replaceAll('\\', '/')}
    extra_paths:
      - ${repoAWt.replaceAll('\\', '/')}
    types: [web-site]
`,
      'utf8',
    );
    fs.writeFileSync(path.join(compiledDir, 'global.md'), '# Global Rules\n- Rule G1\n', 'utf8');
    fs.writeFileSync(path.join(compiledDir, 'project-alpha-site.md'), '# Alpha Rules\n- Rule A1\n', 'utf8');

    fs.writeFileSync(
      path.join(dir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        projectsRegistry: { path: regFile, groups: [] },
        compiledMemory: { dir: compiledDir, maxTotalBytes: 6144, enabled: true },
      }),
      'utf8',
    );

    const cfg = loadCockpitConfig(dir);
    const m1 = loadCompiledMemoryForProject(repoAWt, cfg);
    const m2 = loadCompiledMemoryForProject(repoA, cfg);
    expect(m1).not.toBeNull();
    expect(m1!.files).toEqual(['global.md', 'project-alpha-site.md']);
    expect(m1!.projectId).toBe('alpha-site');
    expect(m1!.truncated).toBe(false);
    expect(m1!.text.indexOf('# Global Rules')).toBeLessThan(m1!.text.indexOf('# Alpha Rules'));
    // Byte-identical across repeated reads (zero dynamic timestamps)
    expect(m1!.text).toBe(m2!.text);

    // Over-6KB truncation test (default 6144 bytes)
    const bigLines = Array.from({ length: 160 }, (_, i) => `- 经验条目 ${String(i + 1).padStart(3, '0')}：中文测试内容用于验证按整行 UTF-8 截断不破坏多字节字符。`).join('\n');
    fs.writeFileSync(path.join(compiledDir, 'project-alpha-site.md'), `# Alpha Big\n${bigLines}\n`, 'utf8');
    const capped1 = loadCompiledMemoryForProject(repoA, cfg);
    const capped2 = loadCompiledMemoryForProject(repoA, cfg);
    expect(capped1).not.toBeNull();
    expect(capped1!.truncated).toBe(true);
    expect(capped1!.totalBytes).toBeLessThanOrEqual(6144);
    expect(Buffer.byteLength(capped1!.text, 'utf8')).toBe(capped1!.totalBytes);
    expect(capped1!.text).toContain('确定性截断');
    expect(capped1!.text).toBe(capped2!.text);
    expect(capped1!.warnings.some(w => w.includes('6144'))).toBe(true);
  });

  it('blocks symlink escape and path traversal in compiledMemory, and stays silent when unconfigured or missing', () => {
    const dir = mkTmp();
    const repoBad = path.join(dir, 'repo-bad');
    const repoSym = path.join(dir, 'repo-sym');
    const compiledDir = path.join(dir, 'compiled');
    const secretFile = path.join(dir, 'secret-outside.md');
    fs.mkdirSync(repoBad, { recursive: true });
    fs.mkdirSync(repoSym, { recursive: true });
    fs.mkdirSync(compiledDir, { recursive: true });
    fs.writeFileSync(secretFile, 'TOP_SECRET_OUTSIDE_CONTENT', 'utf8');
    fs.writeFileSync(path.join(compiledDir, 'global.md'), '# Global OK\n', 'utf8');

    // Clean environment without cockpit.json -> 100% silent null
    const cleanCfg = loadCockpitConfig(mkTmp());
    expect(loadCompiledMemoryForProject(repoSym, cleanCfg)).toBeNull();

    // Create symlink pointing outside compiledDir (skip assertion only if OS forbids symlinks entirely)
    let symlinkCreated = false;
    try {
      fs.symlinkSync(secretFile, path.join(compiledDir, 'project-sym-proj.md'));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const regFile = path.join(dir, 'projects.yaml');
    fs.writeFileSync(
      regFile,
      `version: 1
projects:
  - id: ../secret-outside
    name: TraversalAttempt
    path: ${repoBad.replaceAll('\\', '/')}
  - id: sym-proj
    name: SymlinkProj
    path: ${repoSym.replaceAll('\\', '/')}
`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        projectsRegistry: { path: regFile, groups: [] },
        compiledMemory: { dir: compiledDir, enabled: true },
      }),
      'utf8',
    );

    const cfg = loadCockpitConfig(dir);
    // Traversal ID rejected by strict allowlist
    const badRes = loadCompiledMemoryForProject(repoBad, cfg);
    expect(badRes?.text).toBe('# Global OK');
    expect(badRes?.text).not.toContain('TOP_SECRET_OUTSIDE_CONTENT');
    expect(badRes?.warnings.some(w => w.includes('非法字符'))).toBe(true);

    if (symlinkCreated) {
      const symRes = loadCompiledMemoryForProject(repoSym, cfg);
      expect(symRes?.text).toBe('# Global OK');
      expect(symRes?.text).not.toContain('TOP_SECRET_OUTSIDE_CONTENT');
      expect(symRes?.warnings.some(w => w.includes('越界'))).toBe(true);
    }

    // Oversized single file (> 256KB) is skipped cleanly without OOM
    fs.writeFileSync(path.join(compiledDir, 'global.md'), 'X'.repeat(300 * 1024), 'utf8');
    const hugeRes = loadCompiledMemoryForProject(repoSym, cfg);
    expect(hugeRes?.text).toBe('');
    expect(hugeRes?.warnings.some(w => w.includes('体积超过'))).toBe(true);

    // Missing compiled dir -> silent null
    fs.writeFileSync(
      path.join(dir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        compiledMemory: { dir: path.join(dir, 'does-not-exist'), enabled: true },
      }),
      'utf8',
    );
    expect(loadCompiledMemoryForProject(repoSym, loadCockpitConfig(dir))).toBeNull();
  });

  it('supports editable & draggable project group overrides without modifying read-only projects.yaml', () => {
    const dir = mkTmp();
    const repoA = path.join(dir, 'site-a');
    const repoB = path.join(dir, 'miner-b');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'cockpit.json'),
      JSON.stringify({
        version: 1,
        projectsRegistry: {
          path: path.join(dir, 'projects.yaml'),
          defaultGroup: { id: 'infra', name: '底座工具', order: 2 },
          groups: [
            { id: 'growth', name: '出海站', order: 1, matchPathPrefix: [repoA, repoB] },
            { id: 'infra', name: '底座工具', order: 2 },
          ],
        },
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'projects.yaml'), 'version: 1\nprojects: []\n', 'utf8');

    const cfg = loadCockpitConfig(dir);
    const projects = [
      { id: 'pA', name: 'Site A', path: repoA, createdAt: 1 },
      { id: 'pB', name: 'Miner B', path: repoB, createdAt: 2 },
    ];
    const store = new CockpitGroupOverrideStore(dir);

    // Initially both match 'growth'
    let grp = buildProjectGrouping(projects, cfg, store.get());
    expect(grp.projectLinks.pB.groupId).toBe('growth');

    // Drag pB into 'infra', rename 'infra' -> '底层底座与工具', create custom group, reorder, and reload from disk
    store.assignProject({ projectId: 'pB', projectPath: repoB, targetGroupId: 'infra', currentGroups: grp.groups });
    grp = buildProjectGrouping(projects, cfg, store.get());
    expect(grp.projectLinks.pB.groupId).toBe('infra');

    store.renameGroup('infra', '底层底座与工具', grp.groups);
    const custom = store.createGroup('实验孵化', grp.groups);
    grp = buildProjectGrouping(projects, cfg, store.get());
    store.reorderGroups([custom.id, 'infra', 'growth'], grp.groups);

    // Reload store from disk to verify persistence
    const reloaded = new CockpitGroupOverrideStore(dir);
    const grp2 = buildProjectGrouping(projects, cfg, reloaded.get());
    expect(grp2.groups.map(g => g.name)).toEqual(['实验孵化', '底层底座与工具', '出海站']);
    expect(grp2.projectLinks.pB.groupId).toBe('infra');
    expect(grp2.projectLinks.pB.groupName).toBe('底层底座与工具');

    // Deleting custom group succeeds cleanly
    reloaded.deleteGroup(custom.id, grp2.groups);
    const grp3 = buildProjectGrouping(projects, cfg, reloaded.get());
    expect(grp3.groups.map(g => g.id)).toEqual(['infra', 'growth']);
  });
});
