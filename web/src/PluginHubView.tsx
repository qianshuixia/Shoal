import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CockpitPluginIcon, CockpitPluginView, CockpitSnapshot } from '../../shared/protocol.ts';

const ACTIVE_PLUGIN_KEY = 'shoal.pluginHub.activeId';

export function pluginShortLabel(plugin: CockpitPluginView): string {
  switch (plugin.id) {
    case 'site-data-hub':
      return '网站数据';
    case 'linkbase':
      return '外链';
    case 'creator-ops':
      return '创作';
    case 'fuxi-kb':
      return '知识库';
    default:
      return plugin.name;
  }
}

export function PluginIcon({ icon }: { icon?: CockpitPluginIcon }) {
  switch (icon) {
    case 'chart':
      return (
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M2.5 13.5h11" strokeLinecap="round" />
          <path d="M4.5 11V8" strokeLinecap="round" />
          <path d="M8 11V4.5" strokeLinecap="round" />
          <path d="M11.5 11V6.5" strokeLinecap="round" />
        </svg>
      );
    case 'link':
      return (
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M6.8 9.2l2.4-2.4" strokeLinecap="round" />
          <path d="M9.4 4.6l1.2-1.2a2.5 2.5 0 013.5 3.5l-1.2 1.2" strokeLinecap="round" />
          <path d="M6.6 11.4l-1.2 1.2a2.5 2.5 0 01-3.5-3.5l1.2-1.2" strokeLinecap="round" />
        </svg>
      );
    case 'video':
      return (
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <rect x="2" y="3.2" width="12" height="9.6" rx="1.8" />
          <path d="M6.7 6.1l3.6 1.9-3.6 1.9V6.1z" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'book':
      return (
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M2.5 3.5h4.2a1.8 1.8 0 011.8 1.8v7.4a1.4 1.4 0 00-1.4-1.4H2.5V3.5z" strokeLinejoin="round" />
          <path d="M13.5 3.5H9.3a1.8 1.8 0 00-1.8 1.8v7.4a1.4 1.4 0 011.4-1.4h4.6V3.5z" strokeLinejoin="round" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
          <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
        </svg>
      );
  }
}

export function stateDotClass(plugin: CockpitPluginView): string {
  if (!plugin.hasService) return 'is-ok';
  switch (plugin.serviceState) {
    case 'running':
    case 'external':
      return 'is-ok';
    case 'starting':
      return 'is-warn';
    case 'crashed':
      return 'is-danger';
    default:
      return 'is-muted';
  }
}

export function stateLabel(plugin: CockpitPluginView): string {
  if (!plugin.hasService) return '已连接';
  switch (plugin.serviceState) {
    case 'running':
      return '托管运行中';
    case 'external':
      return '复用外部实例';
    case 'starting':
      return '正在启动服务…';
    case 'crashed':
      return '服务启动异常';
    case 'stopped':
    default:
      return plugin.startMode === 'on-demand' ? '按需待启' : '已停止';
  }
}

export function isPluginReady(plugin: CockpitPluginView): boolean {
  if (!plugin.hasService) return true;
  return plugin.serviceState === 'running' || plugin.serviceState === 'external';
}

export function PluginHubView({
  visible,
  plugins,
  onCockpitUpdated,
}: {
  visible: boolean;
  plugins: CockpitPluginView[];
  onCockpitUpdated: (cockpit: CockpitSnapshot) => void;
}) {
  const [activeId, setActiveId] = useState<string>(() => {
    try {
      return localStorage.getItem(ACTIVE_PLUGIN_KEY) || '';
    } catch {
      return '';
    }
  });
  const [mountedIds, setMountedIds] = useState<string[]>([]);
  const [reloadNonce, setReloadNonce] = useState<Record<string, number>>({});
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const autoStartedRef = useRef<Set<string>>(new Set());

  const resolvedActiveId = useMemo(() => {
    if (plugins.length === 0) return '';
    if (activeId && plugins.some((p) => p.id === activeId)) return activeId;
    return plugins[0].id;
  }, [plugins, activeId]);

  const activePlugin = useMemo(
    () => plugins.find((p) => p.id === resolvedActiveId) ?? null,
    [plugins, resolvedActiveId],
  );

  useEffect(() => {
    if (!resolvedActiveId) return;
    try {
      localStorage.setItem(ACTIVE_PLUGIN_KEY, resolvedActiveId);
    } catch {
      // ignore storage errors
    }
  }, [resolvedActiveId]);

  // Lazy-mount iframe only once the user visits this view AND the plugin service is ready.
  useEffect(() => {
    if (!visible || !activePlugin) return;
    if (isPluginReady(activePlugin)) {
      setMountedIds((prev) => (prev.includes(activePlugin.id) ? prev : [...prev, activePlugin.id]));
    } else if (
      activePlugin.hasService &&
      activePlugin.serviceState === 'stopped' &&
      activePlugin.startMode === 'on-demand' &&
      !autoStartedRef.current.has(activePlugin.id)
    ) {
      autoStartedRef.current.add(activePlugin.id);
      void runPluginPost(`/api/cockpit/plugins/${encodeURIComponent(activePlugin.id)}/start`, `start:${activePlugin.id}`);
    }
  }, [visible, activePlugin]);

  // Prune removed plugins from mounted set
  useEffect(() => {
    const valid = new Set(plugins.map((p) => p.id));
    setMountedIds((prev) => {
      const next = prev.filter((id) => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [plugins]);

  const runPluginPost = useCallback(
    async (endpoint: string, busyKey: string) => {
      setBusyAction(busyKey);
      setActionErr(null);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        const json = (await res.json().catch(() => ({}))) as CockpitSnapshot & { error?: string };
        if (!res.ok) {
          setActionErr(json.error || `请求失败（HTTP ${res.status}）`);
          return;
        }
        onCockpitUpdated(json);
      } catch (e) {
        setActionErr((e as Error).message || '网络请求失败');
      } finally {
        setBusyAction(null);
      }
    },
    [onCockpitUpdated],
  );

  const refreshFrame = useCallback((id: string) => {
    setReloadNonce((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
    setMountedIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  }, []);

  if (plugins.length === 0) {
    return null;
  }

  return (
    <section
      className="plugin-hub-view"
      data-testid="plugin-hub-view"
      aria-label="本地插件中台"
      style={{ display: visible ? 'flex' : 'none' }}
    >
      <header className="plugin-hub-bar">
        <div className="plugin-hub-tabs" role="tablist" aria-label="本地插件切换">
          {plugins.map((p) => {
            const on = p.id === resolvedActiveId;
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={on}
                className={`plugin-hub-tab${on ? ' is-on' : ''}`}
                data-testid={`plugin-tab-${p.id}`}
                title={p.description ? `${p.name} — ${p.description}` : p.name}
                onClick={() => {
                  setActionErr(null);
                  setActiveId(p.id);
                }}
              >
                <span className={`plugin-dot ${stateDotClass(p)}`} aria-hidden="true" />
                <PluginIcon icon={p.icon} />
                <span>{p.name}</span>
              </button>
            );
          })}
        </div>

        {activePlugin && (
          <div className="plugin-hub-actions">
            <span className="plugin-hub-status" title={activePlugin.serviceError || activePlugin.url}>
              <span className={`plugin-dot ${stateDotClass(activePlugin)}`} aria-hidden="true" />
              <span>{stateLabel(activePlugin)}</span>
            </span>
            <button
              type="button"
              className="plugin-act-btn"
              title="刷新当前插件网页"
              disabled={!isPluginReady(activePlugin)}
              onClick={() => refreshFrame(activePlugin.id)}
            >
              刷新
            </button>
            {activePlugin.hasService && (
              <button
                type="button"
                className="plugin-act-btn"
                title={isPluginReady(activePlugin) ? '重启关联的本地服务' : '启动关联的本地服务'}
                disabled={busyAction !== null}
                onClick={() => {
                  const isReady = isPluginReady(activePlugin);
                  const ep = isReady
                    ? `/api/cockpit/plugins/${encodeURIComponent(activePlugin.id)}/restart`
                    : `/api/cockpit/plugins/${encodeURIComponent(activePlugin.id)}/start`;
                  void runPluginPost(ep, `${isReady ? 'restart' : 'start'}:${activePlugin.id}`).then(() => {
                    refreshFrame(activePlugin.id);
                  });
                }}
              >
                {busyAction?.endsWith(`:${activePlugin.id}`)
                  ? '处理中…'
                  : isPluginReady(activePlugin)
                    ? '重启服务'
                    : '启动服务'}
              </button>
            )}
            <a
              className="plugin-act-btn"
              href={activePlugin.url}
              target="_blank"
              rel="noreferrer"
              title={`在外部浏览器打开 ${activePlugin.url}`}
            >
              新窗口 ↗
            </a>
            <button
              type="button"
              className="plugin-act-btn"
              title="重新扫描本地 plugins/*/manifest.json 插件配置"
              disabled={busyAction !== null}
              onClick={() => void runPluginPost('/api/cockpit/reload', 'reload')}
            >
              重载插件
            </button>
          </div>
        )}
      </header>

      {actionErr && (
        <div className="plugin-hub-alert" role="alert">
          <span>{actionErr}</span>
          <button type="button" className="plugin-act-btn" onClick={() => setActionErr(null)}>
            关闭
          </button>
        </div>
      )}

      <div className="plugin-hub-stage">
        {plugins.map((p) => {
          const isActive = p.id === resolvedActiveId;
          const ready = isPluginReady(p);
          const mounted = mountedIds.includes(p.id);
          const nonce = reloadNonce[p.id] ?? 0;
          if (!mounted && !isActive) return null;
          return (
            <div
              key={p.id}
              className="plugin-hub-pane"
              style={{ display: isActive ? 'flex' : 'none' }}
            >
              {mounted && ready ? (
                <iframe
                  key={`${p.id}-${nonce}`}
                  className="plugin-hub-frame"
                  src={p.url}
                  title={p.name}
                  referrerPolicy="no-referrer"
                />
              ) : (
                <div className="plugin-hub-empty">
                  <div className="plugin-hub-empty-card">
                    <div className="plugin-hub-empty-head">
                      <span className={`plugin-dot ${stateDotClass(p)}`} />
                      <strong>{p.name}</strong>
                      <span className="plugin-hub-empty-state">{stateLabel(p)}</span>
                    </div>
                    {p.description && <p className="plugin-hub-empty-desc">{p.description}</p>}
                    {p.serviceError && <p className="plugin-hub-empty-err">{p.serviceError}</p>}
                    <div className="plugin-hub-empty-btns">
                      {p.hasService && (
                        <button
                          type="button"
                          className="btn primary"
                          disabled={busyAction !== null}
                          onClick={() =>
                            void runPluginPost(
                              `/api/cockpit/plugins/${encodeURIComponent(p.id)}/start`,
                              `start:${p.id}`,
                            )
                          }
                        >
                          {p.serviceState === 'starting' ? '启动中…' : '立即启动服务'}
                        </button>
                      )}
                      <button type="button" className="btn ghost" onClick={() => refreshFrame(p.id)}>
                        直接加载页面
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
