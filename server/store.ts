import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { BotRole, Card, ChatRoom, Project, SessionInfo, Settings, Task } from '../shared/protocol.ts';
import { CARDS_PER_TASK, DEFAULT_SETTINGS, isValidAgyModel, TASK_COLORS } from '../shared/protocol.ts';
import { sanitizeCliPrefs, sanitizeStoredCustomClis } from './cliRegistry.ts';
import { cleanTitle } from './titles.ts';

// Pre-muted palette; tasks stored with these are migrated to the TASK_COLORS entry at the same index.
export const LEGACY_TASK_COLORS = [
  '#4f9dff', '#ff7a45', '#36cfc9', '#f759ab', '#ffd666',
  '#95de64', '#b37feb', '#ff4d4f', '#d4b106',
] as const;

export interface Store {
  projects(): Project[];
  tasks(): Task[];
  sessions(): SessionInfo[];
  cards(): Card[];
  roles(): BotRole[];
  rooms(): ChatRoom[];
  settings(): Settings;
  setSettings(s: Settings): void;
  getProject(id: string): Project | undefined;
  getTask(id: string): Task | undefined;
  getSession(id: string): SessionInfo | undefined;
  getCard(id: string): Card | undefined;
  getTaskCards(taskId: string): Card[];
  getRole(id: string): BotRole | undefined;
  getRoom(id: string): ChatRoom | undefined;
  flushSync?(): void;
  addProject(p: Project): void;
  updateProject(p: Project): void;
  addTask(t: Task): void;
  updateTask(t: Task): void;
  updateTasks(ts: Task[]): void;
  removeTask(id: string): void; // also drops the task's sessions and cards
  removeProject(id: string): void; // also drops all its tasks, their sessions and cards (one save)
  saveSession(s: SessionInfo): void;
  saveSessions(ss: SessionInfo[]): void;
  removeSession(id: string): void;
  addCard(c: Card): void; // keeps only the newest CARDS_PER_TASK cards of the task
  upsertRole(r: BotRole): void;
  setRoles(rs: BotRole[]): void;
  removeRole(id: string): void;
  addRoom(r: ChatRoom): void;
  updateRoom(r: ChatRoom): void;
  removeRoom(id: string): void;
}

interface StateFile {
  version: 1;
  projects: Project[];
  tasks: Task[];
  sessions: SessionInfo[];
  cards?: Card[]; // missing in files saved before M2
  roles?: BotRole[];
  rooms?: ChatRoom[];
  settings?: Settings; // missing in older files
}

function createStore(onChange: (s: Store) => void, init?: Partial<StateFile>): Store {
  const projects = new Map<string, Project>((init?.projects ?? []).map(p => [p.id, p]));
  const tasks = new Map<string, Task>((init?.tasks ?? []).map(t => [t.id, t]));
  const sessions = new Map<string, SessionInfo>((init?.sessions ?? []).map(s => [s.id, s]));
  const cards = new Map<string, Card>((init?.cards ?? []).map(c => [c.id, c]));
  const cardsByTask = new Map<string, string[]>();
  for (const c of cards.values()) {
    const list = cardsByTask.get(c.taskId);
    if (list) list.push(c.id);
    else cardsByTask.set(c.taskId, [c.id]);
  }
  const roles = new Map<string, BotRole>((init?.roles ?? []).map(r => [r.id, r]));
  const rooms = new Map<string, ChatRoom>((init?.rooms ?? []).map(r => [r.id, r]));
  let settings: Settings = { ...DEFAULT_SETTINGS };
  if (typeof init?.settings?.aiTitles === 'boolean') settings.aiTitles = init.settings.aiTitles;
  if (init?.settings?.closeAction === 'tray' || init?.settings?.closeAction === 'quit') settings.closeAction = init.settings.closeAction;
  if (typeof init?.settings?.autoDelegate === 'boolean') settings.autoDelegate = init.settings.autoDelegate;
  if (typeof init?.settings?.richOutputHints === 'boolean') settings.richOutputHints = init.settings.richOutputHints;
  if (typeof init?.settings?.showCockpit === 'boolean') settings.showCockpit = init.settings.showCockpit;
  if (typeof init?.settings?.delegationRules === 'string') settings.delegationRules = init.settings.delegationRules;
  if (isValidAgyModel(init?.settings?.agyModel) && init.settings.agyModel) settings.agyModel = init.settings.agyModel;
  const restoredPrefs = sanitizeCliPrefs(init?.settings?.cliPrefs);
  if (restoredPrefs) settings.cliPrefs = restoredPrefs;
  const restoredCustom = sanitizeStoredCustomClis(init?.settings?.customClis);
  if (restoredCustom) settings.customClis = restoredCustom;
  const store: Store = {
    settings: () => structuredClone(settings),
    setSettings: s => { settings = structuredClone(s); onChange(store); },
    projects: () => [...projects.values()],
    tasks: () => [...tasks.values()],
    sessions: () => [...sessions.values()],
    cards: () => [...cards.values()],
    roles: () => [...roles.values()],
    rooms: () => [...rooms.values()],
    getProject: id => projects.get(id),
    getTask: id => tasks.get(id),
    getSession: id => sessions.get(id),
    getCard: id => cards.get(id),
    getTaskCards: taskId => {
      const ids = cardsByTask.get(taskId);
      if (!ids?.length) return [];
      const out: Card[] = [];
      for (const cid of ids) {
        const c = cards.get(cid);
        if (c) out.push(c);
      }
      return out;
    },
    getRole: id => roles.get(id),
    getRoom: id => rooms.get(id),
    addProject: p => { projects.set(p.id, p); onChange(store); },
    updateProject: p => { projects.set(p.id, p); onChange(store); },
    addTask: t => { tasks.set(t.id, t); onChange(store); },
    updateTask: t => { tasks.set(t.id, t); onChange(store); },
    updateTasks: ts => {
      if (!ts.length) return;
      for (const t of ts) tasks.set(t.id, t);
      onChange(store);
    },
    removeTask: id => {
      tasks.delete(id);
      for (const [sid, s] of sessions) if (s.taskId === id) sessions.delete(sid);
      const taskCards = cardsByTask.get(id);
      if (taskCards) {
        for (const cid of taskCards) cards.delete(cid);
        cardsByTask.delete(id);
      }
      onChange(store);
    },
    removeProject: id => {
      const gone = new Set<string>();
      for (const [tid, t] of tasks) if (t.projectId === id) { gone.add(tid); tasks.delete(tid); }
      for (const [sid, s] of sessions) if (gone.has(s.taskId)) sessions.delete(sid);
      for (const tid of gone) {
        const taskCards = cardsByTask.get(tid);
        if (taskCards) {
          for (const cid of taskCards) cards.delete(cid);
          cardsByTask.delete(tid);
        }
      }
      for (const [rid, r] of rooms) if (r.projectId === id) rooms.delete(rid);
      projects.delete(id);
      onChange(store);
    },
    upsertRole: r => { roles.set(r.id, r); onChange(store); },
    setRoles: rs => {
      roles.clear();
      for (const r of rs) roles.set(r.id, r);
      onChange(store);
    },
    removeRole: id => { roles.delete(id); onChange(store); },
    addRoom: r => { rooms.set(r.id, r); onChange(store); },
    updateRoom: r => { rooms.set(r.id, r); onChange(store); },
    removeRoom: id => { rooms.delete(id); onChange(store); },
    saveSession: s => { sessions.set(s.id, { ...s }); onChange(store); },
    saveSessions: ss => {
      if (!ss.length) return;
      for (const s of ss) sessions.set(s.id, { ...s });
      onChange(store);
    },
    removeSession: id => { if (sessions.delete(id)) onChange(store); },
    addCard: c => {
      const existed = cards.has(c.id);
      cards.set(c.id, c);
      let list = cardsByTask.get(c.taskId);
      if (!list) {
        list = [c.id];
        cardsByTask.set(c.taskId, list);
      } else {
        if (existed) {
          const idx = list.indexOf(c.id);
          if (idx >= 0) list.splice(idx, 1);
        }
        list.push(c.id);
      }
      if (list.length > CARDS_PER_TASK) {
        const dropCount = list.length - CARDS_PER_TASK;
        for (const oldId of list.splice(0, dropCount)) cards.delete(oldId);
      }
      onChange(store);
    },
  };
  return store;
}

export function createMemoryStore(): Store {
  return createStore(() => {});
}

// File-backed store: loads `file` once, rewrites it atomically (tmp + rename) after mutations.
// When `debounceMs > 0` (used by the live server), burst mutations coalesce into a single serialized async atomic write
// so multi-MB state files never block the Node.js event loop; call `flushSync()` on shutdown to persist immediately.
export function createFileStore(file: string, opts?: { debounceMs?: number }): Store {
  const debounceMs = Math.max(0, opts?.debounceMs ?? 0);
  let init: StateFile | undefined;
  let raw: string | undefined;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[store] 无法读取 ${file}：`, (e as Error).message);
  }
  if (raw !== undefined) {
    try {
      const v = JSON.parse(raw);
      if (!v || typeof v !== 'object' || Array.isArray(v) || v.version !== 1
        || !Array.isArray(v.projects) || !Array.isArray(v.tasks) || !Array.isArray(v.sessions)) throw new Error('unexpected format');
      init = v as StateFile;
    } catch (e) {
      const keep = `${file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(file, keep);
        console.warn(`[store] ${file} 已损坏（${(e as Error).message}），已保留为 ${keep}，从空状态启动`);
      } catch (e2) {
        console.error(`[store] ${file} 已损坏且无法改名保留：`, (e2 as Error).message);
      }
    }
  }
  let migrated = false;
  const oldTitles = new Map<Task, string>(); // titles rewritten by cleanTitle
  if (init) {
    for (const t of init.tasks) {
      if (t.phase !== 'active' && t.phase !== 'review' && t.phase !== 'approved' && t.phase !== 'archived') { t.phase = 'active'; t.phaseSince = t.createdAt; migrated = true; }
      if (typeof t.titleAuto !== 'boolean') { t.titleAuto = false; migrated = true; }
      const i = typeof t.color === 'string' ? (LEGACY_TASK_COLORS as readonly string[]).indexOf(t.color.toLowerCase()) : -1;
      if (i >= 0) { t.color = TASK_COLORS[i]; migrated = true; }
      const title = typeof t.title === 'string' ? cleanTitle(t.title) : t.title;
      if (title !== t.title) { oldTitles.set(t, t.title); t.title = title; }
    }
    // Titles are user data: rewrite them only once the file as it was is kept aside.
    if (oldTitles.size) {
      const keep = `${file}.before-title-cleanup`;
      try {
        if (!fs.existsSync(keep)) fs.copyFileSync(file, keep);
        migrated = true;
      } catch (e) {
        console.error(`[store] 无法备份 ${file}，跳过标题清理：`, (e as Error).message);
        for (const [t, title] of oldTitles) t.title = title;
      }
    }
    // Their processes died with the previous server; mark ones that were still live as interrupted so the UI can offer one-click resume.
    let markedInterrupted = false;
    init.sessions = init.sessions.map(({ queued: _q, hasTerminalDraft: _d, terminalDraftSeq: _ds, ...s }) => {
      if (s.status === 'exited') return s;
      markedInterrupted = true;
      return { ...s, status: 'exited', exitCode: null, statusSince: Date.now(), interrupted: true }; // queues do not survive a restart
    });
    if (markedInterrupted) migrated = true;
  }
  const serialize = (s: Store): string => {
    const sessions = s.sessions().map(({ queued: _q, hasTerminalDraft: _d, terminalDraftSeq: _ds, ...rest }) => rest);
    const rooms = s.rooms().map(({ writeLock: _wl, externalWriteWarning: _ew, ...r }) => r);
    const data: StateFile = {
      version: 1,
      projects: s.projects(),
      tasks: s.tasks(),
      sessions,
      cards: s.cards(),
      roles: s.roles(),
      rooms,
      settings: s.settings(),
    };
    return JSON.stringify(data);
  };

  let dirty = false;
  let flushTimer: NodeJS.Timeout | null = null;
  let writing = false;
  let writeSeq = 0;
  let syncGen = 0;
  let asyncFailures = 0;

  const scheduleNextAsync = (s: Store, delayMs: number) => {
    if (flushTimer || writing || !dirty) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      pumpAsync(s);
    }, delayMs);
    flushTimer.unref?.();
  };

  const flushSyncNow = (s: Store) => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    syncGen++;
    dirty = false;
    asyncFailures = 0;
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, serialize(s));
      fs.renameSync(tmp, file);
    } catch (e) {
      dirty = true;
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      console.error(`[store] 写入 ${file} 失败：`, (e as Error).message);
    }
  };

  const pumpAsync = (s: Store) => {
    if (writing || !dirty) return;
    writing = true;
    dirty = false;
    const gen = syncGen;
    const tmp = `${file}.tmp.${++writeSeq}`;
    const payload = serialize(s);
    void (async () => {
      let failed = false;
      try {
        await fsp.writeFile(tmp, payload);
        if (gen !== syncGen) {
          await fsp.rm(tmp, { force: true }).catch(() => {});
          return;
        }
        // Check generation and commit rename synchronously in one turn so a concurrent flushSync() cannot interleave.
        fs.renameSync(tmp, file);
        asyncFailures = 0;
      } catch (e) {
        failed = true;
        if (gen === syncGen) {
          dirty = true;
          asyncFailures++;
        }
        console.error(`[store] 异步写入 ${file} 失败：`, (e as Error).message);
        await fsp.rm(tmp, { force: true }).catch(() => {});
      } finally {
        writing = false;
        if (dirty && !flushTimer) {
          const delay = failed
            ? Math.min(30_000, Math.max(debounceMs, 500) * 2 ** Math.min(asyncFailures - 1, 6))
            : debounceMs;
          scheduleNextAsync(s, delay);
        }
      }
    })();
  };

  const scheduleFlush = (s: Store) => {
    if (debounceMs <= 0) {
      flushSyncNow(s);
      return;
    }
    dirty = true;
    scheduleNextAsync(s, debounceMs);
  };

  const store = createStore(scheduleFlush, init);
  store.flushSync = () => {
    if (dirty || flushTimer || writing) flushSyncNow(store);
  };
  if (migrated) flushSyncNow(store);
  return store;
}

// Least-used color among current tasks; ties go to the earliest entry.
export function pickColor(tasks: Pick<Task, 'color'>[]): string {
  const counts = new Map<string, number>(TASK_COLORS.map(c => [c, 0]));
  for (const t of tasks) if (counts.has(t.color)) counts.set(t.color, counts.get(t.color)! + 1);
  let best: string = TASK_COLORS[0];
  for (const c of TASK_COLORS) if (counts.get(c)! < counts.get(best)!) best = c;
  return best;
}
