import type {
  SessionStreamState,
  StreamBgTask,
  StreamBlock,
  StreamSubagent,
  StreamTodoItem,
  StreamToolEntry,
} from '../../../shared/protocol.ts';

function sameStringArray(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameToolEntry(a: StreamToolEntry, b: StreamToolEntry): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.summary === b.summary &&
    a.detail === b.detail &&
    a.status === b.status &&
    a.subagentId === b.subagentId &&
    a.bgTaskId === b.bgTaskId &&
    sameStringArray(a.files, b.files)
  );
}

function sameBlock(a: StreamBlock, b: StreamBlock): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.kind !== b.kind) return false;
  if (a.kind === 'user' && b.kind === 'user') {
    return (
      a.text === b.text &&
      a.at === b.at &&
      a.pending === b.pending &&
      a.pendingId === b.pendingId &&
      a.pendingReason === b.pendingReason
    );
  }
  if (a.kind === 'assistant' && b.kind === 'assistant') {
    return a.text === b.text && a.model === b.model && a.at === b.at;
  }
  if (a.kind === 'card' && b.kind === 'card') {
    return (
      a.card.id === b.card.id &&
      a.card.kind === b.card.kind &&
      a.card.body === b.card.body &&
      a.card.createdAt === b.card.createdAt
    );
  }
  if (a.kind === 'error' && b.kind === 'error') {
    return (
      a.severity === b.severity &&
      a.summary === b.summary &&
      a.detail === b.detail &&
      a.attempts === b.attempts &&
      a.recovered === b.recovered &&
      a.at === b.at
    );
  }
  if (a.kind === 'compact' && b.kind === 'compact') {
    return a.summary === b.summary && a.at === b.at;
  }
  if (a.kind === 'step' && b.kind === 'step') {
    if (
      a.thinking !== b.thinking ||
      a.thinkingSec !== b.thinkingSec ||
      a.model !== b.model ||
      a.at !== b.at ||
      a.active !== b.active ||
      a.tools.length !== b.tools.length
    ) {
      return false;
    }
    for (let i = 0; i < a.tools.length; i++) {
      if (!sameToolEntry(a.tools[i], b.tools[i])) return false;
    }
    return true;
  }
  return false;
}

function sameTodo(a: StreamTodoItem, b: StreamTodoItem): boolean {
  return a.title === b.title && a.status === b.status;
}

function sameSubagent(a: StreamSubagent, b: StreamSubagent): boolean {
  if (
    a.id !== b.id ||
    a.kind !== b.kind ||
    a.name !== b.name ||
    a.role !== b.role ||
    a.model !== b.model ||
    a.status !== b.status ||
    a.startedAt !== b.startedAt ||
    a.updatedAt !== b.updatedAt ||
    a.summary !== b.summary ||
    a.stepCount !== b.stepCount ||
    !sameStringArray(a.files, b.files)
  ) {
    return false;
  }
  const as = a.recentSteps;
  const bs = b.recentSteps;
  if (as === bs) return true;
  if (!as || !bs || as.length !== bs.length) return false;
  for (let i = 0; i < as.length; i++) {
    if (
      as[i].summary !== bs[i].summary ||
      as[i].status !== bs[i].status ||
      as[i].detail !== bs[i].detail ||
      !sameStringArray(as[i].files, bs[i].files)
    ) {
      return false;
    }
  }
  return true;
}

function sameBgTask(a: StreamBgTask, b: StreamBgTask): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.name === b.name &&
    a.command === b.command &&
    a.status === b.status &&
    a.recovered === b.recovered &&
    a.startedAt === b.startedAt &&
    a.updatedAt === b.updatedAt &&
    a.exitCode === b.exitCode &&
    a.summary === b.summary &&
    a.outputTail === b.outputTail &&
    a.outputFile === b.outputFile &&
    a.outputBytes === b.outputBytes
  );
}

/**
 * Structurally shares unchanged `blocks`, `todos`, and `subagents` across incoming WebSocket `stream` frames.
 * Without this, every 120ms JSON-parsed snapshot creates fresh object identities for all historical blocks,
 * defeating `React.memo` on `UserBubble`, `AssistantMessage`, `StepBlockView`, `StepGroup`, and `CardBlock`.
 */
export function reconcileStreamState(
  prev: SessionStreamState | undefined,
  next: SessionStreamState,
): SessionStreamState {
  if (!prev || prev.sessionId !== next.sessionId) return next;

  const prevById = new Map<string, StreamBlock>();
  for (const b of prev.blocks) prevById.set(b.id, b);

  let blocksAllSame = prev.blocks.length === next.blocks.length;
  const blocks = next.blocks.map((b, idx) => {
    const old = prevById.get(b.id);
    if (old && sameBlock(old, b)) {
      if (blocksAllSame && prev.blocks[idx] !== old) blocksAllSame = false;
      return old;
    }
    blocksAllSame = false;
    return b;
  });

  let todos = next.todos;
  if (
    prev.todos &&
    next.todos &&
    prev.todos.length === next.todos.length &&
    prev.todos.every((t, i) => sameTodo(t, next.todos![i]))
  ) {
    todos = prev.todos;
  }

  let subagents = next.subagents;
  if (
    prev.subagents &&
    next.subagents &&
    prev.subagents.length === next.subagents.length &&
    prev.subagents.every((s, i) => sameSubagent(s, next.subagents![i]))
  ) {
    subagents = prev.subagents;
  }

  let bgTasks = next.bgTasks;
  if (
    prev.bgTasks &&
    next.bgTasks &&
    prev.bgTasks.length === next.bgTasks.length &&
    prev.bgTasks.every((t, i) => sameBgTask(t, next.bgTasks![i]))
  ) {
    bgTasks = prev.bgTasks;
  }

  return {
    ...next,
    blocks: blocksAllSame ? prev.blocks : blocks,
    ...(todos !== undefined ? { todos } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
    ...(bgTasks !== undefined ? { bgTasks } : {}),
  };
}
