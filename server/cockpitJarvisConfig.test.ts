import { describe, expect, it } from 'vitest';
import { classifyWithSource, DEFAULT_JARVIS_CONFIG, findJarvisSource, parseJarvisConfig } from './cockpitJarvisConfig.ts';

describe('jarvis config', () => {
  it('ships neutral defaults: no sources, review, study files or plugin links', () => {
    expect(parseJarvisConfig(undefined, [])).toBe(DEFAULT_JARVIS_CONFIG);
    expect(DEFAULT_JARVIS_CONFIG).toMatchObject({ sources: [], study: [], siteProbe: {} });
    expect(DEFAULT_JARVIS_CONFIG.review).toBeUndefined();
  });

  it('skips broken entries with a warning instead of failing the whole file', () => {
    const warnings: string[] = [];
    const cfg = parseJarvisConfig({
      sources: [{ id: 'no-match' }, { id: 'bad-re', sourceIds: ['a'], pattern: '(' }, { id: 'bad-re', sourceIds: ['b'] }, { id: 'cockpit', sourceIds: ['c'] }],
      study: [{ id: 'no-file' }],
    }, warnings);
    expect(cfg.sources.map(s => s.id)).toEqual(['bad-re']);
    expect(cfg.sources[0].pattern).toBeUndefined();
    expect(cfg.study).toEqual([]);
    expect(warnings).toHaveLength(5);
    expect(parseJarvisConfig('x', warnings)).toBe(DEFAULT_JARVIS_CONFIG);
  });

  it('matches by connector or card id and lets the first matching rule pick route, playbook and label', () => {
    const cfg = parseJarvisConfig({
      sources: [{
        id: 'hub', sourceIds: ['hub'], cardIds: ['hub-*'], tones: ['danger'], cardSeverities: [], urgentBadges: ['P0'], badges: ['P0'], urgentFromCard: false,
        pluginId: 'hub', pluginRoute: '#home', playbookId: 'fix', launchLabel: '处理',
        rules: [{ category: 'review_due', pattern: '到期', pluginRoute: '#review', playbookId: 'review', launchLabel: '复盘', useReviewProject: true }],
      }],
    }, []);
    expect(findJarvisSource(cfg, { sourceId: 'x', id: 'HUB-1' })?.id).toBe('hub');
    expect(findJarvisSource(cfg, { sourceId: 'hub2', id: 'x' })).toBeUndefined();
    const src = cfg.sources[0];
    expect(classifyWithSource(src, { severity: 'urgent' }, { title: '一切正常' }).include).toBe(false);
    expect(classifyWithSource(src, {}, { title: '今日到期' })).toMatchObject({
      include: true, category: 'review_due', severity: 'warn', pluginRoute: '#review', playbookId: 'review', launchLabel: '复盘', useReviewProject: true,
    });
    expect(classifyWithSource(src, {}, { title: '坏了', badge: 'P0' })).toMatchObject({
      include: true, category: 'exception', severity: 'urgent', pluginRoute: '#home', playbookId: 'fix',
    });
    expect(classifyWithSource(src, {}, { title: '今日到期', category: 'radar' }).useReviewProject).toBeUndefined();
  });

  it('files items listed only because the whole card warns as routine unless the item itself is flagged', () => {
    const src = parseJarvisConfig({
      sources: [{ id: 'plan', sourceIds: ['plan'], cardSeverities: ['warn'], badges: ['缺稿'], tones: ['warn'] }],
    }, []).sources[0];
    const card = { severity: 'warn' };
    for (const tone of ['neutral', 'ok', 'info']) {
      expect(classifyWithSource(src, card, { title: '计划中', tone })).toMatchObject({ include: true, severity: 'info' });
    }
    expect(classifyWithSource(src, card, { title: '没写 tone' }).severity).toBe('warn');
    expect(classifyWithSource(src, card, { title: '该写了', tone: 'warn' }).severity).toBe('warn');
    expect(classifyWithSource(src, card, { title: '明天发', tone: 'neutral', badge: '缺稿' }).severity).toBe('warn');
    expect(classifyWithSource(src, card, { title: '断更', tone: 'danger' }).severity).toBe('urgent');
  });
});
