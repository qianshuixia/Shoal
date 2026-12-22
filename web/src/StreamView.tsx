import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ClipboardEvent, DragEvent } from 'react';
import { createPortal } from 'react-dom';
import type { FsDeleteResult, FsRenameResult, InteractiveKey, OpenMode, Project, SessionActivity, SessionContext, SessionInfo, SessionStreamState, SlashCommandItem, SlashCommandsResult, StreamBlock, Task } from '../../shared/protocol.ts';
import { agentLabel, MAX_INTERACTIVE_TEXT } from '../../shared/protocol.ts';
import {
  composeLiveTail, extractPtyBgTasks, extractPtyInteractivePrompt, extractPtyLiveFromLines, extractPtyPromptState,
  type PtyBgTasksState, type PtyInteractivePrompt, type PtyLiveExtract, type PtyPromptState,
} from '../../shared/ptyLive.ts';
import {
  ContextMenu, NamePromptDialog, copyText, isMacClient, joinProjectPath,
  type ContextMenuEntry, type ContextMenuState, type FsClipboardItem, type FsMutationEvent, type NamePromptConfig,
} from './ContextMenu.tsx';
import type { DelegateView } from './DelegationHud.tsx';
import { matchProjectFileLink } from './linkParse.ts';
import {
  clearStreamDraft, clearStreamSendId, getStreamDraft, MAX_STREAM_ATTACHMENTS, mergeStreamAttachments,
  resolveStreamSendId, setStreamDraft, subscribeStreamDrafts,
  type StreamAttachment,
} from './streamDrafts.ts';
import { useAutoResizeTextarea } from './autoResizeTextarea.ts';
import { readTermLiveSnapshot, subscribeTermOutput } from './terms.ts';
import { send } from './ws.ts';
import { AssistantMessage } from './stream/AssistantMessage.tsx';
import { CardBlock } from './stream/CardBlock.tsx';
import { CompactDivider } from './stream/CompactDivider.tsx';
import { DockTray } from './stream/DockTray.tsx';
import { ErrorBlock } from './stream/ErrorBlock.tsx';
import { LiveTail } from './stream/LiveTail.tsx';
import { createPtyLiveHoldBuffer, samePtyLiveExtract } from './stream/ptyHold.ts';
import { PromptBanner } from './stream/PromptBanner.tsx';
import { QuestionCard } from './stream/QuestionCard.tsx';
import { SlashCommandMenu } from './stream/SlashCommandMenu.tsx';
import {
  extractSlashQuery,
  filterSlashCommands,
  formatCommandToken,
  matchesSlashTab,
  readRecentSkills,
  recordRecentSkill,
  resolveSlashExecution,
  shouldAutoFillArgsOnEnter,
  SLASH_MENU_TABS,
  type SlashMenuTab,
} from './stream/slashCommands.ts';
import { StepBlockView, StepGroup, type StepBgBadgeState } from './stream/StepGroup.tsx';
import { StreamComposer } from './stream/StreamComposer.tsx';
import {
  createSceneSignalTracker,
  reduceSceneSignals,
  type ComposerSceneActivity,
  type ComposerSceneState,
} from './composerScene.ts';
import { TermDraftBar, type TermGuard } from './stream/TermDraftBar.tsx';
import { UserBubble, type UserBlock } from './stream/UserBubble.tsx';
import { fileBase, redactLocalPaths } from './stream/format.ts';
import {
  classifyLocalMedia,
  copyImageBitmapToClipboard,
  localMediaUrl,
  normalizeMediaPathKey,
  resolvePathAtBlock,
  resolveStreamFilePath,
  type FileContextMenuRequest,
  type PathMutationEvent,
} from './stream/media.ts';
import { clearTerminalInputAndVerify, sendTerminalDraft } from './stream/draftGuard.ts';
import {
  clearPendingInteractiveRequest, clearQuestionError, clearQuestionWriteInDraft,
  clearSessionInteractiveCache, describeInteractiveRejection, getQuestionError,
  getQuestionWriteInDraft, registerPendingInteractiveRequest, setQuestionError,
  setQuestionWriteInDraft, subscribeInteractiveInputResult, waitInteractiveInputResult,
  type InteractiveActionWait,
} from './stream/interactiveActions.ts';
import { FOOTER_CLEAR_GRACE_MS, mergeBgTasks } from './stream/bgTasks.ts';
import { createLiveStitcher } from './stream/liveText.ts';
import { mergeSubagents } from './stream/subagents.ts';
import { buildFlow, WINDOW_SIZE, windowFlow } from './stream/steps.ts';
import { parseUserMessage } from './stream/attachments.ts';
import type { StreamSendOpts } from './stream/types.ts';
import { useAttachmentThumbs } from './stream/useAttachmentThumbs.ts';
import { useFreshBlocks } from './stream/useFreshBlocks.ts';
import { useStickyScroll } from './stream/useStickyScroll.ts';

export type { StreamSendOpts } from './stream/types.ts';

export interface StreamViewProps {
  task?: Task;
  project?: Project;
  projects?: Project[];
  session?: SessionInfo;
  streamState: SessionStreamState | null;
  activity?: SessionActivity | null;
  context?: SessionContext | null;
  delegates?: DelegateView[];
  onOpenDelegate?(sessionId: string): void;
  /** @deprecated Ignored: timers live in the leaf components that need them (useTick). Kept so old callers compile. */
  now?: number;
  privacy: boolean;
  onSwitchToTerminal(): void;
  onInterrupt?(): void;
  onInspectFile?(filePath: string): void;
  onNotice?(msg: string): void;
  onFsMutation?(ev: Omit<FsMutationEvent, 'seq'>): void;
  onSetFsClipboard?(item: FsClipboardItem | null): void;
  onCheckDirtyGuard?(projectId: string, pathPrefix: string): boolean;
  onSendMessage(text: string, attachments?: string[], opts?: StreamSendOpts): Promise<void>;
  onAnswerPrompt(fingerprint: string, waitSeq: number, data: string): Promise<void>;
}

const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_FILE_UPLOAD_BYTES = 100 * 1024 * 1024;
const EMPTY_DELEGATES: DelegateView[] = [];
const TERM_GUARD_MSG = '先发送或清空终端里的内容';
const EMPTY_CONFIRM_STABLE_MS = 350;

function newClientMsgId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

// Identifies the visible question state excluding cursor index (`selectedIndex`) and in-place Write-in echo
// (`writeInText`), so neither intermediate arrow-key redraws nor pasted Write-in echoes look "settled" before
// the terminal genuinely leaves the current prompt (next question, checkbox toggle, mode change, or card closed).
function questionSettleKey(q: PtyInteractivePrompt | null): string {
  if (!q) return 'none';
  return JSON.stringify([
    q.mode,
    q.progress?.current ?? 0,
    q.progress?.total ?? 0,
    q.title,
    q.subtitle ?? '',
    q.options.map((o) => [o.number ?? '', o.label, o.checked ?? null, o.answered ?? null]),
    q.rawHint,
  ]);
}

// Identifies the logical question across mode switches / transient PermissionRequest unmounts.
function questionIdentityKey(q: PtyInteractivePrompt | null): string {
  if (!q) return '';
  return JSON.stringify([q.progress?.current ?? 0, q.progress?.total ?? 0, q.title]);
}

function StreamViewImpl({
  task,
  project,
  projects,
  session,
  streamState,
  activity,
  context,
  delegates = EMPTY_DELEGATES,
  onOpenDelegate,
  privacy,
  onSwitchToTerminal,
  onInterrupt,
  onInspectFile,
  onNotice,
  onFsMutation,
  onSetFsClipboard,
  onCheckDirtyGuard,
  onSendMessage,
  onAnswerPrompt,
}: StreamViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const flowRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  const mountedRef = useRef(true);
  const [visibleLimit, setVisibleLimit] = useState(WINDOW_SIZE);
  const expandAnchorRef = useRef<{ height: number; top: number } | null>(null);

  const sessionId = session?.id ?? null;
  const [initialDraft] = useState(() => getStreamDraft(sessionId));
  const [input, setInput] = useState(initialDraft.text);
  const [attachments, setAttachments] = useState<StreamAttachment[]>(initialDraft.attachments);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [sending, setSending] = useState(false);
  const [slashCommands, setSlashCommands] = useState<SlashCommandItem[]>([]);
  const [slashLoading, setSlashLoading] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const [slashTab, setSlashTab] = useState<SlashMenuTab>('all');
  const [recentSkills, setRecentSkills] = useState<string[]>(() => readRecentSkills());
  const [sendErr, setSendErr] = useState('');
  const [sendErrGoto, setSendErrGoto] = useState(false); // offer a 「查看终端」 shortcut next to terminal-related errors
  const [promptBusy, setPromptBusy] = useState(false);
  const [promptNote, setPromptNote] = useState('');
  const [questionBusy, setQuestionBusy] = useState(false);
  const [questionStale, setQuestionStale] = useState(false);
  const [questionErr, setQuestionErr] = useState('');
  const [questionWriteInDraft, setQuestionWriteInDraftState] = useState('');
  const [termBusy, setTermBusy] = useState(false);
  const [termFlash, setTermFlash] = useState(false);
  // Binds 「终端是空的」 dismissal strictly to the exact terminalDraftSeq observed when clicked;
  // any newer terminal keystroke bumps terminalDraftSeq and automatically re-arms the guard.
  const [dismissedDraftSeq, setDismissedDraftSeq] = useState<number | null>(null);
  const [focusSubagentTick, setFocusSubagentTick] = useState(0);
  const [focusBgTaskTick, setFocusBgTaskTick] = useState(0);

  const flashTimerRef = useRef(0);
  const sessionIdRef = useRef(sessionId);
  const questionBusyRef = useRef(false);
  const questionWaitRef = useRef<InteractiveActionWait | null>(null);
  const questionSettleRef = useRef<{
    beforeKey: string;
    beforeIdentityKey: string;
    clearWriteInKey?: string;
    timer: number;
  } | null>(null);
  const inputRef = useRef(input);
  const attachmentsRef = useRef(attachments);
  // Latest-value refs are refreshed after commit (never written during render).
  useLayoutEffect(() => {
    sessionIdRef.current = sessionId;
    inputRef.current = input;
    attachmentsRef.current = attachments;
  }, [sessionId, input, attachments]);
  const thumbs = useAttachmentThumbs(attachments);

  const setError = useCallback((msg: string, offerTerminal = false) => {
    setSendErr(msg);
    setSendErrGoto(offerTerminal && !!msg);
  }, []);

  // Persist per-session Chat composer draft across 终端 <-> 对话 toggles and task switches.
  useEffect(() => {
    setStreamDraft(sessionId, { text: input, attachments });
  }, [sessionId, input, attachments]);

  // Keep mounted composer synchronized if an async upload / pull / failed-send recovery finishes across remounts.
  useEffect(() => {
    if (!sessionId) return;
    return subscribeStreamDrafts(() => {
      if (!mountedRef.current) return;
      const latest = getStreamDraft(sessionId);
      if (latest.text !== inputRef.current) setInput(latest.text);
      const curAtts = attachmentsRef.current;
      const sameAtts =
        latest.attachments.length === curAtts.length &&
        latest.attachments.every(
          (a, i) => a.kind === curAtts[i].kind && a.value === curAtts[i].value && a.label === curAtts[i].label,
        );
      if (!sameAtts) setAttachments(latest.attachments);
    });
  }, [sessionId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = 0;
      questionWaitRef.current?.cancel();
      questionWaitRef.current = null;
      if (questionSettleRef.current) {
        window.clearTimeout(questionSettleRef.current.timer);
        questionSettleRef.current = null;
      }
      questionBusyRef.current = false;
    };
  }, []);

  const blocks = streamState?.blocks ?? [];
  const todos = streamState?.todos ?? [];
  const prompt = streamState?.prompt ?? null;
  const working = session?.status === 'working';
  const exited = session?.status === 'exited';
  const agent = session?.agent ?? task?.agent ?? 'fake';

  // Live snapshot observer over the uncorrupted browser xterm.js viewport:
  // - While working: extracts live streaming thinking/answer/subagent bars with 220ms transient-blank hold.
  // - At all times (non-exited): extracts the active CLI terminal input draft and interactive question pickers.
  const [ptyExtract, setPtyExtract] = useState<PtyLiveExtract | null>(null);
  const [ptyPrompt, setPtyPrompt] = useState<PtyPromptState>(() => {
    if (!sessionId) return { found: false, draft: null };
    const snap = readTermLiveSnapshot(sessionId);
    return snap ? extractPtyPromptState(agent, snap.lines, snap.isAlternate) : { found: false, draft: null };
  });
  const [ptyQuestion, setPtyQuestion] = useState<PtyInteractivePrompt | null>(() => {
    if (!sessionId) return null;
    const snap = readTermLiveSnapshot(sessionId);
    return snap ? extractPtyInteractivePrompt(agent, snap.lines, snap.isAlternate) : null;
  });
  const [ptyBg, setPtyBg] = useState<PtyBgTasksState>(() => {
    if (!sessionId) return { count: 0, footerClear: false };
    const snap = readTermLiveSnapshot(sessionId);
    return snap ? extractPtyBgTasks(agent, snap.lines, snap.isAlternate) : { count: 0, footerClear: false };
  });
  const [ptyBgClearConfirmedAt, setPtyBgClearConfirmedAt] = useState<number | null>(null);
  const [bgGraceAt, setBgGraceAt] = useState<number | null>(null);
  const lastLiveAnswerLenRef = useRef(0);
  const liveExtRef = useRef<PtyLiveExtract | null>(null); // newest raw sample, read by the 220ms hold timer
  const lastUserPrompt = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.kind === 'user' && !b.pending) return b.text;
    }
    return undefined;
  }, [blocks]);
  const lastUserRef = useRef(lastUserPrompt);
  useLayoutEffect(() => {
    lastUserRef.current = lastUserPrompt;
  }, [lastUserPrompt]);

  const toolRunning = activity?.phase === 'tool' || activity?.phase === 'subagent' ||
    blocks.some((b) => b.kind === 'step' && b.active === true && b.tools.some((t) => t.status === 'running'));
  const runningTool = toolRunning ? `tool-${activity?.stepCount ?? 0}` : null; // a new value for every tool call
  const runningToolRef = useRef(runningTool);
  useLayoutEffect(() => {
    runningToolRef.current = runningTool;
  }, [runningTool]);

  const fresh = useFreshBlocks(sessionId, streamState, blocks, lastLiveAnswerLenRef);

  const fallbackDismissed =
    dismissedDraftSeq !== null &&
    session?.terminalDraftSeq !== undefined &&
    dismissedDraftSeq === session.terminalDraftSeq;

  useEffect(() => {
    if (!sessionId || exited) {
      setPtyExtract(null);
      setPtyPrompt({ found: false, draft: null });
      setPtyQuestion(null);
      setPtyBg({ count: 0, footerClear: false });
      liveExtRef.current = null;
      return;
    }
    if (!working) setPtyExtract(null);
    const HOLD_MS = 260;
    let throttleTimer: number | undefined;
    let bgHoldTimer: number | undefined;
    let heldBg: PtyBgTasksState | null = null;
    let latestRawBg: PtyBgTasksState = { count: 0, footerClear: false };
    const emitBg = (next: PtyBgTasksState) => {
      setPtyBg((prev) =>
        prev.count === next.count && prev.label === next.label && prev.footerClear === next.footerClear ? prev : next,
      );
    };
    const emitMerged = (next: PtyLiveExtract | null) => {
      setPtyExtract((prev) => (samePtyLiveExtract(prev, next) ? prev : next));
    };
    const holdBuffer = createPtyLiveHoldBuffer(HOLD_MS, emitMerged);
    const stitcher = createLiveStitcher();

    const sample = () => {
      throttleTimer = undefined;
      const snap = readTermLiveSnapshot(sessionId);
      if (!snap) return;

      const nextPrompt = extractPtyPromptState(agent, snap.lines, snap.isAlternate);
      setPtyPrompt((prev) =>
        prev.found === nextPrompt.found &&
        prev.draft?.text === nextPrompt.draft?.text &&
        prev.draft?.multiline === nextPrompt.draft?.multiline &&
        prev.draft?.hasOpaqueToken === nextPrompt.draft?.hasOpaqueToken
          ? prev
          : nextPrompt,
      );

      const nextInteractive = extractPtyInteractivePrompt(agent, snap.lines, snap.isAlternate);
      setPtyQuestion((prev) => (prev?.fingerprint === nextInteractive?.fingerprint ? prev : nextInteractive));

      // Extract background shell/task footer indicators in BOTH `working` and idle (`needs_you`/`idle`) states,
      // with 260ms transient-blank hold so ConPTY mid-redraw frames never cause the tray pill to flicker.
      const nextBg = extractPtyBgTasks(agent, snap.lines, snap.isAlternate);
      latestRawBg = nextBg;
      if (nextBg.count > 0) {
        if (bgHoldTimer !== undefined) {
          clearTimeout(bgHoldTimer);
          bgHoldTimer = undefined;
        }
        heldBg = nextBg;
        emitBg(nextBg);
      } else if (heldBg) {
        if (bgHoldTimer === undefined) {
          bgHoldTimer = window.setTimeout(() => {
            bgHoldTimer = undefined;
            heldBg = latestRawBg.count > 0 ? latestRawBg : null;
            emitBg(heldBg ?? latestRawBg);
          }, HOLD_MS);
        }
      } else {
        emitBg(nextBg);
      }

      if (!working) return;
      if (nextInteractive) {
        // Purge any mid-draw question fragment held in `heldAnswer` so it cannot flash when QuestionCard closes.
        holdBuffer.clearAnswer();
        stitcher.reset();
      }
      const ext = stitcher.push(extractPtyLiveFromLines(agent, snap.lines, lastUserRef.current, snap.isAlternate), runningToolRef.current);
      liveExtRef.current = ext;
      if (ext.answerText) lastLiveAnswerLenRef.current = ext.answerText.length;

      // Hold `answerText`, `thinkingText`, and `subagents` independently across transient ConPTY
      // mid-redraw frames so neither LiveTail nor DockTray collapses and re-mounts on blank frames.
      emitMerged(holdBuffer.push(ext));
    };

    const schedule = () => {
      if (throttleTimer !== undefined) return;
      throttleTimer = window.setTimeout(sample, working ? 50 : 80);
    };

    sample();
    const unsub = subscribeTermOutput(sessionId, schedule);
    return () => {
      unsub();
      clearTimeout(throttleTimer);
      clearTimeout(bgHoldTimer);
      holdBuffer.dispose();
    };
  }, [working, exited, sessionId, agent]);

  // Confirm Claude's idle status footer is stably clear of background shells before reconciling stale ghosts.
  useEffect(() => {
    if (agent !== 'claude' || working || exited || !ptyBg.footerClear) {
      setPtyBgClearConfirmedAt(null);
      setBgGraceAt(null);
      return;
    }
    const timer = window.setTimeout(() => setPtyBgClearConfirmedAt(Date.now()), 1500);
    return () => window.clearTimeout(timer);
  }, [agent, working, exited, ptyBg.footerClear]);

  // If Claude's footer cleared while a running task was still inside the 5s launch grace window, schedule a single
  // wakeup when the earliest grace window expires so `mergeBgTasks` can settle it without polling.
  useEffect(() => {
    if (ptyBgClearConfirmedAt === null || !ptyBg.footerClear || exited) {
      setBgGraceAt(null);
      return;
    }
    const nowMs = Date.now();
    let nextWakeAt: number | null = null;
    for (const t of streamState?.bgTasks ?? []) {
      if (t.status !== 'running' || !t.startedAt) continue;
      const expireAt = t.startedAt + FOOTER_CLEAR_GRACE_MS + 50;
      if (expireAt > nowMs && (nextWakeAt === null || expireAt < nextWakeAt)) {
        nextWakeAt = expireAt;
      }
    }
    if (nextWakeAt === null) return;
    const timer = window.setTimeout(() => setBgGraceAt(Date.now()), nextWakeAt - nowMs);
    return () => window.clearTimeout(timer);
  }, [ptyBgClearConfirmedAt, ptyBg.footerClear, exited, streamState?.bgTasks, bgGraceAt]);

  // Re-sample only prompt/question/bg state when blocked or server draft flags flip without resetting live hold timers.
  useEffect(() => {
    if (!sessionId || exited) return;
    const snap = readTermLiveSnapshot(sessionId);
    if (!snap) return;
    const nextPrompt = extractPtyPromptState(agent, snap.lines, snap.isAlternate);
    setPtyPrompt((prev) =>
      prev.found === nextPrompt.found &&
      prev.draft?.text === nextPrompt.draft?.text &&
      prev.draft?.multiline === nextPrompt.draft?.multiline &&
      prev.draft?.hasOpaqueToken === nextPrompt.draft?.hasOpaqueToken
        ? prev
        : nextPrompt,
    );
    const nextInteractive = extractPtyInteractivePrompt(agent, snap.lines, snap.isAlternate);
    setPtyQuestion((prev) => (prev?.fingerprint === nextInteractive?.fingerprint ? prev : nextInteractive));
    const nextBg = extractPtyBgTasks(agent, snap.lines, snap.isAlternate);
    setPtyBg((prev) =>
      prev.count === nextBg.count && prev.label === nextBg.label && prev.footerClear === nextBg.footerClear ? prev : nextBg,
    );
  }, [sessionId, exited, agent, session?.blocked, session?.hasTerminalDraft]);

  const activeQuestion = !exited && !prompt && !session?.blocked ? ptyQuestion : null;
  const hiddenByBlock = (!!prompt || !!session?.blocked) && activeQuestion === null;
  const activeQuestionSettleKey = useMemo(() => questionSettleKey(activeQuestion), [activeQuestion]);
  const activeQuestionIdentityKey = useMemo(() => questionIdentityKey(activeQuestion), [activeQuestion]);
  const activeQuestionSettleKeyRef = useRef(activeQuestionSettleKey);
  const activeQuestionIdentityKeyRef = useRef(activeQuestionIdentityKey);
  const activeQuestionModeRef = useRef<PtyInteractivePrompt['mode'] | null>(activeQuestion?.mode ?? null);
  const activeQuestionSelectedIndexRef = useRef<number>(activeQuestion?.selectedIndex ?? -1);
  const hiddenByBlockRef = useRef(hiddenByBlock);
  const lastQuestionIdentityRef = useRef('');
  const lastQuestionSettleKeyRef = useRef(activeQuestionSettleKey);
  useLayoutEffect(() => {
    activeQuestionSettleKeyRef.current = activeQuestionSettleKey;
    activeQuestionIdentityKeyRef.current = activeQuestionIdentityKey;
    activeQuestionModeRef.current = activeQuestion?.mode ?? null;
    activeQuestionSelectedIndexRef.current = activeQuestion?.selectedIndex ?? -1;
    hiddenByBlockRef.current = hiddenByBlock;
  }, [activeQuestionSettleKey, activeQuestionIdentityKey, activeQuestion?.mode, activeQuestion?.selectedIndex, hiddenByBlock]);

  const mergedSubagents = useMemo(
    () => mergeSubagents(streamState?.subagents, ptyExtract?.subagents, working),
    [streamState?.subagents, ptyExtract?.subagents, working],
  );
  const runningSubagentIds = useMemo(
    () => new Set(mergedSubagents.filter((s) => s.status === 'running').map((s) => s.id)),
    [mergedSubagents],
  );
  const mergedBgTasks = useMemo(
    () => mergeBgTasks(streamState?.bgTasks, ptyBg, !!exited, {
      clearConfirmedAt: ptyBgClearConfirmedAt,
      now: bgGraceAt !== null ? Math.max(bgGraceAt, Date.now()) : undefined,
    }),
    [streamState?.bgTasks, ptyBg, exited, ptyBgClearConfirmedAt, bgGraceAt],
  );
  const bgTaskStatusKey = useMemo(
    () => mergedBgTasks.map((t) => `${t.id}\x01${t.status === 'error' && t.recovered ? 'recovered' : t.status}`).join('\0'),
    [mergedBgTasks],
  );
  const bgTaskStatuses = useMemo(() => {
    const map = new Map<string, StepBgBadgeState>();
    if (!bgTaskStatusKey) return map;
    for (const pair of bgTaskStatusKey.split('\0')) {
      const sep = pair.lastIndexOf('\x01');
      if (sep > 0) map.set(pair.slice(0, sep), pair.slice(sep + 1) as StepBgBadgeState);
    }
    return map;
  }, [bgTaskStatusKey]);
  const runningSubagentCount = useMemo(() => {
    const internalRunning = mergedSubagents.filter((s) => s.status === 'running').length;
    const delegRunning = delegates.filter((d) => d.state === 'working' || d.state === 'rework').length;
    return internalRunning + delegRunning;
  }, [mergedSubagents, delegates]);

  const live = useMemo(() => {
    if (!session || session.status !== 'working') return null;
    return composeLiveTail({
      session,
      blocks,
      activity: activity ?? null,
      ptyExtract,
      subagents: mergedSubagents,
      now: Date.now(),
    });
  }, [session, blocks, activity, ptyExtract, mergedSubagents]);

  // Unified terminal-draft collision guard:
  // - If xterm sees a non-empty CLI prompt box -> show exact preview & lock send.
  // - If xterm sees a definitely empty prompt box -> no false alarm even if server hasDraft was stale after Backspace.
  // - If xterm prompt box is obscured/unreadable AND server recorded uncommitted typing -> show safe fallback guard.
  const termGuard = useMemo<TermGuard | null>(() => {
    if (exited || session?.blocked || activeQuestion) return null;
    // While working, a visible `> ...` line at the bottom can be the already-submitted prompt unless the server
    // recorded fresh uncommitted terminal typing (`hasTerminalDraft === true`).
    if (working && !session?.hasTerminalDraft) return null;
    if (ptyPrompt.found) {
      return ptyPrompt.draft ? { mode: 'draft', draft: ptyPrompt.draft } : null;
    }
    if (session?.hasTerminalDraft && !fallbackDismissed) {
      return { mode: 'unreadable' };
    }
    return null;
  }, [exited, working, session?.blocked, session?.hasTerminalDraft, ptyPrompt, fallbackDismissed, activeQuestion]);

  useEffect(() => {
    if (!termGuard && sendErr === TERM_GUARD_MSG) setError('');
  }, [termGuard, sendErr, setError]);

  // Desktop xterm shows an EMPTY prompt while the server still holds a stale draft lock (e.g. Backspace emptied it):
  // once that has been stable for a moment, tell the server so mobile / queued sends are released. Bound to the seq.
  const confirmedEmptySeqRef = useRef<number | null>(null);
  const emptyPromptSeen = ptyPrompt.found && !ptyPrompt.draft;
  const serverDraftSeq = session?.terminalDraftSeq;
  const serverHasDraft = !!session?.hasTerminalDraft;
  useEffect(() => {
    if (!sessionId || exited || !emptyPromptSeen || !serverHasDraft || serverDraftSeq === undefined) return;
    if (confirmedEmptySeqRef.current === serverDraftSeq) return;
    const seq = serverDraftSeq;
    const timer = window.setTimeout(() => {
      confirmedEmptySeqRef.current = seq;
      send({ t: 'confirm-empty-draft', id: sessionId, draftSeq: seq });
    }, EMPTY_CONFIRM_STABLE_MS);
    return () => window.clearTimeout(timer);
  }, [sessionId, exited, emptyPromptSeen, serverHasDraft, serverDraftSeq]);

  const flashTermGuard = useCallback(() => {
    window.clearTimeout(flashTimerRef.current);
    setTermFlash(false);
    requestAnimationFrame(() => {
      if (mountedRef.current) setTermFlash(true);
    });
    flashTimerRef.current = window.setTimeout(() => {
      flashTimerRef.current = 0;
      if (mountedRef.current) setTermFlash(false);
    }, 650);
  }, []);

  const lastAssistant = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.kind === 'assistant') return { id: b.id, len: b.text.length };
    }
    return { id: null as string | null, len: 0 };
  }, [blocks]);
  const lastAssistantId = lastAssistant.id;
  const tailBlock = blocks.at(-1);
  const tailContentLen = !tailBlock
    ? 0
    : tailBlock.kind === 'step'
      ? (tailBlock.thinking?.length ?? 0) + tailBlock.tools.length * 32 + (tailBlock.active ? 1 : 0)
      : tailBlock.kind === 'card'
        ? tailBlock.card.body.length
        : tailBlock.kind === 'error'
          ? tailBlock.summary.length + (tailBlock.detail?.length ?? 0) + (tailBlock.attempts ?? 0) + (tailBlock.recovered ? 1 : 0)
          : tailBlock.kind === 'compact'
            ? tailBlock.summary.length
            : tailBlock.text.length;
  const contentKey = `${blocks.length}:${tailBlock?.id ?? ''}:${tailContentLen}:${live?.phase ?? ''}:${live?.answerText?.length ?? 0}:${live?.thinkingText?.length ?? 0}:${prompt?.fingerprint ?? ''}:${activeQuestion?.fingerprint ?? ''}`;
  const replySignal = useMemo(
    () => ({
      blockCount: blocks.length,
      lastAssistantId: lastAssistant.id,
      lastAssistantLen: lastAssistant.len,
      liveAnswerLen: live?.answerText?.length ?? 0,
    }),
    [blocks.length, lastAssistant.id, lastAssistant.len, live?.answerText?.length],
  );

  const scroll = useStickyScroll({
    scrollRef,
    flowRef,
    sessionId,
    hasContent: blocks.length > 0 || !!live,
    contentKey,
    replySignal,
  });

  // Keep the reading position when 「展开更早的记录」 prepends content above the viewport.
  useLayoutEffect(() => {
    const anchor = expandAnchorRef.current;
    const el = scrollRef.current;
    expandAnchorRef.current = null;
    if (!anchor || !el) return;
    scroll.setProgrammaticScrollTop(anchor.top + (el.scrollHeight - anchor.height));
  }, [visibleLimit, scroll.setProgrammaticScrollTop]);

  const expandEarlier = () => {
    const el = scrollRef.current;
    if (el && !scroll.isSticking()) expandAnchorRef.current = { height: el.scrollHeight, top: el.scrollTop };
    setVisibleLimit((n) => n + WINDOW_SIZE);
  };

  // Auto-grow composer height up to ~6 lines via off-screen mirror without collapsing `.sv-dock`,
  // and pin `.sv-scroll` synchronously before paint when wrapping onto a new line so zero jump occurs.
  useAutoResizeTextarea(composerRef, input, {
    fallbackMaxHeightPx: 156,
    mounted: !exited,
    onGrow: () => {
      if (scroll.isSticking()) scroll.stickToBottom(true);
    },
  });

  // Reset transient prompt note when session or prompt changes.
  useEffect(() => {
    setPromptNote('');
    setPromptBusy(false);
  }, [sessionId, prompt?.fingerprint]);

  const releaseQuestionLock = useCallback(() => {
    questionWaitRef.current?.cancel();
    questionWaitRef.current = null;
    if (questionSettleRef.current) {
      window.clearTimeout(questionSettleRef.current.timer);
      questionSettleRef.current = null;
    }
    questionBusyRef.current = false;
    if (mountedRef.current) {
      setQuestionBusy(false);
      setQuestionStale(false);
    }
  }, []);

  // Reset local interactive lock when switching sessions (draft & error caches stay persisted per sessionId).
  useEffect(() => {
    releaseQuestionLock();
    lastQuestionIdentityRef.current = '';
    lastQuestionSettleKeyRef.current = activeQuestionSettleKeyRef.current;
    setQuestionWriteInDraftState(getQuestionWriteInDraft(sessionId, activeQuestionIdentityKeyRef.current));
    setQuestionErr(getQuestionError(sessionId, activeQuestionIdentityKeyRef.current));
  }, [sessionId, releaseQuestionLock]);

  // Clear cached Write-in draft & errors once the session exits.
  useEffect(() => {
    if (!exited) return;
    clearSessionInteractiveCache(sessionId);
    setQuestionWriteInDraftState('');
    setQuestionErr('');
  }, [exited, sessionId]);

  // Hydrate Write-in draft & persisted error when mounting or returning to the same question (including across
  // transient PermissionRequest unmounts or full StreamView Terminal <-> Dialog toggles).
  useEffect(() => {
    if (!activeQuestionIdentityKey) return;
    if (lastQuestionIdentityRef.current && lastQuestionIdentityRef.current !== activeQuestionIdentityKey) {
      clearQuestionError(sessionId, lastQuestionIdentityRef.current);
    }
    lastQuestionIdentityRef.current = activeQuestionIdentityKey;
    setQuestionWriteInDraftState(getQuestionWriteInDraft(sessionId, activeQuestionIdentityKey));
    setQuestionErr(getQuestionError(sessionId, activeQuestionIdentityKey));
  }, [sessionId, activeQuestionIdentityKey]);

  // Surface late server rejections immediately even if the user switched Terminal -> Dialog while a request was in flight.
  useEffect(() => {
    if (!sessionId) return;
    return subscribeInteractiveInputResult((msg) => {
      if (msg.id !== sessionId || msg.ok || !mountedRef.current) return;
      const persisted = getQuestionError(sessionId, activeQuestionIdentityKeyRef.current);
      if (persisted) setQuestionErr(persisted);
    });
  }, [sessionId]);

  // Release the post-ack settle lock ONLY once xterm visibly advances past the previous question/checkbox/write-in
  // state AND is NOT obscured by `prompt` or `session.blocked`. Also clears any late-recovered stale notice once
  // the screen actually moves on.
  useEffect(() => {
    const prevSettleKey = lastQuestionSettleKeyRef.current;
    lastQuestionSettleKeyRef.current = activeQuestionSettleKey;
    const pendingSettle = questionSettleRef.current;
    if (!pendingSettle) {
      if (!hiddenByBlock && prevSettleKey !== 'none' && activeQuestionSettleKey !== prevSettleKey) {
        if (lastQuestionIdentityRef.current) clearQuestionError(sessionId, lastQuestionIdentityRef.current);
        setQuestionErr('');
      }
      return;
    }
    if (hiddenByBlock || activeQuestionSettleKey === pendingSettle.beforeKey) return;
    const leftWriteIn =
      !pendingSettle.clearWriteInKey ||
      activeQuestion?.mode !== 'write-in' ||
      activeQuestionIdentityKey !== pendingSettle.clearWriteInKey;
    if (!leftWriteIn) return;
    window.clearTimeout(pendingSettle.timer);
    questionSettleRef.current = null;
    if (pendingSettle.clearWriteInKey) {
      clearQuestionWriteInDraft(sessionId, pendingSettle.clearWriteInKey);
      if (activeQuestionIdentityKeyRef.current === pendingSettle.clearWriteInKey || !activeQuestionIdentityKeyRef.current) {
        setQuestionWriteInDraftState('');
      }
    }
    clearQuestionError(sessionId, pendingSettle.beforeIdentityKey);
    questionBusyRef.current = false;
    setQuestionBusy(false);
    setQuestionStale(false);
    setQuestionErr('');
  }, [sessionId, hiddenByBlock, activeQuestion?.mode, activeQuestionIdentityKey, activeQuestionSettleKey]);

  const appendAttachments = (targetSid: string | null, incoming: StreamAttachment[]): boolean => {
    if (!incoming.length) return false;
    if (mountedRef.current && targetSid === sessionId) {
      const before = attachmentsRef.current;
      const merged = mergeStreamAttachments(before, incoming);
      const uniqueIncoming = new Set(incoming.map((a) => `${a.kind}:${a.value}`)).size;
      const truncated = before.length + uniqueIncoming > MAX_STREAM_ATTACHMENTS && merged.length >= MAX_STREAM_ATTACHMENTS;
      setAttachments(merged);
      setStreamDraft(targetSid, { text: inputRef.current, attachments: merged });
      return truncated;
    }
    const cur = getStreamDraft(targetSid);
    const merged = mergeStreamAttachments(cur.attachments, incoming);
    setStreamDraft(targetSid, { text: cur.text, attachments: merged });
    return false;
  };

  const uploadFiles = async (files: File[]) => {
    if (!files.length) return;
    const targetSid = sessionId;
    setError('');
    if (mountedRef.current) setUploadingCount((n) => n + files.length);
    const errors: string[] = [];
    for (const f of files) {
      try {
        if (f.size === 0) {
          errors.push(`空文件已跳过：${f.name || '未命名文件'}`);
          continue;
        }
        const isWebImage = /^image\/(png|jpeg|gif|webp)$/.test(f.type);
        if (isWebImage) {
          if (f.size > MAX_IMAGE_UPLOAD_BYTES) {
            errors.push(`图片过大（上限 20 MB）：${f.name}；请改用 Ctrl+C / Ctrl+V 粘贴本地路径`);
            continue;
          }
          const res = await fetch('/api/attachments', { method: 'POST', headers: { 'content-type': f.type }, body: f });
          const json = (await res.json().catch(() => ({}))) as { name?: string; error?: string };
          if (!res.ok || !json.name) throw new Error(json.error ?? `HTTP ${res.status}`);
          if (mountedRef.current && targetSid === sessionId) thumbs.register({ kind: 'uploaded', value: json.name }, f);
          appendAttachments(targetSid, [{ kind: 'uploaded', value: json.name, label: f.name || json.name, size: f.size }]);
        } else {
          if (f.size > MAX_FILE_UPLOAD_BYTES) {
            errors.push(`文件过大（上限 100 MB）：${f.name}；大文件请直接在资源管理器 Ctrl+C 复制后在此 Ctrl+V 粘贴（不限大小）`);
            continue;
          }
          const res = await fetch('/api/attachments/file', {
            method: 'POST',
            headers: {
              'content-type': f.type || 'application/octet-stream',
              'x-file-name': encodeURIComponent(f.name || 'file'),
            },
            body: f,
          });
          const json = (await res.json().catch(() => ({}))) as { name?: string; originalName?: string; size?: number; error?: string };
          if (!res.ok || !json.name) throw new Error(json.error ?? `HTTP ${res.status}`);
          appendAttachments(targetSid, [
            { kind: 'uploaded', value: json.name, label: json.originalName || f.name || json.name, size: json.size ?? f.size },
          ]);
        }
      } catch (e) {
        errors.push(`添加附件失败（${f.name || '文件'}）：${(e as Error).message}`);
      } finally {
        if (mountedRef.current) setUploadingCount((n) => Math.max(0, n - 1));
      }
    }
    if (errors.length && mountedRef.current) {
      setError(errors[0]);
    }
  };

  const pasteNonText = async (clipFiles: File[]) => {
    const targetSid = sessionId;
    setError('');
    if (mountedRef.current) setUploadingCount((n) => n + 1);
    let clipErr = '';
    try {
      // 1. Prefer native OS clipboard file drop list (Explorer/Finder/Inspector Ctrl+C):
      //    works for .md, videos of any size, audio, docs, archives, images, folders with zero upload overhead!
      try {
        const res = await fetch('/api/clipboard/files');
        const json = (await res.json().catch(() => ({}))) as { paths?: string[]; error?: string };
        if (res.ok && Array.isArray(json.paths) && json.paths.length > 0) {
          const items: StreamAttachment[] = json.paths.map((p) => ({
            kind: 'local',
            value: p,
            label: fileBase(p) || p,
          }));
          const truncated = appendAttachments(targetSid, items);
          if (mountedRef.current && truncated) {
            setError(`最多附带 ${MAX_STREAM_ATTACHMENTS} 个附件`);
          }
          return;
        }
        if (!res.ok && json.error) clipErr = json.error;
      } catch (e) {
        clipErr = (e as Error).message;
      }

      // 2. Fallback to browser clipboardData.files (screenshots from Win+Shift+S / QQ / browser "Copy Image", or sandboxed files).
      if (clipFiles.length > 0) {
        await uploadFiles(clipFiles);
        return;
      }

      // 3. Final desktop fallback: read raw bitmap image directly from OS clipboard when Chrome omits image bytes.
      try {
        const res = await fetch('/api/clipboard/image', { method: 'POST' });
        const json = (await res.json().catch(() => ({}))) as { name?: string | null; error?: string };
        if (res.ok && json.name) {
          appendAttachments(targetSid, [{ kind: 'uploaded', value: json.name, label: json.name }]);
          return;
        }
        if (!res.ok && json.error && !clipErr) clipErr = json.error;
      } catch (e) {
        if (!clipErr) clipErr = (e as Error).message;
      }

      if (clipErr && mountedRef.current) {
        setError(`读取剪贴板失败：${clipErr}`);
      }
    } finally {
      if (mountedRef.current) setUploadingCount((n) => Math.max(0, n - 1));
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    // Plain text (including spreadsheet cells carrying both text + image) always pastes natively as text.
    if (e.clipboardData?.getData('text/plain')) return;
    // Snapshot clipboardData.files synchronously before awaiting; Chromium clears DataTransfer after the event returns.
    const clipFiles = [...(e.clipboardData?.files ?? [])];
    e.preventDefault();
    void pasteNonText(clipFiles);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    setDragOver(false);
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      void uploadFiles(files);
    }
  };

  // 发送终端草稿: an atomic server action bound to the observed draftSeq. Never a blind Enter into the PTY.
  const handleTermSend = async () => {
    if (!sessionId || termBusy || working || session?.blocked) return;
    setTermBusy(true);
    setError('');
    scroll.stickToBottom(true);
    try {
      const out = await sendTerminalDraft(sessionId, session?.terminalDraftSeq);
      if (!mountedRef.current) return;
      if (!out.ok) {
        setError(out.message, true);
        return;
      }
      scroll.stickToBottom(true);
    } finally {
      if (mountedRef.current) setTermBusy(false);
    }
  };

  const handleTermClear = async () => {
    if (!sessionId || termBusy) return;
    setTermBusy(true);
    setError('');
    try {
      const out = await clearTerminalInputAndVerify(
        sessionId,
        agent,
        termGuard?.mode === 'draft' ? termGuard.draft : null,
        session?.terminalDraftSeq,
        !!session?.hasTerminalDraft,
      );
      if (!mountedRef.current) return;
      if (out.ok) {
        setPtyPrompt({ found: true, draft: null });
        composerRef.current?.focus();
      } else {
        setError(out.message, true);
      }
    } finally {
      if (mountedRef.current) setTermBusy(false);
    }
  };

  const handleTermPull = async () => {
    if (!sessionId || termBusy || termGuard?.mode !== 'draft') return;
    if (termGuard.draft.hasOpaqueToken || input.trim()) return;
    const pulled = termGuard.draft.text;
    const targetSid = sessionId;
    setTermBusy(true);
    setError('');
    try {
      const out = await clearTerminalInputAndVerify(targetSid, agent, termGuard.draft, session?.terminalDraftSeq, !!session?.hasTerminalDraft);
      // Merge & persist unconditionally before checking mountedRef so toggling Alt+M or typing across remounts
      // never drops either the pulled terminal text or newer Chat edits!
      if (out.ok) {
        const cur = getStreamDraft(targetSid);
        const nextText = cur.text.trim() ? `${pulled}\n${cur.text}` : pulled;
        setStreamDraft(targetSid, { text: nextText, attachments: cur.attachments });
        if (mountedRef.current) {
          setPtyPrompt({ found: true, draft: null });
          setInput(nextText);
          requestAnimationFrame(() => composerRef.current?.focus());
        }
      } else if (mountedRef.current) {
        setError(out.message, true);
      }
    } finally {
      if (mountedRef.current) setTermBusy(false);
    }
  };

  const submit = async (overrideText?: string) => {
    // Re-sample the live xterm buffer synchronously right before sending so stale cached state can never slip past.
    let livePrompt = ptyPrompt;
    if (sessionId && !exited && !session?.blocked) {
      const snap = readTermLiveSnapshot(sessionId);
      if (snap) {
        livePrompt = extractPtyPromptState(agent, snap.lines, snap.isAlternate);
        if (
          livePrompt.found !== ptyPrompt.found ||
          livePrompt.draft?.text !== ptyPrompt.draft?.text ||
          livePrompt.draft?.multiline !== ptyPrompt.draft?.multiline ||
          livePrompt.draft?.hasOpaqueToken !== ptyPrompt.draft?.hasOpaqueToken
        ) {
          setPtyPrompt(livePrompt);
        }
      }
    }
    const blockedByLiveDraft = !exited && !session?.blocked && !(working && !session?.hasTerminalDraft) && (
      (livePrompt.found && !!livePrompt.draft) ||
      (!livePrompt.found && !!session?.hasTerminalDraft && !fallbackDismissed)
    );
    if (blockedByLiveDraft) {
      setError(TERM_GUARD_MSG, true);
      flashTermGuard();
      return;
    }
    const rawInput = overrideText !== undefined ? overrideText : input;
    const text = rawInput.trim();
    const curAttachments = overrideText !== undefined ? [] : attachments;
    if ((!text && curAttachments.length === 0) || sending || uploadingCount > 0) return;
    const sentText = rawInput;
    const sentFiles = curAttachments;
    const targetSid = sessionId;
    const uploadedNames = sentFiles.filter((a) => a.kind === 'uploaded').map((a) => a.value);
    const localPaths = sentFiles.filter((a) => a.kind === 'local').map((a) => a.value);
    // Default to server-side `'guard'`. Pass `'ignore'` + exact `draftSeq` ONLY when server flagged a draft AND
    // either live xterm proved empty (e.g. Backspace) or user explicitly dismissed this exact `terminalDraftSeq`.
    const observedDraftSeq = session?.terminalDraftSeq;
    const shouldIgnoreStaleServerDraft = Boolean(
      session?.hasTerminalDraft &&
        observedDraftSeq !== undefined &&
        ((livePrompt.found && !livePrompt.draft) || dismissedDraftSeq === observedDraftSeq),
    );

    const slashExec = sentFiles.length === 0 ? resolveSlashExecution(text, slashCommands) : null;
    if (slashExec && (slashExec.mode === 'control' || slashExec.mode === 'terminal')) {
      if (!task?.id) {
        setError('任务不存在或已移除');
        return;
      }
      clearStreamDraft(targetSid);
      setSending(true);
      setError('');
      setInput('');
      setSlashDismissed(false);
      try {
        const res = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/slash`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            command: slashExec.command,
            draftAction: shouldIgnoreStaleServerDraft ? 'ignore' : 'guard',
            ...(shouldIgnoreStaleServerDraft ? { draftSeq: observedDraftSeq } : {}),
            ...(targetSid ? { expectedSessionId: targetSid } : {}),
          }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({})) as { error?: string };
          throw new Error(data.error || `斜杠命令执行失败 (${res.status})`);
        }
        if (slashExec.mode === 'terminal') {
          onNotice?.(`已发送 ${slashExec.command}，已切到终端操作`);
          onSwitchToTerminal();
        } else {
          onNotice?.(`已向终端发送 ${slashExec.command}`);
        }
      } catch (e) {
        const cur = getStreamDraft(targetSid);
        const nextText = cur.text ? `${sentText}\n${cur.text}` : sentText;
        setStreamDraft(targetSid, { text: nextText, attachments: cur.attachments });
        if (mountedRef.current) {
          setInput(nextText);
          setError((e as Error).message);
        }
      } finally {
        if (mountedRef.current) {
          setSending(false);
          if (slashExec.mode !== 'terminal') composerRef.current?.focus();
        }
      }
      return;
    }

    // Clear persistent draft BEFORE awaiting so remounting mid-request never resurrects already-submitted text
    // for double-send, and a slow success never wipes a newer draft typed after remount!
    clearStreamDraft(targetSid);
    setSending(true);
    setError('');
    setInput('');
    setAttachments([]);
    setSlashDismissed(false);
    scroll.stickToBottom(true);
    const sendKey = JSON.stringify([targetSid, text, uploadedNames, localPaths]);
    const clientMsgId = resolveStreamSendId(targetSid, sendKey, newClientMsgId);
    try {
      await onSendMessage(text, uploadedNames.length ? uploadedNames : undefined, {
        draftAction: shouldIgnoreStaleServerDraft ? 'ignore' : 'guard',
        ...(shouldIgnoreStaleServerDraft ? { draftSeq: observedDraftSeq } : {}),
        ...(localPaths.length ? { filePaths: localPaths } : {}),
        ...(targetSid ? { expectedSessionId: targetSid } : {}),
        clientMsgId,
      });
      clearStreamSendId(targetSid, clientMsgId);
      if (mountedRef.current) scroll.stickToBottom(true);
    } catch (e) {
      // Restore/merge failed draft unconditionally even if component unmounted or remounted while in flight.
      const cur = getStreamDraft(targetSid);
      const nextText = cur.text ? `${sentText}\n${cur.text}` : sentText;
      const nextAtts = mergeStreamAttachments(sentFiles, cur.attachments);
      setStreamDraft(targetSid, { text: nextText, attachments: nextAtts });
      if (mountedRef.current) {
        setInput(nextText);
        setAttachments(nextAtts);
        setError((e as Error).message);
      }
    } finally {
      if (mountedRef.current) {
        setSending(false);
        composerRef.current?.focus();
      }
    }
  };

  useEffect(() => {
    const taskId = task?.id;
    if (!taskId) {
      setSlashCommands([]);
      return;
    }
    const ac = new AbortController();
    setSlashLoading(true);
    fetch(`/api/tasks/${encodeURIComponent(taskId)}/slash-commands`, { signal: ac.signal })
      .then((res) => (res.ok ? res.json() as Promise<SlashCommandsResult> : Promise.resolve(null)))
      .then((data) => {
        if (!ac.signal.aborted && data?.commands) setSlashCommands(data.commands);
      })
      .catch(() => { /* ignore abort or transient network errors */ })
      .finally(() => {
        if (!ac.signal.aborted) setSlashLoading(false);
      });
    return () => ac.abort();
  }, [task?.id, agent]);

  const slashQuery = useMemo(() => extractSlashQuery(input), [input]);
  const isDollarQuery = slashQuery !== null && input.startsWith('$');
  const effectiveSlashTab: SlashMenuTab = isDollarQuery && slashTab === 'all' ? 'skills' : slashTab;
  const availableSlashTabs = useMemo(
    () => SLASH_MENU_TABS.map((t) => t.id).filter((id) => id === 'all' || slashCommands.some((c) => matchesSlashTab(c, id))),
    [slashCommands],
  );
  const menuQuery = slashQuery ?? '';
  const filteredSlash = useMemo(
    () =>
      slashQuery === null && !skillPickerOpen
        ? []
        : filterSlashCommands(slashCommands, menuQuery, {
            tab: effectiveSlashTab,
            recent: recentSkills,
            onlyDollarSkills: isDollarQuery,
          }),
    [slashCommands, slashQuery, skillPickerOpen, menuQuery, effectiveSlashTab, recentSkills, isDollarQuery],
  );
  const slashMenuOpen = (slashQuery !== null || skillPickerOpen) && !slashDismissed && !exited && !sending && !termBusy;
  const activeSlashIdx = filteredSlash.length > 0 ? Math.min(slashIndex, filteredSlash.length - 1) : 0;

  useEffect(() => {
    setSlashIndex(0);
  }, [slashQuery, effectiveSlashTab, skillPickerOpen, agent]);

  // A tab only applies while the menu is open; otherwise the next typed "/" would still hide built-in commands.
  useEffect(() => {
    if (!slashMenuOpen) setSlashTab('all');
  }, [slashMenuOpen]);

  const handleInputChange = (val: string) => {
    setInput(val);
    setSlashDismissed(false);
    if (skillPickerOpen && val && !val.startsWith('/') && !val.startsWith('$')) {
      setSkillPickerOpen(false);
    }
  };

  const applySlashCompletion = (item: SlashCommandItem, withTrailingSpace: boolean) => {
    const token = formatCommandToken(item);
    const hasExistingText = skillPickerOpen && slashQuery === null && input.trim().length > 0;
    const next = hasExistingText
      ? `${token} ${input.trimStart()}`
      : `${token}${withTrailingSpace ? ' ' : ''}`;
    if (item.isSkill) {
      setRecentSkills(recordRecentSkill(item.name));
    }
    setInput(next);
    setSkillPickerOpen(false);
    setSlashDismissed(!withTrailingSpace && !hasExistingText);
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.length, next.length);
      }
    });
  };

  const selectSlashItem = (item: SlashCommandItem, trigger: 'click' | 'enter' | 'tab') => {
    if (trigger === 'tab') {
      const needSpace = item.behavior === 'chat' || Boolean(item.argHint) || Boolean(item.isSkill);
      applySlashCompletion(item, needSpace);
      return;
    }
    if (shouldAutoFillArgsOnEnter(item)) {
      applySlashCompletion(item, true);
      return;
    }
    if (item.isSkill) {
      setRecentSkills(recordRecentSkill(item.name));
    }
    setSkillPickerOpen(false);
    void submit(formatCommandToken(item));
  };

  const triggerSlashMenu = () => {
    setSkillPickerOpen(false);
    setSlashTab('all');
    if (slashMenuOpen && input === '/') {
      setInput('');
      setSlashDismissed(false);
      composerRef.current?.focus();
      return;
    }
    setSlashDismissed(false);
    const next = input.startsWith('/') ? input : `/${input.replace(/^\s+/, '')}`;
    setInput(next);
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.length, next.length);
      }
    });
  };

  const triggerSkillsMenu = () => {
    if (skillPickerOpen && slashMenuOpen) {
      setSkillPickerOpen(false);
      composerRef.current?.focus();
      return;
    }
    setSlashDismissed(false);
    setSlashTab('skills');
    setSkillPickerOpen(true);
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  const onComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (slashMenuOpen) {
      if (e.key === 'ArrowDown' && filteredSlash.length > 0) {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % filteredSlash.length);
        return;
      }
      if (e.key === 'ArrowUp' && filteredSlash.length > 0) {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + filteredSlash.length) % filteredSlash.length);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissed(true);
        setSkillPickerOpen(false);
        return;
      }
      if (e.key === 'Tab' && filteredSlash.length > 0) {
        e.preventDefault();
        selectSlashItem(filteredSlash[activeSlashIdx], 'tab');
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && filteredSlash.length > 0) {
        e.preventDefault();
        selectSlashItem(filteredSlash[activeSlashIdx], 'enter');
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  const handlePromptClick = async (data: string) => {
    if (!prompt || promptBusy) return;
    setPromptBusy(true);
    setPromptNote('');
    try {
      await onAnswerPrompt(prompt.fingerprint, prompt.waitSeq, data);
    } catch (e) {
      if (mountedRef.current) setPromptNote((e as Error).message);
    } finally {
      if (mountedRef.current) setPromptBusy(false);
    }
  };

  const handleQuestionWriteInChange = useCallback((text: string) => {
    setQuestionWriteInDraftState(text);
    setQuestionWriteInDraft(sessionId, activeQuestionIdentityKeyRef.current, text);
  }, [sessionId]);

  const handleQuestionUnlock = useCallback(() => {
    if (questionSettleRef.current) {
      window.clearTimeout(questionSettleRef.current.timer);
      questionSettleRef.current = null;
    }
    clearQuestionError(sessionId, activeQuestionIdentityKeyRef.current);
    questionBusyRef.current = false;
    setQuestionBusy(false);
    setQuestionStale(false);
    setQuestionErr('');
  }, [sessionId]);

  const dispatchInteractiveInput = useCallback(async (payload: {
    keys?: InteractiveKey[];
    text?: string;
    submit?: boolean;
  }): Promise<boolean> => {
    if (!sessionId || questionBusyRef.current) return false;
    const beforeKey = activeQuestionSettleKeyRef.current;
    const beforeIdentityKey = activeQuestionIdentityKeyRef.current;
    const beforeSelectedIndex = activeQuestionSelectedIndexRef.current;
    if (payload.text !== undefined && payload.text.length > MAX_INTERACTIVE_TEXT) {
      const msg = describeInteractiveRejection('too-large');
      setQuestionError(sessionId, beforeIdentityKey, msg);
      setQuestionErr(msg);
      return false;
    }
    const reqId = newClientMsgId();
    // Write-in paste waits for server enterReady() (up to 12s cap on large Windows Codex pastes).
    const expectedMs =
      (payload.keys?.length ?? 0) * 70 +
      (payload.text ? 13_000 : 0) +
      (payload.submit ? 100 : 0) +
      3500;
    questionBusyRef.current = true;
    setQuestionBusy(true);
    setQuestionStale(false);
    clearQuestionError(sessionId, beforeIdentityKey);
    setQuestionErr('');

    registerPendingInteractiveRequest(reqId, sessionId, beforeIdentityKey, expectedMs);
    const wait = waitInteractiveInputResult(sessionId, reqId, expectedMs);
    questionWaitRef.current = wait;
    const sent = send({ t: 'interactive-input', id: sessionId, reqId, ...payload });
    if (!sent) {
      clearPendingInteractiveRequest(reqId);
      wait.cancel();
      if (questionWaitRef.current === wait) questionWaitRef.current = null;
      questionBusyRef.current = false;
      if (mountedRef.current) {
        const msg = describeInteractiveRejection('disconnected');
        setQuestionError(sessionId, beforeIdentityKey, msg);
        setQuestionBusy(false);
        setQuestionErr(msg);
      }
      return false;
    }

    const res = await wait.promise;
    if (questionWaitRef.current === wait) questionWaitRef.current = null;
    if (!mountedRef.current || sessionIdRef.current !== sessionId) return false;

    if (!res) {
      clearPendingInteractiveRequest(reqId);
      const msg = describeInteractiveRejection('timeout');
      setQuestionError(sessionId, beforeIdentityKey, msg);
      questionBusyRef.current = false;
      setQuestionBusy(false);
      setQuestionErr(msg);
      return false;
    }
    if (!res.ok) {
      const msg = describeInteractiveRejection(res.reason);
      setQuestionError(sessionId, beforeIdentityKey, msg);
      questionBusyRef.current = false;
      setQuestionBusy(false);
      setQuestionErr(msg);
      return false;
    }

    // Server finished writing every step. Only clear Write-in draft and unlock once xterm visibly leaves
    // `beforeKey` while NOT hidden by `prompt`/`session.blocked` (ignoring in-place Write-in text echo!).
    const clearWriteInKey = payload.text ? beforeIdentityKey : undefined;
    const leftWriteIn =
      !clearWriteInKey ||
      activeQuestionModeRef.current !== 'write-in' ||
      activeQuestionIdentityKeyRef.current !== clearWriteInKey;
    if (!hiddenByBlockRef.current && activeQuestionSettleKeyRef.current !== beforeKey && leftWriteIn) {
      if (clearWriteInKey) {
        clearQuestionWriteInDraft(sessionId, clearWriteInKey);
        setQuestionWriteInDraftState('');
      }
      clearQuestionError(sessionId, beforeIdentityKey);
      questionBusyRef.current = false;
      setQuestionBusy(false);
      setQuestionStale(false);
    } else {
      const timer = window.setTimeout(() => {
        if (!mountedRef.current || questionSettleRef.current?.timer !== timer) return;
        if (payload.text) {
          // Keep Write-in submit locked so a slow paste is never double-submitted; surface pinned unlock action.
          const msg = '已发送提交，但终端界面尚未刷新；原内容已保留，请确认终端状态后再试或切到终端处理';
          setQuestionError(sessionId, beforeIdentityKey, msg);
          setQuestionStale(true);
          setQuestionErr(msg);
          return;
        }
        // Key-only actions (e.g. Claude's scroll/reveal guard swallowing Enter after moving cursor): unlock so
        // the user can click once more immediately instead of hitting silently disabled options.
        questionSettleRef.current = null;
        questionBusyRef.current = false;
        const cursorMoved =
          beforeSelectedIndex >= 0 &&
          activeQuestionSelectedIndexRef.current >= 0 &&
          activeQuestionSelectedIndexRef.current !== beforeSelectedIndex;
        const msg = cursorMoved
          ? '终端光标已定位到目标选项但尚未确认提交，请再点一次确认，或切到终端处理'
          : '已发送操作，但终端界面尚未刷新，请再点一次重试，或切到终端处理';
        setQuestionError(sessionId, beforeIdentityKey, msg);
        setQuestionBusy(false);
        setQuestionStale(false);
        setQuestionErr(msg);
      }, 1500);
      questionSettleRef.current = { beforeKey, beforeIdentityKey, clearWriteInKey, timer };
    }
    return true;
  }, [sessionId]);

  const handleQuestionKeys = useCallback((keys: InteractiveKey[]) => {
    if (!keys.length) return;
    void dispatchInteractiveInput({ keys });
  }, [dispatchInteractiveInput]);

  const handleQuestionText = useCallback((text: string): Promise<boolean> => {
    if (!text.trim()) return Promise.resolve(false);
    return dispatchInteractiveInput({ text, submit: true });
  }, [dispatchInteractiveInput]);

  // Stable per-bubble callbacks (UserBubble is memoized).
  const reuseText = useCallback((text: string) => {
    setInput((cur) => (cur.trim() ? `${cur}\n${text}` : text));
    requestAnimationFrame(() => composerRef.current?.focus());
  }, []);
  const cancelPending = useCallback((pendingId: string) => {
    if (sessionId) send({ t: 'cancel-pending-input', id: sessionId, pendingId });
  }, [sessionId]);
  const retryPending = useCallback((block: UserBlock) => {
    // Prefer atomic server-side lossless retry: re-enqueues the exact untruncated original text + all attachment
    // paths and clears the failed/uncertain entry ONLY after enqueue succeeds.
    if (sessionId && block.pendingId) {
      send({ t: 'retry-pending-input', id: sessionId, pendingId: block.pendingId });
      return;
    }
    const { body, files } = parseUserMessage(block.text);
    if (body) reuseText(body);
    if (files.length > 0) {
      setAttachments((prev) => mergeStreamAttachments(
        prev,
        files.map((f) => ({ kind: 'local' as const, value: f.path, label: f.name })),
      ));
    }
  }, [sessionId, reuseText]);
  const focusSubagents = useCallback(() => setFocusSubagentTick((t) => t + 1), []);
  const focusBgTasks = useCallback(() => setFocusBgTaskTick((t) => t + 1), []);
  const handleQuickContinue = useCallback(async () => {
    if (!sessionId || sending || termBusy || working || exited || session?.blocked) return;
    let livePrompt = ptyPrompt;
    const snap = readTermLiveSnapshot(sessionId);
    if (snap) {
      livePrompt = extractPtyPromptState(agent, snap.lines, snap.isAlternate);
    }
    const blockedByLiveDraft =
      (livePrompt.found && !!livePrompt.draft) ||
      (!livePrompt.found && !!session?.hasTerminalDraft && !fallbackDismissed);
    if (blockedByLiveDraft) {
      setError(TERM_GUARD_MSG, true);
      flashTermGuard();
      return;
    }
    const observedDraftSeq = session?.terminalDraftSeq;
    const shouldIgnoreStaleServerDraft = Boolean(
      session?.hasTerminalDraft &&
        observedDraftSeq !== undefined &&
        ((livePrompt.found && !livePrompt.draft) || dismissedDraftSeq === observedDraftSeq),
    );
    setSending(true);
    setError('');
    scroll.stickToBottom(true);
    try {
      await onSendMessage('继续', [], {
        draftAction: shouldIgnoreStaleServerDraft ? 'ignore' : 'guard',
        ...(shouldIgnoreStaleServerDraft ? { draftSeq: observedDraftSeq } : {}),
        expectedSessionId: sessionId,
      });
    } catch (e) {
      if (mountedRef.current) setError((e as Error).message || '发送失败', true);
    } finally {
      if (mountedRef.current) setSending(false);
    }
  }, [
    sessionId, sending, termBusy, working, exited, session?.blocked, session?.hasTerminalDraft,
    session?.terminalDraftSeq, ptyPrompt, agent, fallbackDismissed, dismissedDraftSeq,
    setError, flashTermGuard, scroll, onSendMessage,
  ]);
  const removeAttachment = useCallback((index: number) => {
    setAttachments((prev) => prev.filter((_, idx) => idx !== index));
  }, []);

  const [fileCtxMenu, setFileCtxMenu] = useState<ContextMenuState | null>(null);
  const [renamePrompt, setRenamePrompt] = useState<NamePromptConfig | null>(null);
  const [pathMutations, setPathMutations] = useState<PathMutationEvent[]>([]);
  const [mediaEpoch, setMediaEpoch] = useState(0);
  const prevWorkingRef = useRef(working);
  const lastFocusBumpRef = useRef(0);
  const blockSeenAtRef = useRef<Map<string, number>>(new Map());

  // Automatically refresh image previews when an AI turn completes OR when returning to the window after external edits.
  // Videos/audio ignore `imageEpoch` so playback is never disrupted by focus changes or new turns.
  useEffect(() => {
    const wasWorking = prevWorkingRef.current;
    prevWorkingRef.current = working;
    if (wasWorking && !working) {
      setMediaEpoch((n) => n + 1);
    }
  }, [working]);

  useEffect(() => {
    const bumpOnReturn = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastFocusBumpRef.current < 2000) return;
      lastFocusBumpRef.current = now;
      setMediaEpoch((n) => n + 1);
    };
    window.addEventListener('focus', bumpOnReturn);
    document.addEventListener('visibilitychange', bumpOnReturn);
    return () => {
      window.removeEventListener('focus', bumpOnReturn);
      document.removeEventListener('visibilitychange', bumpOnReturn);
    };
  }, []);

  const closeFileCtxMenu = useCallback(() => setFileCtxMenu(null), []);
  const closeRenamePrompt = useCallback(() => setRenamePrompt(null), []);

  const clearDeletedMutation = useCallback((key: string) => {
    setPathMutations((prev) => {
      const next = prev.filter((ev) => !(ev.target === null && ev.fromKey === key));
      return next.length === prev.length ? prev : next;
    });
  }, []);

  const projectList = useMemo(
    () => (projects && projects.length > 0 ? projects : project ? [project] : []),
    [projects, project],
  );
  const pathMutationsRef = useRef(pathMutations);
  const projectsRef = useRef(projectList);
  const projectPathRef = useRef(project?.path);
  const exitedRef = useRef(exited);
  useLayoutEffect(() => {
    pathMutationsRef.current = pathMutations;
    projectsRef.current = projectList;
    projectPathRef.current = project?.path;
    exitedRef.current = exited;
  }, [pathMutations, projectList, project?.path, exited]);

  const notify = useCallback((msg: string) => {
    if (onNotice) onNotice(msg);
  }, [onNotice]);

  const isInProject = useCallback(
    (absPath: string) => Boolean(matchProjectFileLink(absPath, projectsRef.current)),
    [],
  );

  const openExternalFile = useCallback((absPath: string) => {
    void fetch('/api/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: absPath, mode: 'default' }),
    })
      .then(async (res) => {
        if (!res.ok) {
          const json = (await res.json().catch(() => ({}))) as { error?: string };
          notify(json.error ?? `打开失败 (${res.status})`);
        }
      })
      .catch((e: Error) => notify(`打开失败：${e.message}`));
  }, [notify]);

  const openBgTaskLog = useCallback((bgTaskId: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    void fetch(`/api/sessions/${encodeURIComponent(sid)}/bgtasks/${encodeURIComponent(bgTaskId)}/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
      .then(async (res) => {
        if (!res.ok) {
          const json = (await res.json().catch(() => ({}))) as { error?: string };
          notify(json.error ?? `打开日志失败 (${res.status})`);
        }
      })
      .catch((e: Error) => notify(`打开日志失败：${e.message}`));
  }, [notify]);

  const openFileContextMenu = useCallback((req: FileContextMenuRequest) => {
    const resolved = resolveStreamFilePath(req.path, projectPathRef.current) ?? req.path;
    const absPath = resolvePathAtBlock(resolved, req.blockAt, pathMutationsRef.current).path;
    const base = fileBase(absPath) || absPath;
    const mediaKind = req.mediaKind ?? classifyLocalMedia(absPath)?.kind;
    const match = matchProjectFileLink(absPath, projectsRef.current);
    const revealLabel = isMacClient() ? '在访达中显示' : '在文件资源管理器中显示';

    const parentDirOf = (relPosix: string) => {
      const idx = relPosix.lastIndexOf('/');
      return idx === -1 ? '' : relPosix.slice(0, idx);
    };

    const runOpenMode = async (mode: OpenMode) => {
      try {
        const res = await fetch('/api/open', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target: absPath, mode }),
        });
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) notify(json.error ?? `打开失败 (${res.status})`);
      } catch (e) {
        notify(`打开失败：${(e as Error).message}`);
      }
    };

    const runCopyFile = async () => {
      try {
        const payload = match
          ? { projectId: match.project.id, path: match.relPosix }
          : { target: absPath };
        const res = await fetch('/api/clipboard/files', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
          notify(json.error ?? `复制文件失败 (${res.status})`);
          return;
        }
        if (match) {
          onSetFsClipboard?.({
            mode: 'copy',
            projectId: match.project.id,
            path: match.relPosix,
            name: base,
            kind: 'file',
          });
        }
        notify(`已复制文件「${base}」`);
      } catch (e) {
        notify(`复制文件失败：${(e as Error).message}`);
      }
    };

    const runCopyImage = async () => {
      try {
        await copyImageBitmapToClipboard(localMediaUrl(absPath, Date.now()));
        notify(`已复制图片「${base}」到剪贴板`);
      } catch (e) {
        notify((e as Error).message || '复制图片失败');
      }
    };

    const runCopyPath = async (val: string, label: string) => {
      const ok = await copyText(val);
      notify(ok ? `已复制${label}` : `复制${label}失败`);
    };

    const runQuoteToComposer = () => {
      setAttachments((prev) => mergeStreamAttachments(prev, [{ kind: 'local', value: absPath, label: base }]));
      requestAnimationFrame(() => composerRef.current?.focus());
      notify(`已引用「${base}」到输入框`);
    };

    const runRename = () => {
      if (!match) return;
      if (onCheckDirtyGuard && !onCheckDirtyGuard(match.project.id, match.relPosix)) return;
      const parentDir = parentDirOf(match.relPosix);
      setRenamePrompt({
        title: '重命名文件',
        label: `原路径：${match.relPosix}`,
        initialValue: base,
        submitLabel: '重命名',
        selectStem: true,
        onSubmit: async (newName) => {
          if (newName === base) return null;
          const res = await fetch(`/api/projects/${encodeURIComponent(match.project.id)}/fs/rename`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: match.relPosix, newName }),
          });
          const json = (await res.json().catch(() => ({}))) as FsRenameResult & { error?: string };
          if (!res.ok) return json.error ?? `重命名失败 (${res.status})`;
          const newAbs = joinProjectPath(match.project.path, json.newPath);
          const nowAt = Date.now();
          setPathMutations((prev) => [
            ...prev,
            { fromKey: normalizeMediaPathKey(absPath), target: newAbs, at: nowAt },
          ]);
          onFsMutation?.({
            kind: 'move',
            sourceProjectId: match.project.id,
            sourcePath: json.oldPath,
            targetProjectId: match.project.id,
            targetDir: parentDir,
            movedTo: json.newPath,
          });
          notify(`已重命名为「${newName}」`);
          return null;
        },
      });
    };

    const runDelete = async () => {
      if (!match) return;
      // Refuse deleting directories from chat links so we never silently trigger recursive directory removal.
      try {
        const statRes = await fetch(
          `/api/projects/${encodeURIComponent(match.project.id)}/file?path=${encodeURIComponent(match.relPosix)}&stat=1`,
        );
        if (statRes.status === 400) {
          notify('对话中仅支持删除文件，目录请在右侧文件树中操作');
          return;
        }
        if (statRes.ok) {
          const statJson = (await statRes.json().catch(() => null)) as { kind?: string } | null;
          if (statJson?.kind === 'missing') {
            notify(`文件不存在：${base}`);
            return;
          }
        }
      } catch {
        notify('无法确认目标文件类型，删除已取消');
        return;
      }
      if (onCheckDirtyGuard && !onCheckDirtyGuard(match.project.id, match.relPosix)) return;
      if (!confirm(`确定删除文件「${match.relPosix}」吗？删除后无法恢复。`)) return;
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(match.project.id)}/fs/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: match.relPosix, onlyFile: true }),
        });
        const json = (await res.json().catch(() => ({}))) as FsDeleteResult & { error?: string };
        if (!res.ok) {
          notify(json.error ?? `删除失败 (${res.status})`);
          return;
        }
        const key = normalizeMediaPathKey(absPath);
        const nowAt = Date.now();
        setPathMutations((prev) => [
          ...prev,
          { fromKey: key, target: null, at: nowAt },
        ]);
        onFsMutation?.({
          kind: 'delete',
          sourceProjectId: match.project.id,
          sourcePath: match.relPosix,
          targetProjectId: match.project.id,
          targetDir: parentDirOf(match.relPosix),
        });
        notify(`已删除「${base}」`);
      } catch (e) {
        notify(`删除失败：${(e as Error).message}`);
      }
    };

    const items: ContextMenuEntry[] = [
      ...(req.onZoom ? [{ id: 'zoom-image', label: '放大预览', onSelect: req.onZoom }] : []),
      ...(match && onInspectFile ? [{ id: 'inspect-file', label: '在右侧面板查看', onSelect: () => onInspectFile(absPath) }] : []),
      ...(req.onReload ? [{ id: 'reload-media', label: '重新加载预览', onSelect: req.onReload }] : []),
      { kind: 'sep' },
      { id: 'copy-file', label: '复制文件', onSelect: () => void runCopyFile() },
      ...(mediaKind === 'image' ? [{ id: 'copy-image', label: '复制图片', onSelect: () => void runCopyImage() }] : []),
      { id: 'copy-abs-path', label: '复制绝对路径', onSelect: () => void runCopyPath(absPath, '绝对路径') },
      ...(match ? [{ id: 'copy-rel-path', label: '复制相对路径', onSelect: () => void runCopyPath(match.relPosix, '相对路径') }] : []),
      ...(!exitedRef.current ? [{ id: 'quote-composer', label: '引用到输入框', onSelect: runQuoteToComposer }] : []),
      { kind: 'sep' },
      { id: 'open-default', label: '用系统默认程序打开', onSelect: () => void runOpenMode('default') },
      { id: 'reveal', label: revealLabel, onSelect: () => void runOpenMode('reveal') },
      { id: 'open-editor', label: '在外部编辑器中打开', onSelect: () => void runOpenMode('editor') },
      ...(match ? [
        { kind: 'sep' as const },
        { id: 'rename', label: '重命名…', onSelect: runRename },
        { id: 'delete', label: '删除', danger: true, onSelect: () => void runDelete() },
      ] : []),
    ];

    setFileCtxMenu({ x: req.x, y: req.y, items });
  }, [onInspectFile, onFsMutation, onSetFsClipboard, onCheckDirtyGuard, notify]);

  const blockModel = [...blocks]
    .reverse()
    .find((b): b is Extract<StreamBlock, { kind: 'assistant' | 'step' }> => (b.kind === 'assistant' || b.kind === 'step') && !!b.model)?.model;
  const modelLabel = activity?.model || context?.model || blockModel || task?.model || '';
  const hasDraftBlock = termGuard !== null;

  // Track clean turn completions & deduplicated context compactions for the Lantern Fair composer scene
  const [sceneCompleteSeq, setSceneCompleteSeq] = useState(0);
  const [sceneCompactSeq, setSceneCompactSeq] = useState(0);
  const userInterruptedRef = useRef(false);
  const compactBlockCount = useMemo(
    () => blocks.reduce((acc, b) => (b.kind === 'compact' ? acc + 1 : acc), 0),
    [blocks],
  );
  const hasStreamState = streamState !== null;
  const sceneTrackerRef = useRef(
    createSceneSignalTracker({
      sessionId,
      hasStreamState,
      working: Boolean(working),
      compactCount: compactBlockCount,
      compacting: activity?.phase === 'compacting',
    }),
  );
  useEffect(() => {
    const isWorking = Boolean(working);
    // Reset user-interrupt latch only when a fresh turn transitions into working (not on mid-turn re-renders)
    if (!sceneTrackerRef.current.working && isWorking) {
      userInterruptedRef.current = false;
    }
    const result = reduceSceneSignals(sceneTrackerRef.current, {
      sessionId,
      hasStreamState,
      working: isWorking,
      exited,
      blocked: Boolean(session?.blocked),
      hasTurnError: Boolean(session?.turnError),
      hasLimit: Boolean(session?.limit),
      sessionInterrupted: Boolean(session?.interrupted),
      userInterrupted: userInterruptedRef.current,
      hasPromptOrQuestion: Boolean(prompt || activeQuestion),
      compactCount: compactBlockCount,
      compacting: activity?.phase === 'compacting',
      nowMs: performance.now(),
    });
    sceneTrackerRef.current = result.next;
    if (result.emitComplete) setSceneCompleteSeq((n) => n + 1);
    if (result.emitCompact) setSceneCompactSeq((n) => n + 1);
  }, [
    sessionId,
    hasStreamState,
    working,
    exited,
    session?.blocked,
    session?.turnError,
    session?.limit,
    session?.interrupted,
    prompt,
    activeQuestion,
    compactBlockCount,
    activity?.phase,
  ]);

  const handleComposerInterrupt = useCallback(() => {
    userInterruptedRef.current = true;
    onInterrupt?.();
  }, [onInterrupt]);

  const composerSceneState = useMemo<ComposerSceneState>(() => {
    let sceneActivity: ComposerSceneActivity = 'idle';
    if (sending) sceneActivity = 'sending';
    else if (working) {
      if (activity?.phase === 'compacting') sceneActivity = 'compacting';
      else if (activity?.phase === 'tool') sceneActivity = 'tool';
      else if (activity?.phase === 'subagent') sceneActivity = 'subagent';
      else sceneActivity = 'thinking';
    }
    const yieldHeadroom = Boolean(
      hasDraftBlock ||
      activeQuestion ||
      prompt ||
      Boolean(session?.queued) ||
      Boolean(sendErr),
    );
    const obstructed = Boolean(slashMenuOpen || yieldHeadroom);
    return {
      activity: sceneActivity,
      usedPercent: context?.usedPercent ?? 0,
      cacheHitRate: context?.cacheHitRate ?? null,
      completeSeq: sceneCompleteSeq,
      compactSeq: sceneCompactSeq,
      obstructed,
      yieldHeadroom,
      typingDense: input.length > 90 || input.includes('\n'),
    };
  }, [
    sending,
    working,
    activity?.phase,
    slashMenuOpen,
    hasDraftBlock,
    activeQuestion,
    prompt,
    session?.queued,
    sendErr,
    context?.usedPercent,
    context?.cacheHitRate,
    sceneCompleteSeq,
    sceneCompactSeq,
    input,
  ]);
  const canPullTermDraft = termGuard?.mode === 'draft' && !termGuard.draft.hasOpaqueToken && !input.trim();

  const flow = useMemo(() => buildFlow(blocks), [blocks]);
  // While the user reads history, grow the window instead of dropping its first item, which would shift the text being read.
  const [flowLen, setFlowLen] = useState(flow.length);
  if (flow.length !== flowLen) {
    setFlowLen(flow.length);
    if (flow.length > flowLen && flow.length > visibleLimit && !scroll.isSticking()) {
      setVisibleLimit((n) => n + flow.length - flowLen);
    }
  }
  const windowed = windowFlow(flow, visibleLimit);
  const lastNonPendingBlockId = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.kind === 'user' && b.pending) continue;
      return b.id;
    }
    return undefined;
  }, [blocks]);
  const shownErr = privacy ? redactLocalPaths(sendErr) : sendErr;

  const blockTimeOf = (id: string, explicitAt?: number): number => {
    if (explicitAt && explicitAt > 0) return explicitAt;
    let seen = blockSeenAtRef.current.get(id);
    if (seen === undefined) {
      seen = Date.now();
      blockSeenAtRef.current.set(id, seen);
    }
    return seen;
  };

  return (
    <div
      className={`stream-view ${dragOver ? 'is-drag-over' : ''}`}
      data-testid="stream-view"
      data-session-id={sessionId ?? ''}
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes('Files')) {
          e.preventDefault();
          if (!dragOver) setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (dragOver && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={handleDrop}
    >
      <div
        className="sv-scroll"
        ref={scrollRef}
        onScroll={scroll.onScroll}
        onWheel={scroll.onWheel}
        onPointerDown={scroll.onPointerDown}
        onTouchStart={scroll.onTouchStart}
        onTouchMove={scroll.onTouchMove}
        onKeyDown={scroll.onKeyDown}
      >
        <div className="sv-flow" ref={flowRef}>
          {streamState?.truncated && (
            <div className="sv-truncated-hint" data-testid="sv-truncated-hint" role="note">
              较早的部分历史因日志超过 4 MB 已省略，可切到终端或原记录查看完整过程
            </div>
          )}
          {windowed.hidden > 0 && (
            <button type="button" className="sv-expand-earlier" data-testid="sv-expand-earlier" onClick={expandEarlier}>
              展开更早的 {windowed.hidden} 条记录
            </button>
          )}

          {blocks.length === 0 && !live && (
            <div className="sv-empty" data-testid="sv-empty">
              <div className="sv-empty-title">原生 CLI 流式对话视图</div>
              <div className="sv-empty-sub">
                底层仍运行官方交互式 CLI，消息将自动结构化排版并以平滑流式呈现。随时可点右上角「终端」或按 Alt+M 切回原始终端。
              </div>
            </div>
          )}

          {windowed.items.map((item) => {
            if (item.type === 'steps') {
              const hasSub = item.blocks.some((b) => b.tools.some((t) => t.subagentId));
              const hasBgRef = item.blocks.some((b) => b.tools.some((t) => t.bgTaskId));
              const lastStep = item.blocks[item.blocks.length - 1];
              return (
                <StepGroup
                  key={item.id}
                  blocks={item.blocks}
                  blockAt={blockTimeOf(lastStep.id, lastStep.at)}
                  privacy={privacy}
                  projectPath={project?.path}
                  pathMutations={pathMutations}
                  fresh={fresh.isFresh(lastStep.id)}
                  runningSubagentIds={hasSub ? runningSubagentIds : undefined}
                  bgTaskStatuses={hasBgRef ? bgTaskStatuses : undefined}
                  onFocusBgTasks={hasBgRef ? focusBgTasks : undefined}
                  onInspectFile={onInspectFile}
                  onFileContextMenu={openFileContextMenu}
                />
              );
            }
            const block = item.block;
            if (block.kind === 'user') {
              return (
                <UserBubble
                  key={block.id}
                  block={block}
                  blockAt={blockTimeOf(block.id, block.at)}
                  mediaEpoch={mediaEpoch}
                  fresh={fresh.isFresh(block.id)}
                  privacy={privacy}
                  projectPath={project?.path}
                  pathMutations={pathMutations}
                  onClearDeleted={clearDeletedMutation}
                  inProject={isInProject}
                  onInspectFile={onInspectFile}
                  onOpenExternal={openExternalFile}
                  onFileContextMenu={openFileContextMenu}
                  onReuse={reuseText}
                  onCancelPending={cancelPending}
                  onRetryPending={retryPending}
                />
              );
            }
            if (block.kind === 'step') {
              const hasBgRef = block.tools.some((t) => t.bgTaskId);
              return (
                <StepBlockView
                  key={block.id}
                  block={block}
                  blockAt={blockTimeOf(block.id, block.at)}
                  privacy={privacy}
                  projectPath={project?.path}
                  pathMutations={pathMutations}
                  fresh={fresh.isFresh(block.id)}
                  runningSubagentIds={block.tools.some((t) => t.subagentId) ? runningSubagentIds : undefined}
                  bgTaskStatuses={hasBgRef ? bgTaskStatuses : undefined}
                  onFocusBgTasks={hasBgRef ? focusBgTasks : undefined}
                  onInspectFile={onInspectFile}
                  onFileContextMenu={openFileContextMenu}
                />
              );
            }
            if (block.kind === 'assistant') {
              return (
                <AssistantMessage
                  key={block.id}
                  block={block}
                  blockAt={blockTimeOf(block.id, block.at)}
                  mediaEpoch={mediaEpoch}
                  fresh={fresh.isFresh(block.id)}
                  initialChars={fresh.initialChars(block.id)}
                  isLatest={block.id === lastAssistantId}
                  privacy={privacy}
                  projectPath={project?.path}
                  pathMutations={pathMutations}
                  onClearDeleted={clearDeletedMutation}
                  inProject={isInProject}
                  onInspectFile={onInspectFile}
                  onOpenExternal={openExternalFile}
                  onFileContextMenu={openFileContextMenu}
                />
              );
            }
            if (block.kind === 'error') {
              return (
                <ErrorBlock
                  key={block.id}
                  block={block}
                  isLatest={block.id === lastNonPendingBlockId}
                  working={!!working}
                  exited={!!exited}
                  canContinue={!hasDraftBlock && !session?.blocked && !activeQuestion}
                  continuing={sending}
                  privacy={privacy}
                  onContinue={() => void handleQuickContinue()}
                  onOpenTerminal={onSwitchToTerminal}
                />
              );
            }
            if (block.kind === 'compact') {
              return <CompactDivider key={block.id} block={block} privacy={privacy} />;
            }
            return (
              <CardBlock
                key={block.id}
                block={block}
                blockAt={blockTimeOf(block.id, block.card.createdAt)}
                mediaEpoch={mediaEpoch}
                privacy={privacy}
                projectPath={project?.path}
                pathMutations={pathMutations}
                onClearDeleted={clearDeletedMutation}
                inProject={isInProject}
                onInspectFile={onInspectFile}
                onOpenExternal={openExternalFile}
                onFileContextMenu={openFileContextMenu}
              />
            );
          })}

          {live && (!activeQuestion || live.phase === 'subagent') && (
            <LiveTail
              live={live}
              hasActiveStepTail={tailBlock?.kind === 'step' && tailBlock.active === true}
              runningSubagentCount={runningSubagentCount}
              privacy={privacy}
              projectPath={project?.path}
              onInspectFile={onInspectFile}
              onFocusSubagents={mergedSubagents.length > 0 || delegates.length > 0 ? focusSubagents : undefined}
            />
          )}
        </div>
      </div>

      <div className="sv-dock">
        {scroll.showJump && (
          <button
            type="button"
            className={`sv-jump-btn ${scroll.hasNew ? 'has-new' : ''}`}
            data-testid="sv-jump-bottom"
            onClick={scroll.jumpBottom}
          >
            {scroll.hasNew ? '↓ 有新回复' : '↓ 回到底部'}
          </button>
        )}

        <DockTray
          sessionId={sessionId}
          todos={todos}
          subagents={mergedSubagents}
          bgTasks={mergedBgTasks}
          delegates={delegates}
          livePhase={live?.phase}
          hasPrompt={!!prompt || !!activeQuestion}
          privacy={privacy}
          focusSubagentTick={focusSubagentTick}
          focusBgTaskTick={focusBgTaskTick}
          onOpenDelegate={onOpenDelegate}
          onInspectFile={onInspectFile}
          onOpenBgLog={openBgTaskLog}
          onOpenTerminal={onSwitchToTerminal}
        />

        {prompt && (
          <PromptBanner
            prompt={prompt}
            busy={promptBusy}
            note={promptNote}
            onAnswer={(data) => void handlePromptClick(data)}
            onOpenTerminal={onSwitchToTerminal}
          />
        )}

        {activeQuestion && (
          <QuestionCard
            prompt={activeQuestion}
            busy={questionBusy}
            stale={questionStale}
            error={questionErr}
            writeInDraft={questionWriteInDraft}
            privacy={privacy}
            onWriteInChange={handleQuestionWriteInChange}
            onSendKeys={handleQuestionKeys}
            onSubmitText={handleQuestionText}
            onUnlock={handleQuestionUnlock}
            onOpenTerminal={onSwitchToTerminal}
          />
        )}

        {!!session?.queued && (
          <div className="sv-queued-hint" data-testid="sv-queued">
            {hasDraftBlock || session.hasTerminalDraft
              ? `有 ${session.queued} 条消息排队中 · 处理完终端里的未发送内容后再发`
              : `有 ${session.queued} 条消息排队中，当前回合结束后自动发送`}
          </div>
        )}

        {sendErr && (
          <div className="sv-send-err" data-testid="sv-send-err" role="alert">
            <span className="sv-send-err-text">{shownErr}</span>
            {sendErrGoto && (
              <button type="button" className="sv-send-err-btn" data-testid="sv-send-err-goto" onClick={onSwitchToTerminal}>
                查看终端
              </button>
            )}
          </div>
        )}

        {exited && (
          <div className={`sv-exited-bar ${session?.exitCode !== null && session?.exitCode !== 0 ? 'is-abnormal' : ''}`} data-testid="sv-exited-bar">
            <span className="sv-exited-text">
              {session?.exitCode !== null && session?.exitCode !== undefined && session.exitCode !== 0
                ? `底层 CLI 进程已异常退出（退出码 ${session.exitCode}），可续接会话或切到终端查看`
                : '当前会话已结束，可在左侧点「续接」重新打开'}
            </span>
            <button type="button" className="sv-error-btn" data-testid="sv-exited-terminal" onClick={onSwitchToTerminal}>
              查看终端
            </button>
          </div>
        )}

        {!exited && (
          <StreamComposer
            slashMenu={
              slashMenuOpen && (
                <SlashCommandMenu
                  agentLabel={agent ? agentLabel(agent) : ''}
                  items={filteredSlash}
                  activeIndex={activeSlashIdx}
                  loading={slashLoading}
                  activeTab={effectiveSlashTab}
                  availableTabs={availableSlashTabs}
                  recentNames={recentSkills}
                  onTabChange={setSlashTab}
                  onHover={setSlashIndex}
                  onSelect={(item) => selectSlashItem(item, 'click')}
                />
              )
            }
            termBar={
              termGuard && (
                <TermDraftBar
                  guard={termGuard}
                  flash={termFlash}
                  busy={termBusy}
                  working={!!working}
                  privacy={privacy}
                  canPull={canPullTermDraft}
                  onSend={() => void handleTermSend()}
                  onPull={() => void handleTermPull()}
                  onClear={() => void handleTermClear()}
                  onDismiss={() => {
                    setDismissedDraftSeq(session?.terminalDraftSeq ?? null);
                    setError('');
                    composerRef.current?.focus();
                  }}
                  onGoto={onSwitchToTerminal}
                />
              )
            }
            hasTermDraft={hasDraftBlock}
            attachments={attachments}
            uploadingCount={uploadingCount}
            privacy={privacy}
            imageEpoch={mediaEpoch}
            thumbFor={thumbs.thumbFor}
            onRemoveAttachment={removeAttachment}
            onPickFiles={(files) => void uploadFiles(files)}
            onTriggerSlash={triggerSlashMenu}
            onTriggerSkills={triggerSkillsMenu}
            skillsOpen={skillPickerOpen && slashMenuOpen}
            textareaRef={composerRef}
            input={input}
            onInputChange={handleInputChange}
            onKeyDown={onComposerKeyDown}
            onPaste={handlePaste}
            disabled={sending || termBusy}
            placeholder={
              hasDraftBlock
                ? '先处理上方终端里的未发送内容…'
                : activeQuestion
                  ? '请先完成上方问题选择，或继续补充说明（本轮结束后发送）…'
                  : working
                    ? '继续补充要求（本轮结束后自动发送）…'
                    : '在此输入消息，或粘贴/拖入文件…（Enter 发送，Shift+Enter 换行）'
            }
            working={!!working}
            onInterrupt={onInterrupt ? handleComposerInterrupt : undefined}
            sendDisabled={sending || termBusy || uploadingCount > 0 || (!input.trim() && attachments.length === 0)}
            sendTitle={
              hasDraftBlock
                ? TERM_GUARD_MSG
                : working
                  ? '加入排队发送'
                  : '发送消息 (Enter)'
            }
            onSend={() => void submit()}
            modelLabel={modelLabel || session?.agent || task?.agent || ''}
            onSwitchToTerminal={onSwitchToTerminal}
            sceneState={composerSceneState}
          />
        )}
      </div>
      {fileCtxMenu && createPortal(
        <ContextMenu state={fileCtxMenu} onClose={closeFileCtxMenu} />,
        document.body,
      )}
      {renamePrompt && createPortal(
        <NamePromptDialog config={renamePrompt} onClose={closeRenamePrompt} />,
        document.body,
      )}
    </div>
  );
}

// Memoized: Pane no longer feeds it a per-second `now`, and every callback it receives is reference-stable.
export const StreamView = memo(StreamViewImpl);
