import { useEffect, useRef, useState } from 'react';
import type { AgentKind, JarvisLaunchpadSite } from '../../shared/protocol.ts';
import { dropStaleLaunchKeys } from './launchKeys.ts';

export interface LaunchPickItem {
  key: string;
  kind: 'site' | 'task';
  name: string;
  status: string;
  sub?: string;
  /** Value for data-private, so protected project names stay masked in the list too */
  privacy?: string;
  preselected: boolean;
  /** In flight or waiting for the user: listed, but cannot be launched again */
  blocked?: boolean;
}

export interface LaunchPick {
  key: string;
  agent: AgentKind;
}

export interface LaunchOutcome {
  /** Keys that did not start and stay ticked; empty closes the list */
  remaining: string[];
  errors?: Record<string, string>;
  message?: string;
  /** The message is a low-quota warning the user may override */
  quotaLow?: boolean;
}

export function siteStatusText(site: JarvisLaunchpadSite): string {
  switch (site.liveState) {
    case 'running':
      return '进行中';
    case 'needs_you':
      return '需要你';
    case 'review':
      return '待验收';
    case 'done':
      if (site.probeStatus === 'alert' || site.probeStatus === 'error') return '已跑，仍有告警';
      return site.checkpointDue ? '已跑，检查点到期' : '今日已跑';
    default:
      return site.attentionReason || (site.probeStatus === 'green' ? '探针全绿' : '待预探');
  }
}

export function sitePickItem(site: JarvisLaunchpadSite, preselected: boolean, privacy?: string): LaunchPickItem {
  return {
    key: `site:${site.projectId}`,
    kind: 'site',
    name: site.projectName,
    status: siteStatusText(site),
    sub: site.probeSummary || site.todayRule,
    privacy,
    preselected,
    blocked: site.liveState === 'running' || site.liveState === 'needs_you' || site.liveState === 'review',
  };
}

export function LaunchPicker({
  variant,
  items,
  agents,
  defaultAgent,
  onLaunch,
  onClose,
}: {
  variant: 'desktop' | 'mobile';
  items: readonly LaunchPickItem[];
  agents: readonly AgentKind[];
  defaultAgent: AgentKind;
  onLaunch: (picks: LaunchPick[], forceOnLowQuota: boolean) => Promise<LaunchOutcome>;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(items.filter((i) => i.preselected && !i.blocked).map((i) => i.key)),
  );
  const [picked, setPicked] = useState<Readonly<Record<string, AgentKind>>>({});
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<LaunchOutcome | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  const agentOf = (key: string): AgentKind => picked[key] ?? defaultAgent;
  const open = items.filter((i) => !i.blocked);
  // Rows can go in flight while the list is open, so the launch set always comes from the live items
  const picks: LaunchPick[] = open.filter((i) => selected.has(i.key)).map((i) => ({ key: i.key, agent: agentOf(i.key) }));
  const perAgent = agents
    .map((a) => [a, picks.filter((p) => p.agent === a).length] as const)
    .filter(([, n]) => n > 0);
  const allOn = open.length > 0 && picks.length === open.length;
  const commonAgent = open.length > 0 && open.every((i) => agentOf(i.key) === agentOf(open[0].key)) ? agentOf(open[0].key) : null;

  useEffect(() => {
    dropStaleLaunchKeys();
    boxRef.current?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [busy, onClose]);

  // A quota override only covers the exact choice it was shown for
  const clearOutcome = () => setOutcome(null);
  const toggle = (key: string) => {
    clearOutcome();
    setSelected((cur) => {
      const next = new Set(cur);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  const pickAgent = (key: string, agent: AgentKind) => {
    clearOutcome();
    setPicked((cur) => ({ ...cur, [key]: agent }));
    setSelected((cur) => new Set(cur).add(key));
  };
  const pickAgentForAll = (agent: AgentKind) => {
    clearOutcome();
    setPicked(Object.fromEntries(items.map((i) => [i.key, agent])));
  };

  const submit = async (force: boolean) => {
    if (busy || picks.length === 0) return;
    setBusy(true);
    setOutcome(null);
    try {
      const res = await onLaunch(picks, force);
      if (res.remaining.length === 0) {
        onClose();
        return;
      }
      setSelected(new Set(res.remaining));
      setOutcome(res);
    } catch (e) {
      setOutcome({ remaining: picks.map((p) => p.key), message: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const agentSwitch = (label: string, value: AgentKind | null, onPick: (a: AgentKind) => void, disabled: boolean) => (
    <div className="jarvis-agent-switch" role="group" aria-label={label}>
      {agents.map((a) => (
        <button
          key={a}
          type="button"
          className={`jarvis-agent-pill ${value === a ? 'is-on' : ''}`}
          aria-pressed={value === a}
          disabled={disabled}
          onClick={() => onPick(a)}
        >
          {a}
        </button>
      ))}
    </div>
  );

  const renderRow = (item: LaunchPickItem) => {
    const checked = !item.blocked && selected.has(item.key);
    const error = outcome?.errors?.[item.key];
    return (
      <div
        key={item.key}
        className={`launch-pick-row ${checked ? 'is-checked' : ''} ${item.blocked ? 'is-blocked' : ''}`}
        data-testid={`launch-pick-${item.key}`}
      >
        <label className="launch-pick-main">
          <input
            type="checkbox"
            checked={checked}
            disabled={busy || item.blocked}
            onChange={() => toggle(item.key)}
          />
          <span className="launch-pick-text">
            <span className="launch-pick-name" data-private={item.privacy}>{item.name}</span>
            <span className="launch-pick-sub" title={item.sub}>
              {item.status}
              {item.sub ? ` · ${item.sub}` : ''}
            </span>
          </span>
        </label>
        {!item.blocked && agents.length > 1 && agentSwitch(`${item.name} 使用的 CLI`, agentOf(item.key), (a) => pickAgent(item.key, a), busy)}
        {error && <p className="launch-pick-error">{error}</p>}
      </div>
    );
  };

  const sites = items.filter((i) => i.kind === 'site');
  const tasks = items.filter((i) => i.kind === 'task');
  const mobile = variant === 'mobile';
  const btn = mobile ? 'mob-btn' : 'btn';
  return (
    <div className={mobile ? 'mob-cockpit-sheet-backdrop' : 'cockpit-modal-backdrop'} onClick={() => !busy && onClose()}>
      <div
        ref={boxRef}
        tabIndex={-1}
        className={`launch-pick ${mobile ? 'mob-cockpit-sheet is-mobile' : 'cockpit-modal'}`}
        role="dialog"
        aria-modal="true"
        aria-label="选择发车内容"
        data-testid="launch-picker"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="launch-pick-head">
          <h3>选择发车内容</h3>
          <button
            type="button"
            className="butler-mini-btn"
            disabled={busy || open.length === 0}
            onClick={() => {
              clearOutcome();
              setSelected(new Set(allOn ? [] : open.map((i) => i.key)));
            }}
          >
            {allOn ? '清空' : '全选'}
          </button>
        </div>
        {agents.length > 1 && (
          <div className="launch-pick-all" data-testid="launch-pick-all">
            <span>全部用</span>
            {agentSwitch('全部使用的 CLI', commonAgent, pickAgentForAll, busy)}
          </div>
        )}
        <div className="launch-pick-list">
          {sites.length > 0 && tasks.length > 0 && <div className="launch-pick-group">站点</div>}
          {sites.map(renderRow)}
          {tasks.length > 0 && <div className="launch-pick-group">任务</div>}
          {tasks.map(renderRow)}
        </div>
        {outcome?.message && <p className="launch-pick-notice" role="alert">{outcome.message}</p>}
        <div className="launch-pick-foot">
          <span className="launch-pick-sum" data-testid="launch-pick-summary">
            {picks.length === 0
              ? '还没有勾选'
              : `将启动 ${picks.length} 个会话：${perAgent.map(([a, n]) => `${a} ${n}`).join(' · ')}`}
          </span>
          <button type="button" className={btn} disabled={busy} onClick={onClose}>取消</button>
          <button
            type="button"
            className={`${btn} primary`}
            data-testid="launch-pick-submit"
            disabled={busy || picks.length === 0}
            onClick={() => void submit(outcome?.quotaLow === true)}
          >
            {busy ? '发车中…' : outcome?.quotaLow ? '额度低，仍要发车' : `发车 (${picks.length})`}
          </button>
        </div>
      </div>
    </div>
  );
}
