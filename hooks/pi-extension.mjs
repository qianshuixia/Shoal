// Zero-dependency Pi extension injected by Shoal via `pi -e <stateDir>/bin/pi-extension.mjs`.
// Reports Pi lifecycle events, final assistant replies, and live context occupancy back to Shoal's local /hook API.
import process from 'node:process';

function extractTextFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  return parts.join('\n').trim();
}

function modelIdOf(ctx) {
  const m = ctx?.model;
  if (!m || typeof m !== 'object') return undefined;
  const id = typeof m.id === 'string' ? m.id.trim() : '';
  const provider = typeof m.provider === 'string' ? m.provider.trim() : '';
  if (!id) return undefined;
  return provider ? `${provider}/${id}` : id;
}

function extractLastAssistant(ctx) {
  let branch;
  try {
    branch = ctx?.sessionManager?.getBranch?.();
  } catch {
    branch = null;
  }
  if (!Array.isArray(branch)) return {};
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry || entry.type !== 'message') continue;
    const msg = entry.message;
    if (!msg || msg.role !== 'assistant') continue;
    const text = extractTextFromContent(msg.content);
    const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason : undefined;
    const errorMessage = typeof msg.errorMessage === 'string' ? msg.errorMessage.trim() : undefined;
    const usage = msg.usage && typeof msg.usage === 'object' ? msg.usage : undefined;
    return {
      ...(text ? { text } : {}),
      ...(stopReason ? { stopReason } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(usage ? { usage } : {}),
    };
  }
  return {};
}

function buildContextStatusPayload(ctx, pi) {
  const model = modelIdOf(ctx);
  let cu = null;
  try {
    cu = ctx?.getContextUsage?.() ?? null;
  } catch {
    cu = null;
  }
  const cwSize = typeof cu?.contextWindow === 'number' && Number.isFinite(cu.contextWindow) && cu.contextWindow > 0
    ? cu.contextWindow
    : (typeof ctx?.model?.contextWindow === 'number' && ctx.model.contextWindow > 0 ? ctx.model.contextWindow : undefined);
  const usedTokens = typeof cu?.tokens === 'number' && Number.isFinite(cu.tokens) && cu.tokens >= 0 ? cu.tokens : undefined;
  const usedPercent = typeof cu?.percent === 'number' && Number.isFinite(cu.percent) ? cu.percent : undefined;
  const last = extractLastAssistant(ctx);
  const u = last.usage;
  const inputTokens = typeof u?.input === 'number' && u.input >= 0 ? u.input : (usedTokens ?? 0);
  const cacheRead = typeof u?.cacheRead === 'number' && u.cacheRead >= 0 ? u.cacheRead : 0;
  const cacheWrite = typeof u?.cacheWrite === 'number' && u.cacheWrite >= 0 ? u.cacheWrite : 0;

  const contextWindow = {};
  if (cwSize !== undefined) contextWindow.context_window_size = cwSize;
  if (usedPercent !== undefined) contextWindow.used_percentage = usedPercent;
  if (inputTokens > 0 || cacheRead > 0 || cacheWrite > 0) {
    contextWindow.current_usage = {
      input_tokens: inputTokens,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheWrite,
    };
  }
  if (Object.keys(contextWindow).length === 0) return null;
  const thinkingLevel = typeof ctx?.thinkingLevel === 'string'
    ? ctx.thinkingLevel
    : (typeof pi?.getThinkingLevel === 'function' ? pi.getThinkingLevel() : undefined);
  return {
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
    context_window: contextWindow,
  };
}

export default function shoalPiExtension(pi) {
  const port = process.env.WORKBENCH_PORT;
  const sessionId = process.env.WORKBENCH_SESSION_ID;
  const token = process.env.WORKBENCH_HOOK_TOKEN;
  if (!port || !sessionId || !token) return;

  const url = `http://127.0.0.1:${port}/hook`;

  const post = (event, payload) => {
    try {
      return fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          sessionId,
          agent: 'pi',
          event,
          payload: payload ?? {},
          at: Date.now(),
        }),
        signal: AbortSignal.timeout(2500),
      }).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  };

  const basePayload = (ctx) => {
    let sid;
    let file;
    try { sid = ctx?.sessionManager?.getSessionId?.(); } catch { /* ignore */ }
    try { file = ctx?.sessionManager?.getSessionFile?.(); } catch { /* ignore */ }
    const model = modelIdOf(ctx);
    const thinkingLevel = typeof ctx?.thinkingLevel === 'string'
      ? ctx.thinkingLevel
      : (typeof pi?.getThinkingLevel === 'function' ? pi.getThinkingLevel() : undefined);
    return {
      ...(typeof sid === 'string' && sid ? { session_id: sid } : {}),
      ...(typeof file === 'string' && file ? { transcript_path: file } : {}),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
    };
  };

  const extractRateLimitHeaders = (headers) => {
    if (!headers || typeof headers !== 'object') return null;
    const out = {};
    let count = 0;
    for (const [rawKey, rawVal] of Object.entries(headers)) {
      const k = rawKey.toLowerCase();
      if (
        k.startsWith('anthropic-ratelimit-') ||
        k.startsWith('x-codex-') ||
        k === 'retry-after'
      ) {
        if (typeof rawVal === 'string' || typeof rawVal === 'number') {
          out[k] = rawVal;
          count++;
        }
      }
    }
    return count > 0 ? out : null;
  };

  const postContextStatus = (ctx, extra) => {
    const status = buildContextStatusPayload(ctx, pi);
    if (status || extra) {
      void post('RateLimits', {
        ...(status ?? basePayload(ctx)),
        ...(extra ?? {}),
      });
    }
  };

  pi.on('session_start', async (event, ctx) => {
    await post('SessionStart', {
      ...basePayload(ctx),
      ...(typeof event?.reason === 'string' ? { reason: event.reason } : {}),
    });
    postContextStatus(ctx);
  });

  pi.on('before_agent_start', async (event, ctx) => {
    const prompt = typeof event?.prompt === 'string' ? event.prompt : '';
    void post('UserPromptSubmit', {
      ...basePayload(ctx),
      ...(prompt ? { prompt } : {}),
      ...(typeof event?.messageType === 'string' ? { message_type: event.messageType } : {}),
    });
  });

  pi.on('after_provider_response', async (event, ctx) => {
    const rlHeaders = extractRateLimitHeaders(event?.headers);
    if (rlHeaders) {
      postContextStatus(ctx, { provider_rate_limits: rlHeaders });
    }
  });

  pi.on('tool_execution_start', async (event, ctx) => {
    void post('PreInvocation', {
      ...basePayload(ctx),
      ...(typeof event?.toolName === 'string' && event.toolName ? { tool_name: event.toolName } : {}),
      ...(typeof event?.toolCallId === 'string' && event.toolCallId ? { tool_call_id: event.toolCallId } : {}),
    });
  });

  pi.on('tool_execution_end', async (event, ctx) => {
    void post('PostInvocation', {
      ...basePayload(ctx),
      ...(typeof event?.toolName === 'string' && event.toolName ? { tool_name: event.toolName } : {}),
      ...(typeof event?.toolCallId === 'string' && event.toolCallId ? { tool_call_id: event.toolCallId } : {}),
      ...(event?.isError === true ? { is_error: true } : {}),
    });
  });

  pi.on('session_compact', async (_event, ctx) => {
    postContextStatus(ctx);
  });

  pi.on('turn_end', async (_event, ctx) => {
    postContextStatus(ctx);
    void post('PostInvocation', basePayload(ctx));
  });

  pi.on('model_select', async (_event, ctx) => {
    postContextStatus(ctx);
  });

  pi.on('thinking_level_select', async (_event, ctx) => {
    postContextStatus(ctx);
  });

  pi.on('ui_prompt_start', async (event, ctx) => {
    void post('PermissionRequest', {
      ...basePayload(ctx),
      tool_name: typeof event?.kind === 'string' ? event.kind : 'ui_prompt',
      ...(typeof event?.title === 'string' && event.title ? { title: event.title } : {}),
    });
  });

  pi.on('ui_prompt_end', async (_event, ctx) => {
    void post('PreInvocation', basePayload(ctx));
  });

  pi.on('agent_settled', async (event, ctx) => {
    postContextStatus(ctx);
    const last = extractLastAssistant(ctx);
    const isError = last.stopReason === 'error' || Boolean(last.errorMessage);
    const payload = {
      ...basePayload(ctx),
      ...(last.text ? { last_assistant_message: last.text } : {}),
      ...(event?.aborted ? { aborted: true } : {}),
      ...(last.stopReason ? { stop_reason: last.stopReason } : {}),
      ...(last.errorMessage ? { error: last.errorMessage } : {}),
    };
    await post(isError && !last.text ? 'StopFailure' : 'Stop', payload);
  });
}
