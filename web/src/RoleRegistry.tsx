import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentKind,
  BotRole,
  CliModelCatalog,
  CliModelOption,
  CliToolInfo,
  CreateRoleBody,
  ReasoningEffort,
  UpdateRoleBody,
} from '../../shared/protocol.ts';
import { agentLabel, isDeepAgent, quotaVendorOf, REASONING_EFFORT_LABELS, TASK_COLORS } from '../../shared/protocol.ts';
import { AgentIcon } from './agentIcons.tsx';
import { AgentTilePicker } from './AgentTilePicker.tsx';

export const ROLE_AVATAR_OPTIONS: Array<{ id: string; label: string }> = [
  { id: 'bulb', label: '灵感' },
  { id: 'palette', label: '设计' },
  { id: 'gear', label: '工程' },
  { id: 'shield', label: '审查' },
  { id: 'briefcase', label: '统筹' },
  { id: 'check', label: '核查' },
  { id: 'code', label: '代码' },
  { id: 'sparkles', label: '创意' },
  { id: 'bot', label: '助手' },
];

export function RoleAvatarGlyph({ avatar, color, size = 38 }: { avatar: string; color: string; size?: number }) {
  const iconSize = Math.round(size * 0.54);
  return (
    <span
      className="role-avatar-badge"
      style={{
        width: size,
        height: size,
        background: `radial-gradient(circle at 30% 25%, ${color}42, ${color}18 70%, rgba(12,14,23,0.9))`,
        borderColor: `${color}66`,
        color,
      }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        {avatar === 'bulb' && (
          <>
            <path d="M9 18h6M10 21h4" />
            <path d="M12 3a6 6 0 0 0-3.5 10.9c.7.5 1.1 1.2 1.2 2.1h4.6c.1-.9.5-1.6 1.2-2.1A6 6 0 0 0 12 3z" />
          </>
        )}
        {avatar === 'palette' && (
          <>
            <path d="M12 3a9 9 0 1 0 0 18h1.2a2.2 2.2 0 0 0 1.6-3.7 1.8 1.8 0 0 1 1.3-3.1H18a3 3 0 0 0 3-3A8.2 8.2 0 0 0 12 3z" />
            <circle cx="8" cy="10" r="1" fill="currentColor" />
            <circle cx="12" cy="7.5" r="1" fill="currentColor" />
            <circle cx="16" cy="10" r="1" fill="currentColor" />
          </>
        )}
        {avatar === 'gear' && (
          <>
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </>
        )}
        {avatar === 'shield' && (
          <>
            <path d="M12 3l7 3v5c0 4.6-3 8.5-7 10-4-1.5-7-5.4-7-10V6l7-3z" />
            <path d="M9.5 12l1.8 1.8 3.5-3.6" />
          </>
        )}
        {avatar === 'briefcase' && (
          <>
            <rect x="3" y="7" width="18" height="13" rx="2" />
            <path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" />
            <path d="M3 12h18" />
          </>
        )}
        {avatar === 'check' && (
          <>
            <circle cx="12" cy="12" r="9" />
            <path d="M8.5 12.2l2.3 2.3 4.7-4.8" />
          </>
        )}
        {avatar === 'code' && (
          <>
            <polyline points="8 7 3 12 8 17" />
            <polyline points="16 7 21 12 16 17" />
            <line x1="14" y1="5" x2="10" y2="19" />
          </>
        )}
        {avatar === 'sparkles' && (
          <>
            <path d="M12 3l1.7 4.8L18.5 9.5l-4.8 1.7L12 16l-1.7-4.8L5.5 9.5l4.8-1.7L12 3z" />
            <path d="M18.5 15l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7.7-2z" />
          </>
        )}
        {!['bulb', 'palette', 'gear', 'shield', 'briefcase', 'check', 'code', 'sparkles'].includes(avatar) && (
          <>
            <rect x="4" y="7" width="16" height="12" rx="3" />
            <path d="M12 3v4M9 13h.01M15 13h.01" />
          </>
        )}
      </svg>
    </span>
  );
}

interface RoleFormState {
  name: string;
  avatar: string;
  color: string;
  description: string;
  systemPrompt: string;
  agent: AgentKind;
  model: string;
  reasoningEffort: ReasoningEffort | '';
  readOnly: boolean;
}

const CUSTOM_MODEL_SENTINEL = '__custom__';

function formatRoleModelSummary(role: BotRole, cliTools?: CliToolInfo[]): string {
  const parts: string[] = [];
  if (role.model) parts.push(role.model);
  if (role.reasoningEffort) parts.push(`推理:${role.reasoningEffort}`);
  parts.push(agentLabel(role.agent, cliTools));
  return parts.join(' · ');
}

export function RoleRegistry({
  roles,
  agents,
  cliTools,
  onRolesChanged,
  onNotice,
}: {
  roles: BotRole[];
  agents: AgentKind[];
  cliTools?: CliToolInfo[];
  onRolesChanged?(roles: BotRole[]): void;
  onNotice?(msg: string): void;
}) {
  const [editing, setEditing] = useState<BotRole | 'new' | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [customModelMode, setCustomModelMode] = useState(false);
  const [catalogByAgent, setCatalogByAgent] = useState<Record<string, CliModelCatalog>>({});
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const fetchSeqRef = useRef(0);
  const [form, setForm] = useState<RoleFormState>({
    name: '',
    avatar: 'bot',
    color: TASK_COLORS[0],
    description: '',
    systemPrompt: '',
    agent: agents[0] ?? 'claude',
    model: '',
    reasoningEffort: '',
    readOnly: true,
  });

  const availableSet = useMemo(() => new Set(agents), [agents]);

  const loadCatalog = useCallback(async (targetAgent: AgentKind, refresh = false) => {
    if (!targetAgent) return;
    const seq = ++fetchSeqRef.current;
    setLoadingCatalog(true);
    try {
      const url = `/api/cli/models?agent=${encodeURIComponent(targetAgent)}${refresh ? '&refresh=1' : ''}`;
      const res = await fetch(url);
      if (!res.ok) return;
      const json = (await res.json()) as CliModelCatalog;
      if (fetchSeqRef.current !== seq) return;
      setCatalogByAgent((prev) => ({ ...prev, [targetAgent]: json }));
    } catch {
      /* ignore transient fetch failures */
    } finally {
      if (fetchSeqRef.current === seq) setLoadingCatalog(false);
    }
  }, []);

  useEffect(() => {
    if (editing === null || !form.agent) return;
    if (catalogByAgent[form.agent]) return;
    void loadCatalog(form.agent, false);
  }, [editing, form.agent, catalogByAgent, loadCatalog]);

  const activeCatalog = catalogByAgent[form.agent];

  const selectedModelOption = useMemo<CliModelOption | undefined>(
    () => activeCatalog?.models.find((m) => m.slug === form.model),
    [activeCatalog, form.model],
  );

  const groupedModels = useMemo(() => {
    const groups: Array<{ name: string; items: CliModelOption[] }> = [];
    const byName = new Map<string, CliModelOption[]>();
    for (const m of activeCatalog?.models ?? []) {
      const g = m.group || '可用模型';
      let arr = byName.get(g);
      if (!arr) {
        arr = [];
        byName.set(g, arr);
        groups.push({ name: g, items: arr });
      }
      arr.push(m);
    }
    return groups;
  }, [activeCatalog]);

  const effortOptions = useMemo<ReasoningEffort[]>(() => {
    if (!activeCatalog?.supportsEffort) return [];
    if (selectedModelOption?.supportedEfforts?.length) return selectedModelOption.supportedEfforts;
    return activeCatalog.supportedEfforts;
  }, [activeCatalog, selectedModelOption]);

  const hasSavedModelInCatalog = !form.model || Boolean(activeCatalog?.models.some((m) => m.slug === form.model));
  const useModelSelect = Boolean(activeCatalog && activeCatalog.models.length > 0 && !customModelMode);

  const openCreate = () => {
    setError('');
    setCustomModelMode(false);
    const defaultAgent = agents[0] ?? 'claude';
    setForm({
      name: '',
      avatar: 'bot',
      color: TASK_COLORS[roles.length % TASK_COLORS.length],
      description: '',
      systemPrompt: '',
      agent: defaultAgent,
      model: '',
      reasoningEffort: '',
      readOnly: true,
    });
    setEditing('new');
  };

  const openEdit = (role: BotRole) => {
    setError('');
    setCustomModelMode(false);
    setForm({
      name: role.name,
      avatar: role.avatar || 'bot',
      color: role.color || TASK_COLORS[0],
      description: role.description,
      systemPrompt: role.systemPrompt,
      agent: role.agent,
      model: role.model ?? '',
      reasoningEffort: role.reasoningEffort ?? '',
      readOnly: role.readOnly,
    });
    setEditing(role);
  };

  const handleSave = async () => {
    setError('');
    if (!form.name.trim()) { setError('请输入职位名称'); return; }
    if (!form.systemPrompt.trim()) { setError('请输入角色系统提示词'); return; }
    setSaving(true);
    try {
      const payload: CreateRoleBody | UpdateRoleBody = {
        name: form.name.trim(),
        avatar: form.avatar,
        color: form.color,
        description: form.description.trim(),
        systemPrompt: form.systemPrompt.trim(),
        agent: form.agent,
        model: form.model.trim(),
        reasoningEffort: form.reasoningEffort,
        readOnly: form.readOnly,
      };
      const isNew = editing === 'new';
      const url = isNew ? '/api/roles' : `/api/roles/${encodeURIComponent((editing as BotRole).id)}`;
      const res = await fetch(url, {
        method: isNew ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || '保存失败');
      setEditing(null);
      onNotice?.(isNew ? `已新建职位 @${json.name}` : `已更新职位 @${json.name}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (role: BotRole) => {
    setError('');
    try {
      const res = await fetch(`/api/roles/${encodeURIComponent(role.id)}`, { method: 'DELETE' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || '删除失败');
      setConfirmDeleteId(null);
      onNotice?.(`已删除职位 @${role.name}`);
    } catch (e) {
      onNotice?.((e as Error).message);
    }
  };

  const handleResetDefaults = async () => {
    try {
      const res = await fetch('/api/roles/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || '恢复默认失败');
      setConfirmReset(false);
      onRolesChanged?.(json.roles ?? []);
      onNotice?.('已恢复默认预置职位');
    } catch (e) {
      onNotice?.((e as Error).message);
    }
  };

  const cliChoices = useMemo(() => {
    // Only deep-adapted CLIs (+ fake in tests) provide lifecycle hooks required by RoomHall; preserve already-saved role agents for editing.
    const ids = new Set<string>(agents.filter((a) => isDeepAgent(a) || a === 'fake'));
    for (const r of roles) ids.add(r.agent);
    return [...ids];
  }, [agents, roles]);

  return (
    <div className="role-reg" data-testid="role-registry">
      <div className="role-reg-head">
        <div>
          <h2 className="role-reg-title">职位工牌 <span className="role-reg-count">{roles.length} 位</span></h2>
          <p className="role-reg-sub">预设团队角色绑定不同 CLI、模型与只读/读写权限，在群聊大厅里直接 @ 即可安全调度。</p>
        </div>
        <div className="role-reg-actions">
          {confirmReset ? (
            <>
              <button type="button" className="ghost danger" onClick={() => void handleResetDefaults()} data-testid="role-reset-confirm">
                确认重置内置职位？
              </button>
              <button type="button" className="ghost" onClick={() => setConfirmReset(false)}>
                取消
              </button>
            </>
          ) : (
            <button type="button" className="ghost" onClick={() => setConfirmReset(true)} data-testid="role-reset-btn">
              恢复默认
            </button>
          )}
          <button type="button" className="primary" onClick={openCreate} data-testid="role-create-btn">
            + 新建职位
          </button>
        </div>
      </div>

      <div className="role-card-grid" data-testid="role-card-grid">
        {roles.map((r) => {
          const online = availableSet.has(r.agent);
          const agySoftReadOnly = r.readOnly && r.agent === 'agy';
          return (
            <article key={r.id} className="role-lanyard-card" data-testid={`role-card-${r.id}`}>
              <div className="role-lanyard-strap" style={{ background: `linear-gradient(180deg, ${r.color}, ${r.color}55)` }} />
              <div className="role-lanyard-clip" />
              <div className="role-card-body">
                <div className="role-card-top">
                  <RoleAvatarGlyph avatar={r.avatar} color={r.color} size={52} />
                  <div className="role-card-ops">
                    <button type="button" className="ghost small" onClick={() => { setConfirmDeleteId(null); openEdit(r); }} data-testid={`role-edit-${r.id}`}>
                      编辑
                    </button>
                    {confirmDeleteId === r.id ? (
                      <>
                        <button type="button" className="ghost small danger" onClick={() => void handleDelete(r)} data-testid={`role-del-confirm-${r.id}`}>
                          确认删
                        </button>
                        <button type="button" className="ghost small" onClick={() => setConfirmDeleteId(null)}>
                          取消
                        </button>
                      </>
                    ) : (
                      <button type="button" className="ghost small danger" onClick={() => setConfirmDeleteId(r.id)} data-testid={`role-del-${r.id}`}>
                        删除
                      </button>
                    )}
                  </div>
                </div>
                <div className="role-card-name-row">
                  <strong className="role-card-name">@{r.name}</strong>
                  <span
                    className={`role-perm-tag ${r.readOnly ? 'is-ro' : 'is-rw'}`}
                    title={agySoftReadOnly ? 'Antigravity 无只读沙箱参数，调度时自动参与仓库写锁串行保护并执行事后 git 审计' : r.readOnly ? '只读隔离：支持多只读角色并行执行' : '可写执行：受仓库级单写锁串行保护'}
                  >
                    {agySoftReadOnly ? '只读·写锁保护' : r.readOnly ? '只读' : '可写'}
                  </span>
                </div>
                <p className="role-card-desc">{r.description || '自定义角色职位'}</p>
                <div className="role-card-foot" style={{ borderTopColor: `${r.color}44` }}>
                  <span className="role-cli-pill">
                    <AgentIcon agent={r.agent} fallbackAgent={quotaVendorOf(r.agent, cliTools)} />
                    <span>{formatRoleModelSummary(r, cliTools)}</span>
                  </span>
                  {!online && <span className="role-cli-off">未启用</span>}
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {editing !== null && (
        <div className="modal-back" role="dialog" aria-modal="true" onClick={() => !saving && setEditing(null)}>
          <div className="modal role-modal" onClick={(e) => e.stopPropagation()} data-testid="role-editor-modal">
            <h3>{editing === 'new' ? '新建职位工牌' : `编辑职位：@${editing.name}`}</h3>
            <div className="role-form">
              <div className="role-form-row">
                <label>
                  <span>职位名称（@ 提及用）</span>
                  <input
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    placeholder="如：安全审计员、架构师"
                    data-testid="role-input-name"
                    autoFocus
                  />
                </label>
                <label>
                  <span>权限边界</span>
                  <select
                    value={form.readOnly ? 'ro' : 'rw'}
                    onChange={(e) => setForm((f) => ({ ...f, readOnly: e.target.value === 'ro' }))}
                    data-testid="role-input-perm"
                  >
                    <option value="ro">只读角色（审查/方案/调研，不改代码）</option>
                    <option value="rw">可写角色（实现/修改代码，受写锁保护）</option>
                  </select>
                </label>
              </div>

              <div className="role-field">
                <span>绑定 CLI</span>
                <AgentTilePicker
                  agents={cliChoices}
                  cliTools={cliTools}
                  value={form.agent}
                  onChange={(nextAgent) => {
                    if (!nextAgent) return;
                    setCustomModelMode(false);
                    setForm((f) => ({ ...f, agent: nextAgent, model: '', reasoningEffort: '' }));
                  }}
                  compact
                  testId="role-input-agent"
                  ariaLabel="选择绑定 CLI"
                  renderMeta={(a) => (!availableSet.has(a) ? <span className="agent-tile-off">未启用</span> : null)}
                />
              </div>

              <div className="role-form-row role-form-row-model">
                <label>
                  <span className="role-label-head">
                    <span>指定模型（可选）</span>
                    <button
                      type="button"
                      className="role-inline-link"
                      disabled={loadingCatalog}
                      onClick={() => void loadCatalog(form.agent, true)}
                      data-testid="role-models-refresh"
                      title="重新读取当前 CLI 的可用模型列表"
                    >
                      {loadingCatalog ? '加载中…' : '刷新列表'}
                    </button>
                  </span>
                  {useModelSelect ? (
                    <select
                      value={form.model}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === CUSTOM_MODEL_SENTINEL) {
                          setCustomModelMode(true);
                          return;
                        }
                        const opt = activeCatalog?.models.find((m) => m.slug === val);
                        setForm((f) => {
                          const nextAllowed = opt?.supportedEfforts ?? activeCatalog?.supportedEfforts ?? [];
                          const keepEffort = !f.reasoningEffort || nextAllowed.includes(f.reasoningEffort);
                          return { ...f, model: val, reasoningEffort: keepEffort ? f.reasoningEffort : '' };
                        });
                      }}
                      data-testid="role-input-model"
                    >
                      <option value="">
                        {activeCatalog?.currentDefaultModel
                          ? `跟随默认（${activeCatalog.currentDefaultModel}）`
                          : '跟随 CLI 默认'}
                      </option>
                      {!hasSavedModelInCatalog && form.model && (
                        <option value={form.model}>{form.model}（已保存）</option>
                      )}
                      {groupedModels.length > 1
                        ? groupedModels.map((g) => (
                          <optgroup key={g.name} label={g.name}>
                            {g.items.map((m) => (
                              <option key={m.slug} value={m.slug}>{m.label}</option>
                            ))}
                          </optgroup>
                        ))
                        : (activeCatalog?.models ?? []).map((m) => (
                          <option key={m.slug} value={m.slug}>{m.label}</option>
                        ))}
                      {activeCatalog?.allowCustomModel && (
                        <option value={CUSTOM_MODEL_SENTINEL}>手动输入自定义模型标识…</option>
                      )}
                    </select>
                  ) : (
                    <div className="role-custom-model-row">
                      <input
                        value={form.model}
                        onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
                        placeholder={form.agent === 'claude' ? '留空用默认，或填 opus / sonnet / 模型全名' : '留空用默认，或填模型标识'}
                        data-testid="role-input-model"
                      />
                      {activeCatalog && activeCatalog.models.length > 0 && (
                        <button
                          type="button"
                          className="ghost small"
                          onClick={() => setCustomModelMode(false)}
                        >
                          选列表
                        </button>
                      )}
                    </div>
                  )}
                </label>
                <label>
                  <span>推理等级（可选）</span>
                  {activeCatalog?.supportsEffort ? (
                    <select
                      value={form.reasoningEffort}
                      onChange={(e) => setForm((f) => ({ ...f, reasoningEffort: e.target.value as ReasoningEffort | '' }))}
                      data-testid="role-input-effort"
                    >
                      <option value="">
                        {selectedModelOption?.effortBakedIn && selectedModelOption.defaultEffort
                          ? `跟随模型内置档位（${REASONING_EFFORT_LABELS[selectedModelOption.defaultEffort]}）`
                          : selectedModelOption?.defaultEffort
                            ? `跟随模型默认（${REASONING_EFFORT_LABELS[selectedModelOption.defaultEffort]}）`
                            : activeCatalog.currentDefaultEffort
                              ? `跟随 CLI 默认（${REASONING_EFFORT_LABELS[activeCatalog.currentDefaultEffort]}）`
                              : '跟随 CLI 默认'}
                      </option>
                      {effortOptions.map((eff) => (
                        <option key={eff} value={eff}>{REASONING_EFFORT_LABELS[eff]}</option>
                      ))}
                    </select>
                  ) : (
                    <select disabled value="" data-testid="role-input-effort">
                      <option value="">当前 CLI 暂不支持指定推理等级</option>
                    </select>
                  )}
                </label>
              </div>

              <div className="role-catalog-meta" data-testid="role-catalog-meta">
                  <span className="role-catalog-meta-title">模型目录说明</span>
                  <span className="role-catalog-meta-text">
                    {selectedModelOption?.desc
                      ? selectedModelOption.desc
                      : selectedModelOption?.effortBakedIn
                        ? '该模型名称已含默认档位；如另选推理等级将传 --effort 覆盖。'
                        : activeCatalog?.sourceNote
                          ? `${activeCatalog.sourceNote}（共 ${activeCatalog.models.length} 个模型）`
                          : loadingCatalog
                            ? '正在读取当前 CLI 模型列表…'
                            : '留空将沿用本机 CLI 默认配置'}
                  </span>
                </div>

              <div className="role-form-row">
                <label>
                  <span>图标样式</span>
                  <div className="role-pick-strip">
                    {ROLE_AVATAR_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`role-pick-btn ${form.avatar === opt.id ? 'on' : ''}`}
                        onClick={() => setForm((f) => ({ ...f, avatar: opt.id }))}
                        title={opt.label}
                      >
                        <RoleAvatarGlyph avatar={opt.id} color={form.color} size={24} />
                      </button>
                    ))}
                  </div>
                </label>
                <label>
                  <span>工牌配色</span>
                  <div className="role-pick-strip">
                    {TASK_COLORS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className={`role-color-dot ${form.color === c ? 'on' : ''}`}
                        style={{ background: c }}
                        onClick={() => setForm((f) => ({ ...f, color: c }))}
                        aria-label={`选择颜色 ${c}`}
                      />
                    ))}
                  </div>
                </label>
              </div>

              <label>
                <span>一句话职责简介</span>
                <input
                  value={form.description}
                  onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                  placeholder="显示在工牌卡片和 @ 补全列表里"
                  data-testid="role-input-desc"
                />
              </label>

              <label>
                <span>角色系统提示词（职责与行为规范）</span>
                <textarea
                  rows={5}
                  value={form.systemPrompt}
                  onChange={(e) => setForm((f) => ({ ...f, systemPrompt: e.target.value }))}
                  placeholder="描述该职位的专业视角、输出格式、边界要求..."
                  data-testid="role-input-prompt"
                />
              </label>

              {error && <div className="form-err">{error}</div>}
            </div>
            <div className="modal-actions">
              <button type="button" className="ghost" disabled={saving} onClick={() => setEditing(null)}>取消</button>
              <button type="button" className="primary" disabled={saving} onClick={() => void handleSave()} data-testid="role-save-btn">
                {saving ? '保存中…' : '保存职位'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
