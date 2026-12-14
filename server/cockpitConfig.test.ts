import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildProjectGrouping,
  loadCockpitConfig,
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
});
