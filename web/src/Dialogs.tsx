import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { usePrivacy } from './privacy.ts';
import type { AgentKind, Card, CliToolInfo, CreateProjectBody, CreateTaskBody, DirListing, ForwardBody, Project, QuotaInfo, SessionInfo, Task } from '../../shared/protocol.ts';
import { agentLabel, AGY_MODELS, FORWARD_NOTE, forwardText, isDeepAgent, quotaVendorOf } from '../../shared/protocol.ts';
import { AgentIcon, agentShortLabel } from './agentIcons.tsx';
import { AgentTilePicker } from './AgentTilePicker.tsx';
import { compactQuotaHint, type QuotaDisplayMode } from './quota.ts';

// Only for wording (placeholders, the root-list label); the server decides what a path is.
const IS_MAC = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform || navigator.userAgent);

export async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!res.ok) throw Object.assign(new Error(json.error ?? `请求失败 (${res.status})`), { code: json.code });
  return json as T;
}

async function getDirs(query: string): Promise<DirListing> {
  const res = await fetch(`/api/dirs${query}`);
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(json.error ?? `请求失败 (${res.status})`);
  return json as DirListing;
}

function DirBrowser({ start, onSelect }: { start: string; onSelect(dir: string): void }) {
  const privacy = usePrivacy();
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState('');
  const seq = useRef(0);

  const load = (query: string) => {
    const n = ++seq.current;
    getDirs(query).then(
      (l) => { if (n === seq.current) { setListing(l); setError(''); } },
      (e) => { if (n === seq.current) setError((e as Error).message); },
    );
  };
  useEffect(() => {
    load(start.trim() ? `?path=${encodeURIComponent(start.trim())}` : '');
  }, []);

  const canUp = listing !== null && listing.path !== null; // parent null at a drive root -> drive list
  const up = () => {
    if (!listing || listing.path === null) return;
    load(listing.parent ? `?path=${encodeURIComponent(listing.parent)}` : '?drives=1');
  };

  return (
    <div className="dir-browser" data-testid="dir-browser">
      <div className="dir-bar">
        <button type="button" data-testid="dir-up" disabled={!canUp} onClick={up}>上一级</button>
        <button type="button" data-testid="dir-drives" onClick={() => load('?drives=1')}>{IS_MAC ? '根目录' : '磁盘'}</button>
        <span className="dir-current" data-testid="dir-current" data-private="" title={privacy ? undefined : listing?.path ?? ''}>
          {listing ? (listing.path ?? (IS_MAC ? '根目录 / 卷' : '此电脑')) : ''}
        </span>
      </div>
      {error && <div className="form-error" data-testid="dir-error">{error}</div>}
      <div className="dir-list">
        {listing?.entries.map((en) => (
          <button
            type="button"
            key={en.path}
            data-testid="dir-entry"
            data-private=""
            data-path={en.path}
            onClick={() => load(`?path=${encodeURIComponent(en.path)}`)}
          >{en.name}</button>
        ))}
        {listing && listing.entries.length === 0 && <div className="dir-empty">（没有子目录）</div>}
      </div>
      <div className="actions">
        <button
          type="button"
          className="primary"
          data-testid="dir-select"
          disabled={!listing || listing.path === null}
          onClick={() => listing?.path && onSelect(listing.path)}
        >选择此目录</button>
      </div>
    </div>
  );
}

function FolderIcon() {
  return (
    <svg className="modal-inline-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.75 4.25A1.25 1.25 0 0 1 3 3h3.1c.36 0 .7.16.93.44l.72.88c.23.28.57.43.93.43H13a1.25 1.25 0 0 1 1.25 1.25v5.75A1.25 1.25 0 0 1 13 13H3a1.25 1.25 0 0 1-1.25-1.25v-7.5Z" />
    </svg>
  );
}

function Modal({ title, headerRight, testId, className, onClose, onSubmit, children }: {
  title: ReactNode;
  headerRight?: ReactNode;
  testId?: string;
  className?: string;
  onClose(): void;
  onSubmit(): void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('input, select, textarea')?.focus();
  }, []);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className={`modal${className ? ` ${className}` : ''}`}
        data-testid={testId}
        ref={ref}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
          else if (e.key === 'Enter' && e.ctrlKey) {
            e.preventDefault();
            onSubmit();
          }
        }}
      >
        <div className="modal-head">
          <h3>{title}</h3>
          {headerRight}
        </div>
        {children}
      </div>
    </div>
  );
}

export function ProjectDialog({
  agents = [],
  cliTools,
  defaultAgent,
  onClose,
  onCreated,
}: {
  agents?: AgentKind[];
  cliTools?: CliToolInfo[];
  defaultAgent?: AgentKind;
  onClose(): void;
  onCreated(p: Project, launchAgent?: AgentKind): void;
}) {
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [launchAgent, setLaunchAgent] = useState<AgentKind | null>(() => {
    if (defaultAgent && agents.includes(defaultAgent)) return defaultAgent;
    return agents[0] ?? null;
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [browsing, setBrowsing] = useState(false);

  const pick = (dir: string) => {
    setPath(dir);
    if (!name.trim()) setName(dir.split(/[\\/]/).filter(Boolean).pop() ?? dir);
    setBrowsing(false);
  };

  const submitWith = async (agentToLaunch: AgentKind | null) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const body: CreateProjectBody = { name: name.trim(), path: path.trim() };
      const project = await post<Project>('/api/projects', body);
      onCreated(project, agentToLaunch ?? undefined);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const submit = () => void submitWith(launchAgent);

  return (
    <Modal
      title="新建项目"
      testId="project-dialog"
      headerRight={(
        <button
          type="button"
          className={`modal-head-action${browsing ? ' on' : ''}`}
          data-testid="project-browse"
          onClick={() => setBrowsing((b) => !b)}
        >
          <FolderIcon />
          <span>打开已有文件夹…</span>
        </button>
      )}
      onClose={onClose}
      onSubmit={submit}
    >
      <div className="modal-input-box">
        <FolderIcon />
        <input
          data-testid="project-name"
          data-private=""
          value={name}
          placeholder="输入项目名称，如 my-app"
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <label className="modal-path-field">
        <span>位置</span>
        <input
          data-testid="project-path"
          data-private=""
          value={path}
          placeholder={IS_MAC ? '/Users/you/Projects/my-app' : 'C:\\Projects\\my-app'}
          onChange={(e) => setPath(e.target.value)}
        />
      </label>
      {browsing && <DirBrowser start={path} onSelect={pick} />}
      {agents.length > 0 && (
        <div className="modal-field">
          <div className="modal-field-label">
            <span>启动工具</span>
            <span className="opt">{launchAgent ? '点击已选图标可仅添加项目' : '未选择，将仅添加项目'}</span>
          </div>
          <AgentTilePicker
            agents={agents}
            cliTools={cliTools}
            value={launchAgent}
            onChange={setLaunchAgent}
            badgeAgent={defaultAgent}
            allowClear
            testId="project-agent"
            ariaLabel="选择启动工具"
          />
        </div>
      )}
      {error && <div className="form-error" data-testid="project-error">{error}</div>}
      <div className="modal-cta-stack">
        <button
          type="button"
          className="modal-cta-btn"
          data-testid="project-submit"
          disabled={busy}
          onClick={submit}
        >
          {launchAgent ? `创建并用 ${agentShortLabel(launchAgent, cliTools)} 开始` : '创建项目'}
        </button>
        <div className="actions modal-sub-actions">
          <span className="actions-hint"><kbd>Ctrl</kbd><kbd>Enter</kbd> 创建</span>
          {launchAgent && (
            <button type="button" className="ghost" data-testid="project-submit-only" disabled={busy} onClick={() => void submitWith(null)}>
              仅添加项目
            </button>
          )}
          <button type="button" onClick={onClose}>取消</button>
        </div>
      </div>
    </Modal>
  );
}

export function TaskDialog({ projects, agents, cliTools, defaultProjectId, defaultAgent, defaultAgyModel, size, onClose, onCreated }: {
  projects: Project[];
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  defaultProjectId: string;
  defaultAgent(projectId: string): AgentKind;
  defaultAgyModel?: string;
  size: { cols: number; rows: number };
  onClose(): void;
  onCreated(r: { task: Task; session: SessionInfo }): void;
}) {
  const [projectId, setProjectId] = useState(defaultProjectId);
  const [title, setTitle] = useState('');
  const [agent, setAgent] = useState<AgentKind>(() => defaultAgent(defaultProjectId));
  const [agyModel, setAgyModel] = useState<string>(defaultAgyModel ?? '');
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy || !agent) return;
    setBusy(true);
    setError('');
    try {
      const body: CreateTaskBody = {
        projectId,
        title: title.trim() || undefined,
        agent,
        ...(agent === 'agy' ? { model: agyModel } : {}),
        prompt: prompt.trim() || undefined,
        ...size,
      };
      onCreated(await post<{ task: Task; session: SessionInfo }>('/api/tasks', body));
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const agyDesc = agent === 'agy' ? AGY_MODELS.find((m) => m.slug === agyModel)?.desc : undefined;
  const selectedTool = cliTools?.find((t) => t.id === agent);
  const genericSelected = Boolean(agent && !isDeepAgent(agent));
  const noPromptArg = selectedTool?.promptArg === 'none';

  return (
    <Modal title="新建任务" onClose={onClose} onSubmit={submit}>
      <label>项目
        <select
          data-testid="task-project"
          data-private=""
          value={projectId}
          onChange={(e) => {
            setProjectId(e.target.value);
            setAgent(defaultAgent(e.target.value));
          }}
        >
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      <label><span>标题 <span className="opt">可选</span></span>
        <input data-testid="task-title" value={title} placeholder="留空则用第一句需求作标题" onChange={(e) => setTitle(e.target.value)} />
      </label>
      <div className="modal-field">
        <div className="modal-field-label">
          <span>启动工具</span>
        </div>
        <AgentTilePicker
          agents={agents}
          cliTools={cliTools}
          value={agent || null}
          onChange={(a) => { if (a) setAgent(a); }}
          badgeAgent={defaultAgent(projectId)}
          disabled={!agents.length}
          testId="task-agent"
          ariaLabel="选择启动工具"
        />
        {!agents.length && <span className="form-error">当前没有已启用的 CLI，请先在「设置 → CLI 工具与权限」中开启。</span>}
        {selectedTool?.permissionMode === 'normal' && (
          <span className="field-hint">当前以「正常模式」启动，敏感操作会在终端弹确认。</span>
        )}
        {genericSelected && (
          <span className="field-hint">
            通用终端模式：不自动生成待验收卡片与 Token 统计{noPromptArg ? '；该 CLI 不支持启动参数传入需求，启动后请直接在终端内输入' : ''}。
          </span>
        )}
      </div>
      {agent === 'agy' && (
        <label><span>模型档位 <span className="opt">Antigravity</span></span>
          <select data-testid="task-agy-model" value={agyModel} onChange={(e) => setAgyModel(e.target.value)}>
            {AGY_MODELS.map((m) => (
              <option key={m.slug} value={m.slug}>{m.label}</option>
            ))}
          </select>
          {agyDesc && <span className="field-hint">{agyDesc}</span>}
        </label>
      )}
      <label><span>需求 <span className="opt">{noPromptArg ? '该 CLI 将忽略启动参数，请在终端内输入' : '可选，也可以启动后在终端里输入'}</span></span>
        <textarea data-testid="task-prompt" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </label>
      {error && <div className="form-error" data-testid="task-error">{error}</div>}
      <div className="modal-cta-stack">
        <button
          type="button"
          className="modal-cta-btn"
          data-testid="task-submit"
          disabled={busy || !agents.length || !agent}
          onClick={submit}
        >
          {agent ? `用 ${agentShortLabel(agent, cliTools)} 开始` : '创建'}
        </button>
        <div className="actions modal-sub-actions">
          <span className="actions-hint"><kbd>Ctrl</kbd><kbd>Enter</kbd> 创建</span>
          <button type="button" onClick={onClose}>取消</button>
        </div>
      </div>
    </Modal>
  );
}

export function SwitchDialog({ task, agents, cliTools, quota, now, quotaMode, initialAgent, onClose, onSwitch }: {
  task: Task;
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  quota?: Partial<Record<AgentKind, QuotaInfo>>;
  now?: number;
  quotaMode?: QuotaDisplayMode;
  initialAgent?: AgentKind;
  onClose(): void;
  onSwitch(agent: AgentKind, note: string): Promise<void>; // throws on failure
}) {
  const [agent, setAgent] = useState<AgentKind>(() => {
    if (initialAgent && agents.includes(initialAgent)) return initialAgent;
    return agents.find((a) => a !== task.agent) ?? agents[0] ?? task.agent;
  });
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const selectedTool = cliTools?.find((t) => t.id === agent);
  const nowTs = now ?? Date.now();
  const qMode = quotaMode ?? 'remaining';

  const submit = async () => {
    if (busy || !agents.length) return;
    setBusy(true);
    setError('');
    try {
      await onSwitch(agent, note.trim());
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal title="换 agent" testId="switch-dialog" className="handoff-modal" onClose={onClose} onSubmit={submit}>
      <div className="handoff-modal-sub">
        来源「<span data-private="">{task.title}</span>」· 自动整理交接卡片，原会话将被结束
      </div>
      <div className="handoff-callout">
        由 {agentLabel(agent, cliTools)} 读取当前任务需求、结果与对话记录并生成交接卡片，在原面板用新会话无缝接棒继续。
        {selectedTool?.promptArg === 'none' && (
          <div className="handoff-callout-warn">提示：该 CLI 不支持启动参数传入交接卡片，启动后请点击顶部「展开」复制交接内容到终端。</div>
        )}
      </div>
      <div className="handoff-field">
        <div className="handoff-field-label">目标 Agent（默认切换其他，也可同 Agent 重开接棒）</div>
        <div className="agent-chip-grid" role="radiogroup" aria-label="选择切换的目标工具" data-testid="switch-agent" data-value={agent}>
          {agents.map((a) => {
            const active = agent === a;
            const q = compactQuotaHint(a, quota, nowTs, qMode, cliTools);
            return (
              <button
                key={a}
                type="button"
                role="radio"
                aria-checked={active}
                className={`agent-chip${active ? ' is-selected' : ''}`}
                data-testid="switch-agent-option"
                data-agent={a}
                disabled={busy}
                onClick={() => setAgent(a)}
              >
                <AgentIcon agent={a} fallbackAgent={quotaVendorOf(a, cliTools)} />
                <span className="agent-chip-name">{agentLabel(a, cliTools)}</span>
                {q && <span className={`agent-chip-quota tone-${q.tone}`}>{q.text}</span>}
              </button>
            );
          })}
        </div>
      </div>
      <label className="handoff-field">
        <span className="handoff-field-label">补充说明（选填）</span>
        <input
          type="text"
          className="handoff-input"
          data-testid="switch-note"
          value={note}
          disabled={busy}
          placeholder="例如：进入编码阶段，或补齐跨平台回归测试"
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      {error && <div className="form-error" data-testid="switch-error">{error}</div>}
      {busy && <div className="hint" data-testid="switch-pending">正在整理交接卡片…</div>}
      <div className="actions">
        <span className="actions-hint"><kbd>Ctrl</kbd><kbd>Enter</kbd> 换 agent</span>
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" className="primary handoff-submit" data-testid="switch-submit" disabled={busy || !agents.length} onClick={submit}>换 agent</button>
      </div>
    </Modal>
  );
}

export function ReviewDialog({ task, agents, cliTools, quota, now, quotaMode, initialAgent, onClose, onReview }: {
  task: Task;
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  quota?: Partial<Record<AgentKind, QuotaInfo>>;
  now?: number;
  quotaMode?: QuotaDisplayMode;
  initialAgent?: AgentKind;
  onClose(): void;
  onReview(agent: AgentKind, note: string): Promise<void>; // throws on failure
}) {
  const [agent, setAgent] = useState<AgentKind>(() => {
    if (initialAgent && agents.includes(initialAgent)) return initialAgent;
    return agents.find((a) => a !== task.agent) ?? agents[0] ?? task.agent;
  });
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const nowTs = now ?? Date.now();
  const qMode = quotaMode ?? 'remaining';

  const submit = async () => {
    if (busy || !agents.length) return;
    setBusy(true);
    setError('');
    try {
      await onReview(agent, note.trim());
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal title="发起独立审查" testId="review-dialog" className="handoff-modal" onClose={onClose} onSubmit={submit}>
      <div className="handoff-modal-sub">
        来源「<span data-private="">{task.title}</span>」· 独立只读评审，不修改代码，完成后自动回传主任务
      </div>
      <div className="handoff-callout">
        启动独立上下文的只读审查子会话，按 <code>结论：PASS / FAIL</code> 与 <code>BLOCKING / NON-BLOCKING</code> 给出带文件行号依据的评审意见；留空范围时自动检查当前变更与主任务最新产出。
      </div>
      <div className="handoff-field">
        <div className="handoff-field-label">选择独立审查 Agent</div>
        <div className="agent-chip-grid" role="radiogroup" aria-label="选择独立审查 Agent" data-testid="review-agent" data-value={agent}>
          {agents.map((a) => {
            const active = agent === a;
            const q = compactQuotaHint(a, quota, nowTs, qMode, cliTools);
            return (
              <button
                key={a}
                type="button"
                role="radio"
                aria-checked={active}
                className={`agent-chip${active ? ' is-selected' : ''}`}
                data-testid="review-agent-option"
                data-agent={a}
                disabled={busy}
                onClick={() => setAgent(a)}
              >
                <AgentIcon agent={a} fallbackAgent={quotaVendorOf(a, cliTools)} />
                <span className="agent-chip-name">{agentLabel(a, cliTools)}</span>
                {q && <span className={`agent-chip-quota tone-${q.tone}`}>{q.text}</span>}
              </button>
            );
          })}
        </div>
      </div>
      <label className="handoff-field">
        <span className="handoff-field-label">自定义审查范围与重点（选填）</span>
        <textarea
          className="handoff-textarea"
          data-testid="review-note"
          rows={3}
          value={note}
          disabled={busy}
          placeholder="例如：重点检查权限校验、并发边界条件，以及是否遗漏回归测试"
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      {error && <div className="form-error" data-testid="review-error">{error}</div>}
      {busy && <div className="hint" data-testid="review-pending">正在启动独立审查会话…</div>}
      <div className="actions">
        <span className="actions-hint"><kbd>Ctrl</kbd><kbd>Enter</kbd> 发起</span>
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" className="primary handoff-submit" data-testid="review-submit" disabled={busy || !agents.length} onClick={submit}>发起审查</button>
      </div>
    </Modal>
  );
}

export function ForwardDialog({ source, card, sourceAgent, projects, tasks, agents, cliTools, onClose, onForward }: {
  source: Task;
  card: Card;
  sourceAgent: AgentKind;
  projects: Project[];
  tasks: Task[];
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  onClose(): void;
  onForward(to: ForwardBody['to'], note: string, replyBack: boolean): Promise<void>; // throws on failure
}) {
  const others = (projectId: string) =>
    tasks.filter((t) => t.projectId === projectId && t.id !== source.id && t.phase !== 'archived').sort((a, b) => a.createdAt - b.createdAt);
  const [target, setTarget] = useState(() => {
    const first = others(source.projectId)[0];
    return first ? `task:${first.id}` : `new:${source.projectId}`;
  });
  const [agent, setAgent] = useState<AgentKind>(() => (agents.includes(source.agent) ? source.agent : agents[0] ?? source.agent));
  const [note, setNote] = useState('');
  const [replyBack, setReplyBack] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const isNew = target.startsWith('new:');
  const selectedTool = isNew ? cliTools?.find((t) => t.id === agent) : undefined;

  const submit = async () => {
    if (busy || (isNew && !agents.length)) return;
    setBusy(true);
    setError('');
    try {
      const to: ForwardBody['to'] = isNew ? { projectId: target.slice(4), agent } : { taskId: target.slice(5) };
      await onForward(to, note.trim(), replyBack);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal title="转发这张卡片" testId="forward-dialog" onClose={onClose} onSubmit={submit}>
      <label>转发到
        <select data-testid="forward-target" data-private="" value={target} onChange={(e) => setTarget(e.target.value)}>
          {projects.map((p) => (
            <optgroup key={p.id} label={p.name}>
              {others(p.id).map((t) => <option key={t.id} value={`task:${t.id}`}>{t.title}</option>)}
              <option value={`new:${p.id}`}>新建任务</option>
            </optgroup>
          ))}
        </select>
      </label>
      {isNew && (
        <div className="modal-field">
          <div className="modal-field-label"><span>启动工具</span></div>
          <AgentTilePicker
            agents={agents}
            cliTools={cliTools}
            value={agent || null}
            onChange={(a) => { if (a) setAgent(a); }}
            badgeAgent={source.agent}
            disabled={!agents.length}
            compact
            testId="forward-agent"
            ariaLabel="选择启动工具"
          />
          {selectedTool?.promptArg === 'none' && (
            <span className="field-hint">提示：该 CLI 不支持启动参数传入文本，启动后请手动粘贴内容。</span>
          )}
        </div>
      )}
      <label><span>附言 <span className="opt">可选</span></span>
        <textarea data-testid="forward-note" rows={3} value={note} placeholder={FORWARD_NOTE} onChange={(e) => setNote(e.target.value)} />
      </label>
      <label className="check-row">
        <input
          type="checkbox"
          data-testid="forward-reply-back"
          checked={replyBack}
          onChange={(e) => setReplyBack(e.target.checked)}
        />
        <span>对方本轮完成后，自动把结果传回「<span data-private="">{source.title}</span>」</span>
      </label>
      <label>将发送的内容
        <pre className="preview" data-testid="forward-preview" data-private="">{forwardText({ title: source.title, agent: sourceAgent }, card.body, note, { replyBack })}</pre>
      </label>
      {error && <div className="form-error" data-testid="forward-error">{error}</div>}
      <div className="actions">
        <span className="actions-hint"><kbd>Ctrl</kbd><kbd>Enter</kbd> 转发</span>
        <button onClick={onClose}>取消</button>
        <button className="primary" data-testid="forward-submit" disabled={busy} onClick={submit}>转发</button>
      </div>
    </Modal>
  );
}

export function FeedbackDialog({ task, onClose, onFeedback }: {
  task: Task;
  onClose(): void;
  onFeedback(text: string): Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const blank = !text.trim();

  const submit = async () => {
    if (blank || busy) return;
    setBusy(true);
    const ok = await onFeedback(text);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Modal title={<>新会话继续：<span data-private="">{task.title}</span></>} testId="feedback-dialog" onClose={onClose} onSubmit={() => void submit()}>
      <div className="hint">在这个面板里开新会话继续（原会话会被结束），初始消息会带上任务需求、上一轮结果和你写的要求。要接着和当前会话对话，直接在终端里打字即可。</div>
      <label>接下来要做的事
        <textarea
          data-testid="feedback-input"
          rows={4}
          value={text}
          placeholder="写下接下来要做的事…"
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <div className="actions">
        <span className="actions-hint"><kbd>Ctrl</kbd><kbd>Enter</kbd> 开新会话</span>
        <button type="button" data-testid="feedback-cancel" onClick={onClose}>取消</button>
        <button type="button" className="primary" data-testid="feedback-new" disabled={blank || busy} onClick={() => void submit()}>开新会话</button>
      </div>
    </Modal>
  );
}
