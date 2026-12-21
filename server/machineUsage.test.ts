import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usageCacheHitRate, usageTotal } from '../shared/protocol.ts';
import { estimateCountsCost, lookupModelPrice, normalizeModelSlug } from '../shared/pricing.ts';
import { createApp } from './http.ts';
import { SessionManager } from './sessions.ts';
import { createFileStore } from './store.ts';
import { createUsage, normPath } from './usage.ts';
import { MachineUsageEngine } from './machineUsageEngine.ts';
import { createMachineUsage } from './machineUsage.ts';
import { looksLikeLocalPath, sanitizeUsageLabel } from './usageParsers.ts';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function writeFile(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function emptySource() {
  return { sessions: () => [], tasks: () => [], projects: () => [] };
}

describe('shared/pricing.ts — honest API equivalent pricing', () => {
  it('normalizes provider prefixes, effort & date suffixes and prices verified public models', () => {
    expect(normalizeModelSlug('openrouter/anthropic/claude-opus-4-6-20260501')).toBe('claude-opus-4-6-20260501');
    expect(normalizeModelSlug('openai-codex/gpt-5.4:thinking')).toBe('gpt-5.4');
    expect(lookupModelPrice('anthropic/claude-sonnet-4-5-20250929').matchKind).toBe('alias');
    expect(lookupModelPrice('gpt-5.4').matchKind).toBe('exact');
    expect(lookupModelPrice('deepseek-chat').matchKind).toBe('exact');
    expect(lookupModelPrice('kimi-for-coding').matchKind).toBe('exact');
  });

  it('strictly marks unpriced preview/internal models as unpriced without fabricating prices', () => {
    for (const m of ['gemini-4-neon', 'gemini-4-hydrogen-medium', 'claude-opus-5-5-high', '<synthetic>', '']) {
      const r = lookupModelPrice(m);
      expect(r.price).toBeNull();
      expect(r.matchKind).toBe('unpriced');
    }
  });

  it('excludes unallocated tokens from costUsd and usageCacheHitRate', () => {
    const counts = { input: 1000, output: 500, cacheRead: 9000, cacheWrite: 0, reasoning: 0, requests: 1, unallocated: 50_000 };
    expect(usageTotal(counts)).toBe(60_500);
    // Cache hit rate only uses exact input side: 9000 / (1000 + 9000) = 0.9
    expect(usageCacheHitRate(counts)).toBeCloseTo(0.9, 6);
    const est = estimateCountsCost('claude-sonnet-4-5', counts);
    expect(est.pricedTokens).toBe(10_500);
    expect(est.unpricedTokens).toBe(50_000);
    expect(est.costUsd).toBeCloseTo((1000 * 3 + 500 * 15 + 9000 * 0.3) / 1_000_000, 8);
  });
});

describe('usage.ts — Pi backfill, Claude last-snapshot merge, AGY v.model', () => {
  it('recovers Pi usage when pre-existing usage.json had offset at EOF and 0 buckets (piBackfilled)', () => {
    const stateDir = makeTmp('shoal-pi-bf-');
    const piFile = normPath(path.join(stateDir, 'pi-sess.jsonl'));
    const t0 = Date.parse('2026-12-18T10:00:00.000Z');
    const content = [
      JSON.stringify({ type: 'session', id: 'pi-s1', cwd: stateDir }),
      JSON.stringify({ type: 'model_change', provider: 'openai', modelId: 'gpt-5.4' }),
      JSON.stringify({
        type: 'message',
        id: 'm-1',
        timestamp: new Date(t0 + 1000).toISOString(),
        message: { role: 'assistant', provider: 'openai', model: 'gpt-5.4', usage: { input: 400, output: 120, cacheRead: 2000, cacheWrite: 0, reasoning: 40 } },
      }),
    ].join('\n') + '\n';
    writeFile(piFile, content);
    const fileSize = fs.statSync(piFile).size;

    // Simulate broken historical usage.json where Pi file offset reached EOF with 0 buckets & done=true
    writeFile(path.join(stateDir, 'usage.json'), JSON.stringify({
      version: 1,
      eventsOffset: 0,
      sessions: {
        s1: { agent: 'pi', taskId: 't1', start: t0 - 5000, lastAt: t0 + 5000, end: t0 + 6000, done: true, files: [piFile], models: [] },
      },
      files: { [piFile]: { offset: fileSize } },
      seen: [],
      tasks: { t1: { title: 'Pi 任务', projectId: 'p1' } },
      projects: { p1: 'Demo' },
      buckets: {},
    }));

    const usage = createUsage({ stateDir, source: emptySource(), now: () => t0 + 10_000 });
    const rep = usage.report(null, null);
    expect(rep.total.input).toBe(400);
    expect(rep.total.output).toBe(120);
    expect(rep.total.cacheRead).toBe(2000);
    expect(rep.total.requests).toBe(1);
    expect(rep.byAgent.find((a) => a.key === 'pi')?.requests).toBe(1);
  });

  it('uses last-snapshot replacement for Claude streaming message.id and extracts AGY v.model', () => {
    const stateDir = makeTmp('shoal-claude-snap-');
    const claudeFile = normPath(path.join(stateDir, 'c.jsonl'));
    const agyFile = normPath(path.join(stateDir, 'brain', 'conv-1', '.system_generated', 'logs', 'transcript_full.jsonl'));
    const t0 = Date.parse('2026-12-19T12:00:00.000Z');

    writeFile(claudeFile, [
      JSON.stringify({ type: 'assistant', timestamp: new Date(t0 + 1000).toISOString(), message: { id: 'msg_stream_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 12, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } } }),
      JSON.stringify({ type: 'assistant', timestamp: new Date(t0 + 2000).toISOString(), message: { id: 'msg_stream_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 850, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } } }),
    ].join('\n') + '\n');

    writeFile(agyFile, [
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, created_at: new Date(t0 + 3000).toISOString(), model: 'gemini-3-pro-preview', input_tokens: 200, cache_read_tokens: 1000, output_tokens: 90 }),
    ].join('\n') + '\n');

    const usage = createUsage({
      stateDir,
      source: {
        sessions: () => [
          { id: 'sc', agent: 'claude', taskId: 'tc', startedAt: t0, status: 'idle', statusSince: t0, transcriptPath: claudeFile } as any,
          { id: 'sa', agent: 'agy', taskId: 'ta', startedAt: t0, status: 'idle', statusSince: t0, transcriptPath: agyFile } as any,
        ],
        tasks: () => [
          { id: 'tc', title: 'C', projectId: 'p1' } as any,
          { id: 'ta', title: 'A', projectId: 'p1' } as any,
        ],
        projects: () => [{ id: 'p1', name: 'Proj', path: stateDir } as any],
      },
      now: () => t0 + 10_000,
    });

    const rep = usage.report(null, null);
    const cRow = rep.byModel.find((m) => m.key === 'claude-sonnet-4-5');
    expect(cRow?.output).toBe(850); // final snapshot, NOT first snapshot 12!
    expect(cRow?.requests).toBe(1);
    const aRow = rep.byModel.find((m) => m.key === 'gemini-3-pro-preview');
    expect(aRow?.input).toBe(200);
    expect(aRow?.cacheRead).toBe(1000);
    expect(aRow?.output).toBe(90);
  });
});

describe('MachineUsageEngine — all 8 sources, dedup, T3 residual, forks, TZ, lossless rescan', () => {
  it('parses all 8 native CLI formats accurately (including streaming Zstd, Kimi usage.record-only, Gemini tool, Factory replace, DSH cacheWrite)', async () => {
    const stateDir = makeTmp('shoal-eng-state-');
    const homeDir = makeTmp('shoal-eng-home-');
    const tBase = Date.parse('2026-12-18T08:00:00.000Z');

    // 1. Claude (streaming snapshot growth + resume duplicate across 2 files)
    const cMain = path.join(homeDir, '.claude', 'projects', 'proj-a', 'sess-1.jsonl');
    const cResume = path.join(homeDir, '.claude', 'projects', 'proj-a', 'sess-2.jsonl');
    writeFile(cMain, [
      JSON.stringify({ type: 'user', cwd: 'G:\\Workspace\\demo-app', message: { content: 'Inspect C:\\Users\\Admin\\secret.ts please' } }),
      JSON.stringify({ type: 'assistant', timestamp: new Date(tBase).toISOString(), message: { id: 'cm_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 } } }),
      JSON.stringify({ type: 'assistant', timestamp: new Date(tBase + 1000).toISOString(), message: { id: 'cm_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 250, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 } } }),
    ].join('\n') + '\n');
    // Resumed copy repeats cm_1 -> MUST NOT double-count!
    writeFile(cResume, [
      JSON.stringify({ type: 'assistant', timestamp: new Date(tBase + 1000).toISOString(), message: { id: 'cm_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 250, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 } } }),
    ].join('\n') + '\n');

    // 2. Codex (.jsonl.zst inside sessions/ with legacy cumulative drop 100 -> 20 -> 100!)
    const tid = '11111111-2222-3333-4444-555555555555';
    const codexZstPath = path.join(homeDir, '.codex', 'sessions', '2026', '12', '18', `rollout-2026-12-18-${tid}.jsonl.zst`);
    const codexLines = [
      JSON.stringify({ type: 'session_meta', payload: { id: tid, cwd: 'G:\\Workspace\\codex-proj' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
      JSON.stringify({ type: 'event_msg', timestamp: new Date(tBase + 10_000).toISOString(), payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100 }, last_token_usage: { input_tokens: 80, cached_input_tokens: 30, output_tokens: 20 } } } }),
      // Duplicate heartbeat (same total 100) -> skipped
      JSON.stringify({ type: 'event_msg', timestamp: new Date(tBase + 11_000).toISOString(), payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100 }, last_token_usage: { input_tokens: 80, cached_input_tokens: 30, output_tokens: 20 } } } }),
      // Cumulative drops to 20 -> counted
      JSON.stringify({ type: 'event_msg', timestamp: new Date(tBase + 20_000).toISOString(), payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 20 }, last_token_usage: { input_tokens: 15, cached_input_tokens: 0, output_tokens: 5 } } } }),
      // Cumulative returns to 100 -> distinct request, MUST be counted (not swallowed!)
      JSON.stringify({ type: 'event_msg', timestamp: new Date(tBase + 30_000).toISOString(), payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100 }, last_token_usage: { input_tokens: 60, cached_input_tokens: 10, output_tokens: 20 } } } }),
    ].join('\n') + '\n';
    writeFile(codexZstPath, zlib.zstdCompressSync(Buffer.from(codexLines, 'utf8')));

    // 3. AGY
    const agyLog = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'conv-abc', '.system_generated', 'logs', 'transcript_full.jsonl');
    writeFile(agyLog, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: new Date(tBase + 40_000).toISOString(), model: 'gemini-4-neon', input_tokens: 300, cache_read_tokens: 700, output_tokens: 100 }) + '\n');

    // 4. Pi CLI
    const piLog = path.join(homeDir, '.pi', 'agent', 'sessions', 'proj-pi', 's1.jsonl');
    writeFile(piLog, JSON.stringify({ type: 'message', id: 'pm1', timestamp: new Date(tBase + 50_000).toISOString(), message: { role: 'assistant', provider: 'anthropic', model: 'claude-haiku-4-5', usage: { input: 50, output: 30, cacheRead: 200, cacheWrite: 10, reasoning: 5 } } }) + '\n');

    // 5. Kimi Code (usage.record ONLY; conflicting step.end must be ignored!)
    writeFile(path.join(homeDir, '.kimi-code', 'workspaces.json'), JSON.stringify({ workspaces: { ws1: { root: 'G:/Workspace/kimi-proj', name: 'kimi-proj' } } }));
    writeFile(path.join(homeDir, '.kimi-code', 'sessions', 'ks1', 'state.json'), JSON.stringify({ workspace_id: 'ws1', title: 'Kimi Run' }));
    writeFile(path.join(homeDir, '.kimi-code', 'sessions', 'ks1', 'agents', 'main', 'wire.jsonl'), [
      JSON.stringify({ type: 'usage.record', id: 'kr1', time: tBase + 60_000, model: 'kimi-for-coding', usage: { inputOther: 120, inputCacheRead: 800, inputCacheCreation: 40, output: 60 } }),
      JSON.stringify({ type: 'step.end', time: tBase + 60_000, usage: { inputOther: 9999, output: 9999 } }),
    ].join('\n') + '\n');

    // 6. Gemini CLI (non-zero tool tokens + cached + thoughts)
    writeFile(path.join(homeDir, '.gemini', 'tmp', 'hash1', 'chats', 'session-g1.json'), JSON.stringify({
      sessionId: 'g1',
      messages: [
        { id: 'gm1', timestamp: new Date(tBase + 70_000).toISOString(), model: 'gemini-2.5-pro', tokens: { input: 500, cached: 300, tool: 75, output: 40, thoughts: 25, total: 640 } },
      ],
    }));

    // 7. Factory Droid (session replace semantics)
    const droidFile = path.join(homeDir, '.factory', 'sessions', 'proj-f', 'fd-1.settings.json');
    writeFile(droidFile, JSON.stringify({
      model: 'claude-sonnet-4-5',
      providerLockTimestamp: new Date(tBase + 80_000).toISOString(),
      tokenUsage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 200, cacheCreationTokens: 20, thinkingTokens: 10 },
    }));

    // 8. DeepSeek Harness (.jsonl.zstd with cacheWrite)
    const dshFile = path.join(homeDir, '.dsh', 'sessions', 'dsh-s1', 'session.v4.jsonl.zstd');
    const dshRaw = [
      JSON.stringify({ type: 'session/created', data: { cwd: 'G:\\Workspace\\dsh-proj', model: 'deepseek-chat' } }),
      JSON.stringify({ type: 'assistant/message', seq: 1, time: tBase + 90_000, data: { message: { id: 'dm1', role: 'assistant' }, usage: { inputTokens: 200, outputTokens: 80, cacheReadTokens: 500, cacheWriteTokens: 30, totalTokens: 810 } } }),
    ].join('\n') + '\n';
    writeFile(dshFile, zlib.zstdCompressSync(Buffer.from(dshRaw, 'utf8')));

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => tBase + 120_000 });
    await engine.scan({ mode: 'full' });

    const rep = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null);
    expect(rep.byAgent.map((a) => a.key).sort()).toEqual(['agy', 'claude', 'codex', 'droid', 'dsh', 'gemini', 'kimi', 'pi']);

    // Verify Claude deduplicated across resume + kept final output 250
    const cl = rep.byAgent.find((a) => a.key === 'claude')!;
    expect(cl.requests).toBe(1);
    expect(cl.output).toBe(250);
    expect(usageTotal(cl)).toBe(100 + 250 + 400 + 50);

    // Verify Codex kept all 3 real requests (80+20, 15+5, 60+20 = 200 total, input=50+15+50=115, cacheRead=40, output=45)
    const cx = rep.byAgent.find((a) => a.key === 'codex')!;
    expect(cx.requests).toBe(3);
    expect(cx.input).toBe(115);
    expect(cx.cacheRead).toBe(40);
    expect(cx.output).toBe(45);

    // Verify Kimi ignored step.end
    const km = rep.byAgent.find((a) => a.key === 'kimi')!;
    expect(km.requests).toBe(1);
    expect(usageTotal(km)).toBe(120 + 800 + 40 + 60);

    // Verify Gemini mapped tool -> input (500-300+75=275), cacheRead=300, output=40+25=65, reasoning=25
    const gm = rep.byAgent.find((a) => a.key === 'gemini')!;
    expect(gm.input).toBe(275);
    expect(gm.cacheRead).toBe(300);
    expect(gm.output).toBe(65);
    expect(gm.reasoning).toBe(25);

    // Verify DSH cacheWrite + total
    const ds = rep.byAgent.find((a) => a.key === 'dsh')!;
    expect(ds.input).toBe(200);
    expect(ds.cacheRead).toBe(500);
    expect(ds.cacheWrite).toBe(30);
    expect(ds.output).toBe(80);

    // Verify Factory session replace semantics: overwrite settings.json with larger numbers -> MUST replace, not add!
    writeFile(droidFile, JSON.stringify({
      model: 'claude-sonnet-4-5',
      providerLockTimestamp: new Date(tBase + 80_000).toISOString(),
      tokenUsage: { inputTokens: 300, outputTokens: 90, cacheReadTokens: 600, cacheCreationTokens: 20, thinkingTokens: 15 },
    }));
    // Bump mtime explicitly so incremental scan detects update
    const nextMtime = new Date(Date.now() + 5000);
    fs.utimesSync(droidFile, nextMtime, nextMtime);
    await engine.scan({ mode: 'incremental' });
    const rep2 = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null);
    const fd2 = rep2.byAgent.find((a) => a.key === 'droid')!;
    expect(fd2.input).toBe(300);
    expect(fd2.output).toBe(90);
    expect(fd2.cacheRead).toBe(600);

    // Verify privacy path sanitization on Day drill-down titles & projectKey
    const dayRes = engine.queryDay({ day: '2026-12-18', scope: 'all', tz: 'UTC' }, null);
    for (const s of dayRes.sessions) {
      expect(looksLikeLocalPath(s.projectKey)).toBe(false);
      expect(looksLikeLocalPath(s.title)).toBe(false);
    }

    // Verify lossless verify rescan: delete Kimi file from disk -> verify rescan MUST preserve Kimi historical data!
    fs.rmSync(path.join(homeDir, '.kimi-code', 'sessions', 'ks1', 'agents', 'main', 'wire.jsonl'));
    await engine.rescan({ mode: 'verify' });
    const rep3 = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null);
    const kmAfter = rep3.byAgent.find((a) => a.key === 'kimi')!;
    expect(usageTotal(kmAfter)).toBe(1020);

    engine.close();
  });

  it('handles T3 residual (Claude stats-cache partial + Codex state_5 unverified forks) and exact Asia/Kathmandu & sub-slot boundaries', async () => {
    const stateDir = makeTmp('shoal-t3-tz-');
    const homeDir = makeTmp('shoal-t3-home-');

    // Claude stats-cache has 100 tokens on 2026-01-15, while exact JSONL only recovers 10 (input+output)
    writeFile(path.join(homeDir, '.claude', 'stats-cache.json'), JSON.stringify({
      dailyModelTokens: [{ date: '2026-01-15', tokensByModel: { 'claude-sonnet-4-5': 100 } }],
    }));
    writeFile(path.join(homeDir, '.claude', 'projects', 'p', 's.jsonl'), [
      JSON.stringify({ type: 'assistant', timestamp: '2026-01-15T10:00:00.000Z', message: { id: 'c_part_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 6, output_tokens: 4, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 } } }),
      // Asia/Kathmandu (+05:45): 2026-06-10T18:20:00Z = 2026-06-11 00:05:00 local!
      JSON.stringify({ type: 'assistant', timestamp: '2026-06-10T18:20:00.000Z', message: { id: 'c_ktm_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
      // Same 15-min slot (18:15..18:30) but 1 minute later at 18:21:00Z
      JSON.stringify({ type: 'assistant', timestamp: '2026-06-10T18:21:00.000Z', message: { id: 'c_ktm_2', model: 'claude-sonnet-4-5', usage: { input_tokens: 300, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
    ].join('\n') + '\n');

    // Codex state_5.sqlite: 1 root missing rollout (backfilled into unallocated) + 1 forked subagent missing rollout (isolated in unverifiedForkTokens!)
    const stateDbPath = path.join(homeDir, '.codex', 'state_5.sqlite');
    fs.mkdirSync(path.dirname(stateDbPath), { recursive: true });
    const cdb = new DatabaseSync(stateDbPath);
    cdb.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, tokens_used INTEGER, cwd TEXT, source TEXT, title TEXT);
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
    `);
    const tsSec = Math.floor(Date.parse('2026-02-01T12:00:00Z') / 1000);
    cdb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('root-1', '/gone/root-1.jsonl', tsSec, tsSec, 5000, 'G:\\Workspace\\a', 'cli', 'Root Task');
    cdb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('fork-1', '/gone/fork-1.jsonl', tsSec, tsSec, 1_080_000_000, 'G:\\Workspace\\a', '{"subagent":{"thread_spawn":{}}}', 'Forked Subagent');
    cdb.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?)').run('root-1', 'fork-1');
    cdb.close();

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => Date.parse('2026-06-12T00:00:00Z') });
    await engine.scan({ mode: 'full' });

    // 1. Check Claude stats-cache residual: 6+4=10 exact + 50 cache + 90 residual unallocated = 150 total on 2026-01-15
    const janDay = engine.queryDay({ day: '2026-01-15', scope: 'all', tz: 'UTC' }, null);
    expect(janDay.total.input).toBe(6);
    expect(janDay.total.output).toBe(4);
    expect(janDay.total.cacheRead).toBe(50);
    expect(janDay.total.unallocated).toBe(90);

    // 2. Check Codex fork honesty: root-1 (5,000) is in headline unallocated, fork-1 (1.08B) is isolated in unverifiedForkTokens!
    const allRep = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null);
    const cx = allRep.byAgent.find((a) => a.key === 'codex')!;
    expect(usageTotal(cx)).toBe(5000);
    expect(allRep.summary?.unverifiedForkCount).toBe(1);
    expect(allRep.summary?.unverifiedForkTokens).toBe(1_080_000_000);

    // 3. Check Asia/Kathmandu (+05:45): 2026-06-10T18:20Z MUST land on 2026-06-11, NOT 2026-06-10!
    const ktmRep = engine.queryReport({ from: Date.parse('2026-06-10T00:00:00Z'), to: Date.parse('2026-06-12T00:00:00Z'), scope: 'all', tz: 'Asia/Kathmandu' }, null);
    expect(ktmRep.daily?.some((d) => d.day === '2026-06-10')).toBe(false);
    const ktm11 = ktmRep.daily?.find((d) => d.day === '2026-06-11');
    expect(ktm11 && usageTotal(ktm11)).toBe(120 + 350);

    // 4. Check sub-15-min boundary: [18:20:30Z, 18:22:00Z) MUST include ONLY 18:21:00Z (350), excluding 18:20:00Z (120)!
    const subSlot = engine.queryReport({
      from: Date.parse('2026-06-10T18:20:30.000Z'),
      to: Date.parse('2026-06-10T18:22:00.000Z'),
      scope: 'all',
      tz: 'UTC',
    }, null);
    expect(usageTotal(subSlot.total)).toBe(350);
    expect(subSlot.total.requests).toBe(1);

    engine.close();
  });

  it('runs real worker_threads RPC end-to-end with WAL checkpoint & clean close', async () => {
    const stateDir = makeTmp('shoal-worker-state-');
    const homeDir = makeTmp('shoal-worker-home-');
    const t0 = Date.parse('2026-12-19T09:00:00.000Z');
    writeFile(path.join(homeDir, '.claude', 'projects', 'p1', 'w1.jsonl'), JSON.stringify({
      type: 'assistant',
      timestamp: new Date(t0).toISOString(),
      message: { id: 'wk_1', model: 'claude-opus-4-6', usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 } },
    }) + '\n');

    const usage = createUsage({ stateDir, source: emptySource(), now: () => t0 + 1000 });
    const mu = createMachineUsage({ stateDir, usage, getSettings: () => null, homeDir, env: {} });
    try {
      const idx = await mu.scan('full');
      expect(idx.ready).toBe(true);
      const rep = await mu.report({ from: null, to: null, scope: 'all', tz: 'UTC' });
      expect(usageTotal(rep.total)).toBe(6200);
      expect(rep.summary?.costUsd).toBeGreaterThan(0);
      const hm = await mu.heatmap({ scope: 'all', tz: 'UTC', days: 30 });
      expect(hm.totalTokens).toBe(6200);
      expect(hm.activeDays).toBe(1);
    } finally {
      await mu.close();
    }
    expect(fs.existsSync(path.join(stateDir, 'usage-index.sqlite'))).toBe(true);
    // Verify telemetry() stays strictly Shoal-only (never leaks external usage)
    expect(usageTotal(usage.telemetry(true).today)).toBe(0);
  });

  it('retracts previously External events on late Shoal hook claim (zero double-count) and auto-recovers corrupt SQLite', async () => {
    const stateDir = makeTmp('shoal-retract-state-');
    const homeDir = makeTmp('shoal-retract-home-');
    const t0 = Date.parse('2026-12-19T14:00:00.000Z');
    const claudeFile = normPath(path.join(homeDir, '.claude', 'projects', 'p', 'late.jsonl'));
    writeFile(claudeFile, JSON.stringify({
      type: 'assistant',
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { id: 'cm_late_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 500, output_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } },
    }) + '\n');

    // Step 1: Engine scans file BEFORE Shoal hook arrives -> ingested as external (1700 tokens)
    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 5000 });
    await engine.scan({ mode: 'full' });
    const before = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null);
    expect(usageTotal(before.total)).toBe(1700);

    // Step 2: Late hook arrives in usage.ts claiming the same file & session window
    const usage = createUsage({
      stateDir,
      source: {
        sessions: () => [{ id: 's-late', agent: 'claude', taskId: 't-late', startedAt: t0, status: 'idle', statusSince: t0, transcriptPath: claudeFile } as any],
        tasks: () => [{ id: 't-late', title: 'Late Task', projectId: 'p1' } as any],
        projects: () => [{ id: 'p1', name: 'P1', path: stateDir } as any],
      },
      now: () => t0 + 6000,
    });
    const snap = usage.ownershipSnapshot(true);
    const afterAll = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap);
    const afterShoal = engine.queryReport({ from: null, to: null, scope: 'shoal', tz: 'UTC' }, snap);
    expect(usageTotal(afterShoal.total)).toBe(1700);
    expect(usageTotal(afterAll.total)).toBe(1700); // retracted from external -> ZERO double-count!
    expect(afterAll.total.requests).toBe(1);
    engine.close();

    // Step 3: Corrupt SQLite bytes -> auto-quarantine & rebuild cleanly
    const dbFile = path.join(stateDir, 'usage-index.sqlite');
    fs.writeFileSync(dbFile, 'NOT A VALID SQLITE FILE CORRUPT GARBAGE');
    const recovered = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 9000 });
    await recovered.scan({ mode: 'full' });
    const recRep = recovered.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap);
    expect(usageTotal(recRep.total)).toBe(1700);
    const quarantined = fs.readdirSync(stateDir).some((n) => n.startsWith('usage-index.sqlite.corrupt-'));
    expect(quarantined).toBe(true);
    recovered.close();
  });

  it('sanitizes Windows and POSIX local paths cleanly (including paths with spaces and /srv/)', () => {
    const clean1 = sanitizeUsageLabel('Check C:\\Users\\Admin\\secret\\app.ts and /Users/me/private.env');
    expect(clean1).not.toContain('C:\\Users');
    expect(clean1).not.toContain('/Users/me');
    const clean2 = sanitizeUsageLabel('Inspect C:\\Program Files\\My Secret App\\config.json and /srv/prod-db/secrets.env');
    expect(clean2).not.toContain('Secret App');
    expect(clean2).not.toContain('/srv/prod-db');
    expect(looksLikeLocalPath('G:\\Workspace\\agent-workbench')).toBe(true);
    expect(looksLikeLocalPath('/srv/app/run')).toBe(true);
    expect(looksLikeLocalPath('修复侧边栏样式')).toBe(false);
  });
});

describe('R1 P0/P1 regression suite — ledger integrity, tz, privacy & pricing', () => {
  it('[P0-9] resists Object.prototype pollution (constructor/toString/__proto__) and rejects unknown private aliases', () => {
    for (const evil of [
      'constructor',
      'toString',
      'valueOf',
      '__proto__',
      'hasOwnProperty',
      'gemini-3-pro-private-test',
      'gemini-2.5-flash-internal-exp',
      'kimi-k2-private',
      'claude-sonnet-4-5-secret-preview',
    ]) {
      const r = lookupModelPrice(evil);
      expect(r.price).toBeNull();
      expect(r.matchKind).toBe('unpriced');
      const est = estimateCountsCost(evil, { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1 });
      expect(est.costUsd).toBeNull();
      expect(Number.isNaN(est.costUsd)).toBe(false);
    }
    // Official date/preview suffixes remain priced
    expect(lookupModelPrice('claude-sonnet-4-5-20250929').matchKind).toBe('alias');
    expect(lookupModelPrice('gemini-3-pro-preview').matchKind).toBe('exact');
    expect(lookupModelPrice('gemini-3-pro-20260101').matchKind).toBe('alias');
    expect(lookupModelPrice('kimi-k2-0905-preview').matchKind).toBe('exact');
    expect(lookupModelPrice('kimi-k2-20260101').matchKind).toBe('alias');
  });

  it('[P0-1] process restart with reset shoalGen still retracts late-claimed events via shoalEpoch (zero double-count)', async () => {
    const stateDir = makeTmp('shoal-p01-state-');
    const homeDir = makeTmp('shoal-p01-home-');
    const t0 = Date.parse('2026-12-19T15:00:00.000Z');
    const claudeFile = normPath(path.join(homeDir, '.claude', 'projects', 'p', 'restart.jsonl'));
    writeFile(claudeFile, JSON.stringify({
      type: 'assistant',
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { id: 'p01_msg_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + '\n');

    // Run 1: Engine ingests file as external & persists high synced_shoal_gen = 500 under old epoch
    const eng1 = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 2000 });
    await eng1.scan({ mode: 'full' });
    const oldSnap = createUsage({ stateDir, source: emptySource(), now: () => t0 + 2000 }).ownershipSnapshot(false);
    oldSnap.shoalEpoch = 'old-epoch-1';
    oldSnap.shoalGen = 500;
    eng1.syncShoalSnapshot(oldSnap);
    expect(usageTotal(eng1.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, oldSnap).total)).toBe(7);
    eng1.close();

    // Run 2 (Simulated process restart): new process has new shoalEpoch and low shoalGen = 1 claiming the file!
    const usage2 = createUsage({
      stateDir,
      source: {
        sessions: () => [{ id: 's-p01', agent: 'claude', taskId: 't-p01', startedAt: t0, status: 'idle', statusSince: t0, transcriptPath: claudeFile } as any],
        tasks: () => [{ id: 't-p01', title: 'Restart Task', projectId: 'p1' } as any],
        projects: () => [{ id: 'p1', name: 'P1', path: stateDir } as any],
      },
      now: () => t0 + 5000,
    });
    const newSnap = usage2.ownershipSnapshot(true);
    newSnap.shoalEpoch = 'new-epoch-2';
    newSnap.shoalGen = 1; // strictly less than persisted 500!

    const eng2 = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 6000 });
    const allRep = eng2.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, newSnap);
    const shoalRep = eng2.queryReport({ from: null, to: null, scope: 'shoal', tz: 'UTC' }, newSnap);
    expect(usageTotal(shoalRep.total)).toBe(7);
    expect(usageTotal(allRep.total)).toBe(7); // MUST NOT be 14!
    eng2.close();
  });

  it('[P0-2] backfills legacy Codex x2 keys without double-counting and retracts AGY strictly by exact agy_step', async () => {
    const stateDir = makeTmp('shoal-p02-state-');
    const homeDir = makeTmp('shoal-p02-home-');
    const t0 = Date.parse('2026-12-19T16:00:00.000Z');
    const hourMs = Math.floor(t0 / 3_600_000) * 3_600_000;

    // 1. Legacy Codex rollout already accounted in usage.json buckets (7 tokens) with offset=EOF and NO x2: key in seen!
    const tid = '22222222-3333-4444-5555-666666666666';
    const codexFile = normPath(path.join(homeDir, '.codex', 'sessions', '2026', '12', '19', `rollout-2026-12-19T16-00-00-${tid}.jsonl`));
    const codexBody = [
      JSON.stringify({ type: 'session_meta', payload: { id: tid, cwd: stateDir } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: new Date(t0 + 1000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 5, output_tokens: 2, cached_input_tokens: 0, reasoning_output_tokens: 0 },
            total_token_usage: { total_tokens: 7 },
          },
        },
      }),
    ].join('\n') + '\n';
    writeFile(codexFile, codexBody);
    const codexSize = fs.statSync(codexFile).size;

    // 2. AGY transcript inside a Shoal session window with step 1 (7 tokens, IN agyRanges) AND step 2 (13 tokens, NOT in agyRanges!)
    const agyConv = 'aaaa1111-bbbb-2222-cccc-333344445555';
    const agyFile = normPath(path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', agyConv, '.system_generated', 'logs', 'transcript_full.jsonl'));
    const agyBody = [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 2000).toISOString(),
        model: 'gemini-3-pro',
        input_tokens: 5,
        output_tokens: 2,
        cache_read_tokens: 0,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 3000).toISOString(),
        model: 'gemini-3-pro',
        input_tokens: 10,
        output_tokens: 3,
        cache_read_tokens: 0,
      }),
    ].join('\n') + '\n';
    writeFile(agyFile, agyBody);
    const agySize = fs.statSync(agyFile).size;

    writeFile(path.join(stateDir, 'usage.json'), JSON.stringify({
      version: 1,
      eventsOffset: 0,
      sessions: {
        sCodex: { agent: 'codex', taskId: 't-cx', start: t0 - 1000, lastAt: t0 + 5000, end: t0 + 6000, done: true, files: [codexFile], models: ['gpt-5.4'] },
        sAgy: { agent: 'agy', taskId: 't-ag', start: t0 - 1000, lastAt: t0 + 5000, end: t0 + 6000, done: true, files: [agyFile], models: ['gemini-3-pro'] },
      },
      files: {
        [codexFile]: { offset: codexSize, model: 'gpt-5.4', lastTotal: 7 },
        [agyFile]: { offset: agySize, agyRanges: [[1, 1]] }, // ONLY step 1 was counted by usage.ts!
      },
      seen: [], // Legacy Codex x2 key missing!
      tasks: {
        't-cx': { title: 'Legacy Codex', projectId: 'p1' },
        't-ag': { title: 'Partial AGY', projectId: 'p1' },
      },
      projects: { p1: 'Demo' },
      buckets: {
        [`${hourMs}|codex|gpt-5.4|t-cx`]: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1 },
        [`${hourMs}|agy|gemini-3-pro|t-ag`]: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1 },
      },
    }));

    const usage = createUsage({ stateDir, source: emptySource(), now: () => t0 + 10_000 });
    const snap = usage.ownershipSnapshot(true);

    // Step A: Engine scans WITHOUT snapshot first (both step 1 and step 2 ingested as external -> 20 tokens)
    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 12_000 });
    await engine.scan({ mode: 'full' });
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).byAgent.find((a) => a.key === 'agy')!)).toBe(20);

    // Step B: Sync Shoal snapshot -> Codex legacy event retracted (stays 7, NOT 14); AGY step 1 retracted, step 2 PRESERVED (7 + 13 = 20, NOT 7!)
    const allRep = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap);
    const cxRow = allRep.byAgent.find((a) => a.key === 'codex')!;
    const agyRow = allRep.byAgent.find((a) => a.key === 'agy')!;
    expect(usageTotal(cxRow)).toBe(7); // NOT 14!
    expect(usageTotal(agyRow)).toBe(20); // 7 from usage.ts step 1 + 13 preserved step 2!
    engine.close();
  });

  it('[P0-3] active streaming Claude session upgraded mid-stream keeps claudeSnapshots and advances to final 21', () => {
    const stateDir = makeTmp('shoal-p03-state-');
    const t0 = Date.parse('2026-12-19T17:00:00.000Z');
    const hourMs = Math.floor(t0 / 3_600_000) * 3_600_000;
    const claudeFile = normPath(path.join(stateDir, 'stream.jsonl'));

    // Before upgrade: message already streamed 1 -> 5, usage.json only counted initial 1 (in seen) and offset=EOF, session still ACTIVE (done=false)
    const initial = [
      JSON.stringify({ type: 'assistant', timestamp: new Date(t0 + 1000).toISOString(), message: { id: 'msg_stream_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
      JSON.stringify({ type: 'assistant', timestamp: new Date(t0 + 2000).toISOString(), message: { id: 'msg_stream_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
    ].join('\n') + '\n';
    writeFile(claudeFile, initial);
    const sizeBefore = fs.statSync(claudeFile).size;

    writeFile(path.join(stateDir, 'usage.json'), JSON.stringify({
      version: 1,
      eventsOffset: 0,
      sessions: {
        s1: { agent: 'claude', taskId: 't1', start: t0, lastAt: t0 + 3000, done: false, files: [claudeFile], models: ['claude-sonnet-4-5'] },
      },
      files: { [claudeFile]: { offset: sizeBefore } },
      seen: ['c:msg_stream_1'],
      tasks: { t1: { title: 'Streaming Task', projectId: 'p1' } },
      projects: { p1: 'Demo' },
      buckets: {
        [`${hourMs}|claude|claude-sonnet-4-5|t1`]: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1 },
      },
    }));

    // Step 1: Upgrade starts -> backfillClaudeSnapshots brings output 1 -> 5 AND saves active claudeSnapshots!
    const usage = createUsage({ stateDir, source: emptySource(), now: () => t0 + 4000 });
    expect(usage.report(null, null).total.output).toBe(5);

    // Step 2: Final streaming snapshot arrives with output = 21!
    fs.appendFileSync(claudeFile, JSON.stringify({
      type: 'assistant',
      timestamp: new Date(t0 + 5000).toISOString(),
      message: { id: 'msg_stream_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 21, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + '\n');
    usage.scan();
    const finalRep = usage.report(null, null);
    expect(finalRep.total.output).toBe(21); // MUST reach 21, NOT stuck at 5!
    expect(finalRep.total.requests).toBe(1);
  });

  it('[P0-4] deduplicates multi-CODEX_HOME archived roots, preserves Codex partial residual, and clears stale Claude T3 in same tx', async () => {
    const stateDir = makeTmp('shoal-p04-state-');
    const homeDir = makeTmp('shoal-p04-home-');
    const codexHome2 = makeTmp('shoal-p04-cx2-');
    const tsSec = Math.floor(Date.parse('2026-03-10T12:00:00Z') / 1000);

    // Same archived root thread 'root-dup' (80 tokens) appears in BOTH default ~/.codex AND custom CODEX_HOME!
    // Plus 'part-thread' (100 tokens in state_5, but on-disk rollout is truncated/corrupt after 30 tokens -> coverage_kind='partial'!)
    for (const root of [path.join(homeDir, '.codex'), codexHome2]) {
      const dbPath = path.join(root, 'state_5.sqlite');
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const cdb = new DatabaseSync(dbPath);
      cdb.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, tokens_used INTEGER, cwd TEXT, source TEXT, title TEXT);
        CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
      `);
      cdb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('root-dup', '/gone/root-dup.jsonl', tsSec, tsSec, 80, 'G:\\Workspace\\a', 'cli', 'Dup Root');
      cdb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('part-1111-2222-3333-444444444444', '/gone/part.jsonl', tsSec, tsSec, 100, 'G:\\Workspace\\a', 'cli', 'Partial Rollout');
      cdb.close();
    }

    // Write a corrupt/truncated zst file for part-1111... (fails clean complete flag, leaving 0 parsed -> partial -> full 100 residual!)
    const partZst = path.join(homeDir, '.codex', 'archived_sessions', 'rollout-2026-03-10T12-00-00-part-1111-2222-3333-444444444444.jsonl.zst');
    writeFile(partZst, Buffer.from('NOT-VALID-ZSTD-TRUNCATED'));

    // Also test Claude T3 same-tx invalidation: stats-cache says 100 on 2026-03-10; scan 1 has no JSONL -> T3 = 100; scan 2 adds exact 30 -> final = 100 (NOT 130)!
    writeFile(path.join(homeDir, '.claude', 'stats-cache.json'), JSON.stringify({
      dailyModelTokens: [{ date: '2026-03-10', tokensByModel: { 'claude-sonnet-4-5': 100 } }],
    }));

    const engine = new MachineUsageEngine({
      stateDir,
      homeDir,
      env: {},
      settings: { customClis: [{ id: 'codex-alt', name: 'Codex Alt', command: 'codex', env: { CODEX_HOME: codexHome2 }, enabled: true }] } as any,
      now: () => Date.parse('2026-03-11T00:00:00Z'),
    });
    await engine.scan({ mode: 'full' });

    const rep1 = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null);
    const cx1 = rep1.byAgent.find((a) => a.key === 'codex')!;
    // root-dup counted ONCE (80) + part-1111 residual (100) = 180 (NOT 80*2=160 and NOT part-1111 suppressed to 0!)
    expect(usageTotal(cx1)).toBe(180);
    expect(usageTotal(rep1.byAgent.find((a) => a.key === 'claude')!)).toBe(100);

    // Now write exact 30 tokens on 2026-03-10 and run incremental scan
    writeFile(path.join(homeDir, '.claude', 'projects', 'p', 'c.jsonl'), JSON.stringify({
      type: 'assistant',
      timestamp: '2026-03-10T12:00:00.000Z',
      message: { id: 'c_p04_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + '\n');
    await engine.scan({ mode: 'incremental' });
    const rep2 = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null);
    const cl2 = rep2.byAgent.find((a) => a.key === 'claude')!;
    expect(cl2.input + cl2.output).toBe(30);
    expect(cl2.unallocated).toBe(70);
    expect(usageTotal(cl2)).toBe(100); // exact 30 + residual 70 = 100 (NEVER 130!)
    engine.close();
  });

  it('[P0-5] verify rescan preserves corrupted on-disk file history, recovers from renameSync EPERM, and HTTP requires explicit rebuild confirm', async () => {
    const stateDir = makeTmp('shoal-p05-state-');
    const homeDir = makeTmp('shoal-p05-home-');
    const t0 = Date.parse('2026-12-19T18:00:00.000Z');
    const zstFile = path.join(homeDir, '.codex', 'archived_sessions', 'rollout-2026-12-19T18-00-00-99999999-8888-7777-6666-555555555555.jsonl.zst');
    const rawCodex = [
      JSON.stringify({ type: 'session_meta', payload: { id: '99999999-8888-7777-6666-555555555555', cwd: stateDir } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
      JSON.stringify({ type: 'event_msg', timestamp: new Date(t0).toISOString(), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 400, output_tokens: 100, cached_input_tokens: 0 }, total_token_usage: { total_tokens: 500 } } } }),
    ].join('\n') + '\n';
    writeFile(zstFile, zlib.zstdCompressSync(Buffer.from(rawCodex, 'utf8')));

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 1000 });
    await engine.scan({ mode: 'full' });
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).total)).toBe(500);

    // 1. Corrupt the on-disk zst file (still exists on disk, fails parse!) -> verify rescan MUST rescue prior 500 tokens!
    fs.writeFileSync(zstFile, Buffer.from('CORRUPTED_ZST_PAYLOAD'));
    await engine.rescan({ mode: 'verify' });
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).total)).toBe(500);

    // 2. Simulate Windows renameSync EPERM during swap -> rescan rejects, live DB is reopened cleanly for queries!
    const spy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      const err = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });
    await expect(engine.rescan({ mode: 'verify' })).rejects.toThrow(/EPERM/);
    spy.mockRestore();
    // Live connection MUST remain open and return 500 cleanly!
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).total)).toBe(500);
    engine.close();

    // 3. HTTP POST /api/usage/rescan with mode='rebuild_from_disk' requires confirm='REBUILD_FROM_DISK'
    const freePort = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        const p = typeof addr === 'object' && addr ? addr.port : 48917;
        probe.close(() => resolve(p));
      });
    });
    const store = createFileStore(path.join(stateDir, 'state.json'));
    const sessions = new SessionManager({ port: freePort, token: 'tok', stateDir });
    const usage = createUsage({ stateDir, source: store });
    const mu = createMachineUsage({ stateDir, usage, getSettings: () => null, homeDir, env: {} });
    const app = createApp({ port: freePort, token: 'tok', store, sessions, stateDir, usage, machineUsage: mu });
    await new Promise<void>((resolve) => app.server.listen(freePort, '127.0.0.1', resolve));
    const port = freePort;
    try {
      const bad = await fetch(`http://127.0.0.1:${port}/api/usage/rescan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({ mode: 'rebuild_from_disk' }),
      });
      expect(bad.status).toBe(400);

      const good = await fetch(`http://127.0.0.1:${port}/api/usage/rescan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({ mode: 'rebuild_from_disk', confirm: 'REBUILD_FROM_DISK' }),
      });
      expect(good.status).toBe(200);
    } finally {
      app.taskSearcher?.close();
      await app.cockpit?.shutdown();
      await mu.close();
      await new Promise<void>((resolve) => app.server.close(() => resolve()));
    }
  });

  it('[P0-6] Kimi truncation re-read does not double-count, and Factory cross-day/model replace retracts old date cleanly', async () => {
    const stateDir = makeTmp('shoal-p06-state-');
    const homeDir = makeTmp('shoal-p06-home-');
    const day1Ms = Date.parse('2026-12-18T10:00:00.000Z');
    const day2Ms = Date.parse('2026-12-19T10:00:00.000Z');

    // Kimi wire.jsonl with 2 records, then truncated to 1 record (triggers re-read from offset 0!)
    const kimiWire = path.join(homeDir, '.kimi-code', 'sessions', 'k-trunc', 'agents', 'main', 'wire.jsonl');
    const line1 = JSON.stringify({ type: 'usage.record', time: day1Ms, model: 'kimi-for-coding', usage: { inputOther: 5, output: 2, inputCacheRead: 0, inputCacheCreation: 0 } });
    const line2 = JSON.stringify({ type: 'usage.record', time: day1Ms + 2000, model: 'kimi-for-coding', usage: { inputOther: 30, output: 10, inputCacheRead: 0, inputCacheCreation: 0 } });
    writeFile(kimiWire, `${line1}\n${line2}\n`);

    // Factory settings.json on Day 1 with model A (1000 tokens)
    const droidSettings = path.join(homeDir, '.factory', 'sessions', 'proj-f', 'f-1.settings.json');
    writeFile(droidSettings, JSON.stringify({
      model: 'claude-sonnet-4-5',
      tokenUsage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0, thinkingTokens: 0 },
    }));
    fs.utimesSync(droidSettings, new Date(day1Ms), new Date(day1Ms));

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => day2Ms + 1000 });
    await engine.scan({ mode: 'full' });
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).byAgent.find((a) => a.key === 'kimi')!)).toBe(47);
    expect(usageTotal(engine.queryDay({ day: '2026-12-18', scope: 'all', tz: 'UTC', agent: 'droid' }, null).total)).toBe(1000);

    // Truncate Kimi to only line1 (size shrinks -> offset resets to 0!)
    writeFile(kimiWire, `${line1}\n`);
    // Overwrite Factory settings.json on Day 2 with model B (2500 tokens)
    writeFile(droidSettings, JSON.stringify({
      model: 'claude-opus-4-6',
      tokenUsage: { inputTokens: 2000, outputTokens: 500, cacheReadTokens: 0, cacheCreationTokens: 0, thinkingTokens: 0 },
    }));
    fs.utimesSync(droidSettings, new Date(day2Ms), new Date(day2Ms));

    await engine.scan({ mode: 'incremental' });
    const rep = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null);
    // Kimi line1 MUST NOT be double-counted (total remains 47, NOT 54!)
    expect(usageTotal(rep.byAgent.find((a) => a.key === 'kimi')!)).toBe(47);
    // Factory Day 1 MUST drop to 0, Day 2 MUST have 2500 under claude-opus-4-6!
    expect(usageTotal(engine.queryDay({ day: '2026-12-18', scope: 'all', tz: 'UTC', agent: 'droid' }, null).total)).toBe(0);
    const day2Droid = engine.queryDay({ day: '2026-12-19', scope: 'all', tz: 'UTC', agent: 'droid' }, null);
    expect(usageTotal(day2Droid.total)).toBe(2500);
    expect(day2Droid.sessions[0]?.models).toContain('claude-opus-4-6');
    engine.close();
  });

  it('[P0-7 & P1-5] aligns Asia/Kathmandu local hours, keeps Pacific/Kiritimati T3 report/day parity, and returns 0 sessions for empty sub-slot', async () => {
    const stateDir = makeTmp('shoal-p07-state-');
    const homeDir = makeTmp('shoal-p07-home-');
    writeFile(path.join(homeDir, '.claude', 'stats-cache.json'), JSON.stringify({
      dailyModelTokens: [{ date: '2026-01-15', tokensByModel: { 'claude-sonnet-4-5': 70 } }],
    }));
    writeFile(path.join(homeDir, '.claude', 'projects', 'p', 'tz.jsonl'), JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-10T18:20:00.000Z', // 2026-06-11 00:05:00 in Asia/Kathmandu (+05:45)
      message: { id: 'c_tz_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + '\n');

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => Date.parse('2026-06-12T00:00:00Z') });
    await engine.scan({ mode: 'full' });

    // 1. Asia/Kathmandu (+05:45) local hour start for 18:20Z MUST be 18:15Z (00:00 local), NOT 18:00Z!
    const ktmDayRep = engine.queryReport({
      from: Date.parse('2026-06-10T18:15:00.000Z'),
      to: Date.parse('2026-06-11T18:15:00.000Z'),
      scope: 'all',
      tz: 'Asia/Kathmandu',
    }, null);
    expect(ktmDayRep.hours).toHaveLength(1);
    expect(ktmDayRep.hours[0].t).toBe(Date.parse('2026-06-10T18:15:00.000Z'));

    // 2. Pacific/Kiritimati (+14:00) 2026-01-15: report total and day drawer MUST both show 70 unallocated!
    const kiriFrom = Date.parse('2026-01-14T10:00:00.000Z'); // 2026-01-15 00:00 +14:00
    const kiriTo = Date.parse('2026-01-15T10:00:00.000Z');
    const kiriRep = engine.queryReport({ from: kiriFrom, to: kiriTo, scope: 'all', tz: 'Pacific/Kiritimati' }, null);
    const kiriDay = engine.queryDay({ day: '2026-01-15', scope: 'all', tz: 'Pacific/Kiritimati' }, null);
    expect(kiriRep.total.unallocated).toBe(70);
    expect(kiriDay.total.unallocated).toBe(70);

    // 3. [P1-5] Empty sub-slot range [18:21:00Z, 18:22:00Z) inside the same 15-min slot as 18:20:00Z -> 0 sessions!
    const emptySub = engine.queryReport({
      from: Date.parse('2026-06-10T18:21:00.000Z'),
      to: Date.parse('2026-06-10T18:22:00.000Z'),
      scope: 'all',
      tz: 'UTC',
    }, null);
    expect(usageTotal(emptySub.total)).toBe(0);
    expect(emptySub.summary?.sessions).toBe(0);
    engine.close();
  });

  it('[P0-8] marks deleted historical Shoal projects as private: true across filters, byProject and day drilldown', async () => {
    const stateDir = makeTmp('shoal-p08-state-');
    const homeDir = makeTmp('shoal-p08-home-');
    const t0 = Date.parse('2026-12-19T12:00:00.000Z');
    const hourMs = Math.floor(t0 / 3_600_000) * 3_600_000;

    writeFile(path.join(stateDir, 'usage.json'), JSON.stringify({
      version: 1,
      eventsOffset: 0,
      sessions: {
        sDel: { agent: 'claude', taskId: 't-del', start: t0, lastAt: t0 + 1000, end: t0 + 2000, done: true, files: [], models: ['claude-sonnet-4-5'] },
      },
      files: {},
      seen: [],
      tasks: { 't-del': { title: 'Secret Deleted Task', projectId: 'p-deleted' } },
      projects: { 'p-deleted': 'Confidential-Client-Repo' },
      buckets: {
        [`${hourMs}|claude|claude-sonnet-4-5|t-del`]: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1 },
      },
    }));

    // Live source has NO 'p-deleted' project (deleted from workbench!)
    const usage = createUsage({ stateDir, source: emptySource(), now: () => t0 + 5000 });
    const snap = usage.ownershipSnapshot(true);
    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 6000 });

    const rep = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap);
    const delFilter = rep.filters?.projects.find((p) => p.key === 'p-deleted');
    const delRow = rep.byProject.find((p) => p.key === 'p-deleted');
    expect(delFilter?.private).toBe(true);
    expect(delRow?.private).toBe(true);
    expect(delRow?.deleted).toBe(true);

    const dayRes = engine.queryDay({ day: '2026-12-19', scope: 'all', tz: 'UTC' }, snap);
    const delSess = dayRes.sessions.find((s) => s.taskId === 't-del');
    expect(delSess?.projectPrivate).toBe(true);
    engine.close();
  });
});

describe('R2 deep-audit regression suite — shadow ID remap, mid-scan gen, mixed Codex, AGY v1, corrupt JSONL, Kimi trim & TZ', () => {
  it('[R2-P0-A & P0-5] verify rescan with multiple files (corrupt plain JSONL file_id < healthy file_id) avoids ID collision and recomputes T3 once', async () => {
    const stateDir = makeTmp('shoal-r2-shadow-state-');
    const homeDir = makeTmp('shoal-r2-shadow-home-');
    const day = '2026-04-12';
    const fileA = path.join(homeDir, '.claude', 'projects', 'p', 'a-first.jsonl');
    const fileB = path.join(homeDir, '.claude', 'projects', 'p', 'b-second.jsonl');

    // stats-cache says 100 tokens for 2026-04-12
    writeFile(path.join(homeDir, '.claude', 'stats-cache.json'), JSON.stringify({
      dailyModelTokens: [{ date: day, tokensByModel: { 'claude-sonnet-4-5': 100 } }],
    }));
    // File A (will get file_id = 1, event_id = 1): 70 tokens
    writeFile(fileA, JSON.stringify({
      type: 'assistant',
      timestamp: `${day}T10:00:00.000Z`,
      message: { id: 'msg_a1', model: 'claude-sonnet-4-5', usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + '\n');
    // File B (will get file_id = 2, event_id = 2): 30 tokens
    writeFile(fileB, JSON.stringify({
      type: 'assistant',
      timestamp: `${day}T11:00:00.000Z`,
      message: { id: 'msg_b1', model: 'claude-sonnet-4-5', usage: { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + '\n');

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, localTz: 'UTC', now: () => Date.parse('2026-04-13T00:00:00Z') });
    await engine.scan({ mode: 'full' });
    const repBefore = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null);
    expect(usageTotal(repBefore.total)).toBe(100);
    expect(repBefore.total.unallocated ?? 0).toBe(0);

    // Corrupt File A (the LOWER file_id!) into broken plain JSONL ending with newline!
    fs.writeFileSync(fileA, '{"type":"assistant","message":{"id":"broken_truncated\nCORRUPT GARBAGE\n');

    // Verify rescan: shadow scans File B first (gets shadow file_id=1, event_id=1!), then rescues File A -> MUST NOT collide, MUST recompute T3!
    await engine.rescan({ mode: 'verify' });

    const repAfter = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null);
    const dayAfter = engine.queryDay({ day, scope: 'all', tz: 'UTC' }, null);
    expect(usageTotal(repAfter.total)).toBe(100); // NOT 170 and NOT 30!
    expect(repAfter.total.unallocated ?? 0).toBe(0); // T3 recomputed after rescuing File A (70+30=100 -> 0 residual!)
    expect(usageTotal(dayAfter.total)).toBe(100); // Drawer MUST match overview (NOT 30!)
    expect(dayAfter.sessions.length).toBe(2); // Both File A and File B intact in request_events!

    // Retracting File A via Shoal claim MUST NOT touch File B!
    const snap = createUsage({ stateDir, source: emptySource(), now: () => Date.parse('2026-04-13T00:00:00Z') }).ownershipSnapshot(false);
    snap.shoalGen = 10;
    snap.shoalKeys.push('c:msg_a1');
    const hourMs = Math.floor(Date.parse(`${day}T10:00:00.000Z`) / 3_600_000) * 3_600_000;
    snap.buckets[`${hourMs}|claude|claude-sonnet-4-5|t-a`] = { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1 };
    snap.tasks['t-a'] = { title: 'Task A', projectId: 'p1' };
    snap.projects.p1 = 'P1';
    const afterClaim = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap);
    expect(usageTotal(afterClaim.total)).toBe(100); // 70 Shoal + 30 File B intact!
    engine.close();
  });

  it('[R2-P0-1] mid-scan queryReport never double-counts newly claimed Shoal events while scanning is active', async () => {
    const stateDir = makeTmp('shoal-r2-midscan-state-');
    const homeDir = makeTmp('shoal-r2-midscan-home-');
    const t0 = Date.parse('2026-12-19T15:00:00.000Z');
    const claudeFile = normPath(path.join(homeDir, '.claude', 'projects', 'p', 'mid.jsonl'));
    writeFile(claudeFile, JSON.stringify({
      type: 'assistant',
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { id: 'mid_msg_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + '\n');

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 2000 });
    const usage0 = createUsage({ stateDir, source: emptySource(), now: () => t0 + 2000 });
    const snap0 = usage0.ownershipSnapshot(false);
    await engine.scan({ mode: 'full', snapshot: snap0 });
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap0).total)).toBe(7);

    // Late Shoal claim produces newer snapshot with the same 7 tokens
    const usage1 = createUsage({
      stateDir,
      source: {
        sessions: () => [{ id: 's-mid', agent: 'claude', taskId: 't-mid', startedAt: t0, status: 'idle', statusSince: t0, transcriptPath: claudeFile } as any],
        tasks: () => [{ id: 't-mid', title: 'Mid Task', projectId: 'p1' } as any],
        projects: () => [{ id: 'p1', name: 'P1', path: stateDir } as any],
      },
      now: () => t0 + 5000,
    });
    const snap1 = usage1.ownershipSnapshot(true);

    // Simulate active scan in progress when queryReport arrives with snap1
    (engine as unknown as { scanning: boolean }).scanning = true;
    const midRep = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap1);
    expect(usageTotal(midRep.total)).toBe(7); // MUST stay 7 (strict same-gen), NEVER 14!
    (engine as unknown as { scanning: boolean }).scanning = false;

    const postRep = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap1);
    expect(usageTotal(postRep.total)).toBe(7);
    engine.close();
  });

  it('[R2-P0-2] backfills mixed Codex rollout (records=true after legacy token_count) AND retracts v1-upgraded AGY rows with agy_step IS NULL', async () => {
    const stateDir = makeTmp('shoal-r2-p02-state-');
    const homeDir = makeTmp('shoal-r2-p02-home-');
    const t0 = Date.parse('2026-12-19T16:00:00.000Z');
    const hourMs = Math.floor(t0 / 3_600_000) * 3_600_000;

    // 1. Mixed Codex rollout: legacy token_count (7) followed by new token_usage_record (11) -> total 18, records=true!
    const tid = '33333333-4444-5555-6666-777777777777';
    const codexFile = normPath(path.join(homeDir, '.codex', 'sessions', '2026', '12', '19', `rollout-2026-12-19T16-00-00-${tid}.jsonl`));
    const codexBody = [
      JSON.stringify({ type: 'session_meta', payload: { id: tid, cwd: stateDir } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: new Date(t0 + 1000).toISOString(),
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 5, output_tokens: 2, cached_input_tokens: 0 }, total_token_usage: { total_tokens: 7 } } },
      }),
      JSON.stringify({
        type: 'token_usage_record',
        id: 'rec_new_1',
        timestamp: new Date(t0 + 2000).toISOString(),
        model: 'gpt-5.4',
        input_tokens: 8,
        output_tokens: 3,
      }),
    ].join('\n') + '\n';
    writeFile(codexFile, codexBody);
    const codexSize = fs.statSync(codexFile).size;

    // 2. AGY v1-upgraded rows where agy_step IS NULL
    const agyConv = 'bbbb1111-cccc-2222-dddd-333344445555';
    const agyFile = normPath(path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', agyConv, '.system_generated', 'logs', 'transcript_full.jsonl'));
    writeFile(agyFile, [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(t0 + 2000).toISOString(), model: 'gemini-3-pro', input_tokens: 5, output_tokens: 2 }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: new Date(t0 + 3000).toISOString(), model: 'gemini-3-pro', input_tokens: 10, output_tokens: 3 }),
    ].join('\n') + '\n');
    const agySize = fs.statSync(agyFile).size;

    writeFile(path.join(stateDir, 'usage.json'), JSON.stringify({
      version: 1,
      eventsOffset: 0,
      sessions: {
        sCodex: { agent: 'codex', taskId: 't-cx', start: t0 - 1000, lastAt: t0 + 5000, end: t0 + 6000, done: true, files: [codexFile], models: ['gpt-5.4'] },
        sAgy: { agent: 'agy', taskId: 't-ag', start: t0 - 1000, lastAt: t0 + 5000, end: t0 + 6000, done: true, files: [agyFile], models: ['gemini-3-pro'] },
      },
      files: {
        [codexFile]: { offset: codexSize, model: 'gpt-5.4', records: true, lastTotal: 7 },
        [agyFile]: { offset: agySize, agyRanges: [[1, 1]] },
      },
      seen: ['x:rec_new_1'], // ONLY new record in seen; legacy token_count x2 key missing despite records=true!
      tasks: { 't-cx': { title: 'Mixed Codex', projectId: 'p1' }, 't-ag': { title: 'V1 AGY', projectId: 'p1' } },
      projects: { p1: 'Demo' },
      buckets: {
        [`${hourMs}|codex|gpt-5.4|t-cx`]: { input: 13, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 2 },
        [`${hourMs}|agy|gemini-3-pro|t-ag`]: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1 },
      },
    }));

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 10_000 });
    await engine.scan({ mode: 'full' });

    // Simulate v1 -> v2 upgrade: nullify agy_step on all existing AGY rows!
    (engine as unknown as { db: DatabaseSync }).db.exec("UPDATE request_events SET agy_step = NULL WHERE agent = 'agy'");

    const usage = createUsage({ stateDir, source: emptySource(), now: () => t0 + 12_000 });
    const snap = usage.ownershipSnapshot(true);
    const rep = engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap);

    expect(usageTotal(rep.byAgent.find((a) => a.key === 'codex')!)).toBe(18); // NOT 25!
    expect(usageTotal(rep.byAgent.find((a) => a.key === 'agy')!)).toBe(20); // NOT 27! (v1 null agy_step retracted via dedupe_hash!)
    engine.close();
  });

  it('[R2-P0-4] Claude replace update clears stale T3 in same tx AND Shoal sync never overwrites scanner partial coverage_kind', async () => {
    const stateDir = makeTmp('shoal-r2-p04-state-');
    const homeDir = makeTmp('shoal-r2-p04-home-');
    const day = '2026-05-01';
    const claudeFile = path.join(homeDir, '.claude', 'projects', 'p', 'stream-t3.jsonl');

    writeFile(path.join(homeDir, '.claude', 'stats-cache.json'), JSON.stringify({
      dailyModelTokens: [{ date: day, tokensByModel: { 'claude-sonnet-4-5': 100 } }],
    }));
    writeFile(claudeFile, JSON.stringify({
      type: 'assistant',
      timestamp: `${day}T10:00:00.000Z`,
      message: { id: 'stream_t3_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + '\n');

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, localTz: 'UTC', now: () => Date.parse('2026-05-02T00:00:00Z') });
    await engine.scan({ mode: 'full' });
    // Exact 30 + T3 residual 70 = 100
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).total)).toBe(100);

    // Append updated streaming snapshot (+20 output -> exact 50) & scan with skipT3=true (simulates mid-scan before T3 pass!)
    fs.appendFileSync(claudeFile, JSON.stringify({
      type: 'assistant',
      timestamp: `${day}T10:00:05.000Z`,
      message: { id: 'stream_t3_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + '\n');
    await engine.scan({ mode: 'incremental', skipT3: true });
    // Stale T3 (70) MUST have been cleared in the same tx -> NEVER 50 + 70 = 120!
    const midTot = usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).total);
    expect(midTot).toBeLessThanOrEqual(100);
    expect(midTot).toBe(50);

    // Now reconcile T3 -> exact 50 + residual 50 = 100
    engine.reconcileT3Now();
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).total)).toBe(100);

    // Verify syncShoalSnapshot does NOT overwrite an existing 'partial' covered_threads row to 'complete'!
    const db = (engine as unknown as { db: DatabaseSync }).db;
    db.prepare("INSERT OR REPLACE INTO covered_threads (thread_id, account, covered_tokens, coverage_kind) VALUES ('aaaaaaaa-1111-2222-3333-444444444444', 'default', 30, 'partial')").run();
    const snap = createUsage({ stateDir, source: emptySource(), now: () => Date.parse('2026-05-02T00:00:00Z') }).ownershipSnapshot(false);
    snap.shoalGen = 5;
    snap.codexThreadIds.push('aaaaaaaa-1111-2222-3333-444444444444');
    engine.syncShoalSnapshot(snap, true);
    const covRow = db.prepare("SELECT coverage_kind FROM covered_threads WHERE thread_id = 'aaaaaaaa-1111-2222-3333-444444444444'").get() as { coverage_kind: string };
    expect(covRow.coverage_kind).toBe('partial');
    engine.close();
  });

  it('[R2-P0-6] Kimi head-trimmed re-read without id/seq keeps exact total (17, not 24)', async () => {
    const stateDir = makeTmp('shoal-r2-kimi-state-');
    const homeDir = makeTmp('shoal-r2-kimi-home-');
    const t0 = Date.parse('2026-12-18T10:00:00.000Z');
    const kimiWire = path.join(homeDir, '.kimi-code', 'sessions', 'k-headtrim', 'agents', 'main', 'wire.jsonl');
    const line1 = JSON.stringify({ type: 'usage.record', time: t0, model: 'kimi-for-coding', usage: { inputOther: 8, output: 2, inputCacheRead: 0, inputCacheCreation: 0 } });
    const line2 = JSON.stringify({ type: 'usage.record', time: t0 + 5000, model: 'kimi-for-coding', usage: { inputOther: 5, output: 2, inputCacheRead: 0, inputCacheCreation: 0 } });
    writeFile(kimiWire, `${line1}\n${line2}\n`);

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 10_000 });
    await engine.scan({ mode: 'full' });
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).total)).toBe(17);

    // Trim the HEAD of the file, keeping only line2 (its line index shifts from 2 -> 1!)
    writeFile(kimiWire, `${line2}\n`);
    await engine.scan({ mode: 'incremental' });
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).total)).toBe(17); // NOT 24!
    engine.close();
  });

  it('[R2-P0-7, P0-8, P0-9] Kathmandu straddle-midnight Shoal bucket, Kiritimati T3 hourly slot, trailing-space paths & invalid 8-digit dates', async () => {
    const stateDir = makeTmp('shoal-r2-tz-state-');
    const homeDir = makeTmp('shoal-r2-tz-home-');

    // Kathmandu (+05:45): 2026-06-11 00:05 local = 2026-06-10T18:20Z -> stored in Shoal UTC hour bucket 2026-06-10T18:00Z!
    // stats-cache has 70 on 2026-06-11. Straddle-midnight bucket MUST deduct from 2026-06-11 so total stays 70 (NOT 140)!
    writeFile(path.join(homeDir, '.claude', 'stats-cache.json'), JSON.stringify({
      dailyModelTokens: [
        { date: '2026-06-11', tokensByModel: { 'claude-sonnet-4-5': 70 } },
        { date: '2026-01-15', tokensByModel: { 'claude-sonnet-4-5': 70 } },
      ],
    }));

    const snap = createUsage({ stateDir, source: emptySource(), now: () => Date.parse('2026-06-12T00:00:00Z') }).ownershipSnapshot(false);
    const straddleHour = Date.parse('2026-06-10T18:00:00.000Z');
    snap.shoalGen = 1;
    snap.buckets[`${straddleHour}|claude|claude-sonnet-4-5|t-ktm`] = { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1 };
    snap.tasks['t-ktm'] = { title: 'KTM Task', projectId: 'p1' };
    snap.projects.p1 = 'P1';

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, localTz: 'Asia/Kathmandu', now: () => Date.parse('2026-06-12T00:00:00Z') });
    await engine.scan({ mode: 'full', snapshot: snap });

    // 2026-06-10..2026-06-12 total MUST be 70 (zero stats-cache double count on 2026-06-11!)
    const ktmRange = engine.queryReport({
      from: Date.parse('2026-06-10T00:00:00.000Z'),
      to: Date.parse('2026-06-12T00:00:00.000Z'),
      scope: 'all',
      tz: 'Asia/Kathmandu',
    }, snap);
    expect(usageTotal(ktmRange.total)).toBe(70); // NOT 140!
    expect(ktmRange.total.unallocated ?? 0).toBe(0);

    // Kiritimati (+14:00) 2026-01-15: T3 day aggregate MUST land INSIDE [kiriFrom, kiriTo) in BOTH report `hours[]` AND drawer `hours[]` (local noon = hour 12)!
    const kiriFrom = Date.parse('2026-01-14T10:00:00.000Z');
    const kiriTo = Date.parse('2026-01-15T10:00:00.000Z');
    const kiriRep = engine.queryReport({ from: kiriFrom, to: kiriTo, scope: 'all', tz: 'Pacific/Kiritimati' }, snap);
    expect(kiriRep.total.unallocated).toBe(70);
    expect(kiriRep.hours).toHaveLength(1);
    expect(kiriRep.hours[0].t).toBeGreaterThanOrEqual(kiriFrom);
    expect(kiriRep.hours[0].t).toBeLessThan(kiriTo);
    expect(usageTotal(kiriRep.hours[0])).toBe(70);
    const kiriDay = engine.queryDay({ day: '2026-01-15', scope: 'all', tz: 'Pacific/Kiritimati' }, snap);
    expect(kiriDay.hours.find((h) => h.hour === 12)?.unallocated).toBe(70);

    // [P0-8] Trailing space-separated, quoted with 'and', and CJK POSIX folder paths fully redacted
    expect(sanitizeUsageLabel('C:\\Clients\\Client Secret Folder')).not.toContain('Secret Folder');
    expect(sanitizeUsageLabel('/srv/Client Secret Folder')).not.toContain('Secret Folder');
    expect(sanitizeUsageLabel('Open "C:\\Clients\\Client and Secret Folder" now')).toBe('Open [本地路径] now');
    expect(sanitizeUsageLabel('Check /srv/客户机密目录，查看日志')).toBe('Check [本地路径]，查看日志');
    expect(sanitizeUsageLabel('Fix /srv/Client Secret Folder and retry')).toBe('Fix [本地路径] and retry');

    // [P0-9 / P2] Invalid 8-digit suffixes (-99999999) and impossible calendar dates (-20260231) MUST NOT price!
    expect(lookupModelPrice('gemini-3-pro-99999999').matchKind).toBe('unpriced');
    expect(lookupModelPrice('claude-sonnet-4-5-99999999').matchKind).toBe('unpriced');
    expect(lookupModelPrice('claude-sonnet-4-5-20260231').matchKind).toBe('unpriced');
    expect(lookupModelPrice('gemini-3-pro-20260231').matchKind).toBe('unpriced');
    engine.close();
  });

  it('[R3-final] guards cross-file rescue dedup, partially corrupted JSONL rescue, stale snapshot non-regression, and cross-batch Kimi identical fingerprints', async () => {
    const stateDir = makeTmp('shoal-r3-final-state-');
    const homeDir = makeTmp('shoal-r3-final-home-');
    const t0 = Date.parse('2026-12-19T10:00:00.000Z');

    // 1. Cross-file shared Claude message + partially corrupted file rescue in verify rescan
    const f1 = path.join(homeDir, '.claude', 'projects', 'p', 'c1.jsonl');
    const f2 = path.join(homeDir, '.claude', 'projects', 'p', 'c2.jsonl');
    const sharedLine = JSON.stringify({
      type: 'assistant',
      timestamp: new Date(t0).toISOString(),
      message: { id: 'shared_r3_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    });
    const extraLine = JSON.stringify({
      type: 'assistant',
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { id: 'extra_r3_2', model: 'claude-sonnet-4-5', usage: { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    });
    writeFile(f1, `${sharedLine}\n${extraLine}\n`); // 70 + 30 = 100
    writeFile(f2, `${sharedLine}\n`); // duplicate copy of sharedLine (70)

    const engine = new MachineUsageEngine({ stateDir, homeDir, env: {}, now: () => t0 + 5000 });
    await engine.scan({ mode: 'full' });
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).total)).toBe(100);

    // Partially corrupt f1 (keep only extraLine = 30 + corrupt garbage -> old 100 > new 30!) while f2 remains healthy with sharedLine (70)
    fs.writeFileSync(f1, `${extraLine}\n{BROKEN_TAIL_CORRUPTION\n`);
    await engine.rescan({ mode: 'verify' });
    // f2 already claimed shared_r3_1 (70); rescuing f1 MUST deduplicate shared_r3_1 and keep extra_r3_2 (30) -> EXACTLY 100 (NOT 170 and NOT 30)!
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, null).total)).toBe(100);

    // 2. Stale older generation snapshot MUST NOT regress committedShoalSnapshot (7 stays 7, NEVER 0!)
    const snap2 = createUsage({ stateDir, source: emptySource(), now: () => t0 + 6000 }).ownershipSnapshot(false);
    snap2.shoalEpoch = 'ep-r3';
    snap2.shoalGen = 2;
    const snap3 = { ...snap2, shoalGen: 3, shoalKeys: ['c:shared_r3_1'], buckets: { [`${Math.floor(t0 / 3_600_000) * 3_600_000}|claude|claude-sonnet-4-5|t3`]: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 1 } }, tasks: { t3: { title: 'T3', projectId: 'p1' } }, projects: { p1: 'P1' } };
    engine.syncShoalSnapshot(snap3); // SQLite retracts shared_r3_1, committedShoalSnapshot = gen 3
    engine.syncShoalSnapshot(snap2); // Stale gen 2 arrives out of order -> MUST NOT overwrite committed gen 3!
    (engine as unknown as { scanning: boolean }).scanning = true;
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap3).total)).toBe(100);
    (engine as unknown as { scanning: boolean }).scanning = false;

    // 3. Cross-batch identical Kimi fingerprint records (7 + 7 = 14, NOT collapsed to 7!)
    const kimiWire = path.join(homeDir, '.kimi-code', 'sessions', 'k-dup-fp', 'agents', 'main', 'wire.jsonl');
    const kimiRec = JSON.stringify({ type: 'usage.record', time: t0 + 2000, model: 'kimi-for-coding', usage: { inputOther: 5, output: 2, inputCacheRead: 0, inputCacheCreation: 0 } });
    writeFile(kimiWire, `${kimiRec}\n`);
    await engine.scan({ mode: 'incremental' });
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap3).byAgent.find((a) => a.key === 'kimi')!)).toBe(7);

    // Second identical record arrives in a later batch (same timestamp, model, counts!)
    fs.appendFileSync(kimiWire, `${kimiRec}\n`);
    await engine.scan({ mode: 'incremental' });
    expect(usageTotal(engine.queryReport({ from: null, to: null, scope: 'all', tz: 'UTC' }, snap3).byAgent.find((a) => a.key === 'kimi')!)).toBe(14);
    engine.close();
  });
});
