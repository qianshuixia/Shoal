import type { SessionTurnError } from './protocol.ts';

export type TurnErrorSeverity = 'error' | 'interrupted';

export interface ParsedTurnError {
  severity: TurnErrorSeverity;
  summary: string;
  detail?: string;
  attempt?: number;
}

const ATTEMPT_RE = /\battempt\s+(\d+)\b/i;
const INTERRUPTED_RE = /^(?:canceled|cancelled|interrupted|aborted|user_?cancel(?:ed|led)?|user_?abort(?:ed)?|request interrupted by user.*)$/i;
const INTERRUPTED_REASON_RE = /^(?:cancel(?:ed|led)?|abort(?:ed)?|interrupt(?:ed)?|user_?cancel(?:ed|led)?|user_?abort(?:ed)?)$/i;
const NETWORK_RE = /(?:oauth2\.googleapis\.com|streamGenerateContent|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|wsasend|wsarecv|forcibly closed|socket hang up|network\s+issue|fetch failed|dial tcp|tls handshake|connection\s+(?:reset|closed|refused|lost|aborted)|unexpected eof|:\s*eof\b)/i;
const TIMEOUT_RE = /(?:stream_idle_timeout|stopped arriving|timed?\s*out|deadline exceeded|gateway timeout|504\b)/i;
const LIMIT_RE = /(?:rate_?limit|usage_?limit|billing_?error|quota_?exceeded|resource_exhausted|\b429\b|hit your limit|out of extra usage)/i;
const SERVER_RE = /(?:overloaded|server_error|internal\s+error|bad gateway|service unavailable|\b50[023]\b)/i;
const AUTH_RE = /(?:unauthorized|unauthenticated|invalid_?grant|token.*expired|forbidden|\b40[13]\b)/i;

const clip = (s: string, max: number): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const cps = [...flat];
  return cps.length > max ? `${cps.slice(0, max).join('')}…` : flat;
};

/**
 * Classifies a raw CLI / API / hook error message into a concise Chinese summary
 * plus severity (`error` vs `interrupted`) and optional retry attempt number.
 */
export function classifyTurnError(
  rawMessage: string,
  opts?: { reason?: string; code?: string },
): ParsedTurnError {
  const raw = rawMessage.trim();
  const reason = (opts?.reason ?? '').trim();
  const code = (opts?.code ?? '').trim();
  const attemptMatch = ATTEMPT_RE.exec(raw);
  const attempt = attemptMatch ? Number(attemptMatch[1]) : undefined;

  if (
    (reason && INTERRUPTED_REASON_RE.test(reason)) ||
    (code && INTERRUPTED_REASON_RE.test(code)) ||
    (raw && INTERRUPTED_RE.test(raw))
  ) {
    const isTool = /for tool use/i.test(raw);
    return {
      severity: 'interrupted',
      summary: isTool ? '已手动中断工具调用' : '本轮任务已中断',
      ...(raw && !INTERRUPTED_RE.test(raw) ? { detail: raw } : {}),
    };
  }

  const probe = `${code} ${reason} ${raw}`.trim();
  if (LIMIT_RE.test(probe)) {
    return {
      severity: 'error',
      summary: '触发限流或配额不足，任务已中断',
      ...(raw ? { detail: raw } : {}),
      ...(attempt ? { attempt } : {}),
    };
  }
  if (TIMEOUT_RE.test(probe)) {
    return {
      severity: 'error',
      summary: '响应超时，连接已断开',
      ...(raw ? { detail: raw } : {}),
      ...(attempt ? { attempt } : {}),
    };
  }
  if (NETWORK_RE.test(probe)) {
    return {
      severity: 'error',
      summary: '网络连接异常，请求失败',
      ...(raw ? { detail: raw } : {}),
      ...(attempt ? { attempt } : {}),
    };
  }
  if (AUTH_RE.test(probe)) {
    return {
      severity: 'error',
      summary: '鉴权或登录态异常，请求失败',
      ...(raw ? { detail: raw } : {}),
      ...(attempt ? { attempt } : {}),
    };
  }
  if (SERVER_RE.test(probe)) {
    return {
      severity: 'error',
      summary: '模型服务暂时异常，请求失败',
      ...(raw ? { detail: raw } : {}),
      ...(attempt ? { attempt } : {}),
    };
  }

  const firstLine = raw.split(/\r?\n/).find(l => l.trim()) ?? '';
  const cleaned = clip(firstLine, 96);
  return {
    severity: 'error',
    summary: cleaned || (code ? `执行异常（${code}）` : '任务因异常中断'),
    ...(raw && raw !== cleaned ? { detail: raw } : {}),
    ...(attempt ? { attempt } : {}),
  };
}

/**
 * Error text of a Codex `task_complete` record whose turn failed (refusal, HTTP error, overload); null when the turn
 * ended normally. Codex sends no Stop hook for such a turn, so this record is the only sign that it is over.
 */
export function codexTurnFailure(payload: Record<string, unknown>): { message: string; limit: boolean } | null {
  if (payload.type !== 'task_complete' || !payload.error) return null;
  const err = payload.error;
  if (typeof err !== 'object') return { message: String(err), limit: LIMIT_RE.test(String(err)) };
  const { message, codex_error_info: info } = err as Record<string, unknown>;
  const code = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] ?? '' : '';
  const text = typeof message === 'string' ? message.trim() : '';
  return { message: text || code || 'Codex 本轮执行出错', limit: LIMIT_RE.test(`${code} ${text}`) };
}

/**
 * Extracts a structured `SessionTurnError` from a `Stop` or `StopFailure` hook payload.
 * Returns `null` for normal successful stops.
 */
export function extractHookTurnError(
  event: string,
  payload: Record<string, unknown> | undefined,
  at = Date.now(),
): SessionTurnError | null {
  if (event !== 'Stop' && event !== 'StopFailure') return null;
  const p = payload ?? {};
  const errStr = typeof p.error === 'string' ? p.error.trim() : '';
  const termReason = typeof p.terminationReason === 'string'
    ? p.terminationReason.trim()
    : typeof p.termination_reason === 'string'
      ? p.termination_reason.trim()
      : '';
  const lastMsg = typeof p.last_assistant_message === 'string' ? p.last_assistant_message.trim() : '';
  const reasonUpper = termReason.toUpperCase();
  const isErrorTermination =
    reasonUpper === 'ERROR' ||
    reasonUpper === 'FAILED' ||
    reasonUpper === 'CANCELLED' ||
    reasonUpper === 'CANCELED' ||
    reasonUpper === 'USER_CANCELED' ||
    reasonUpper === 'USER_CANCELLED' ||
    reasonUpper === 'USER_ABORTED' ||
    reasonUpper === 'ABORTED' ||
    reasonUpper === 'INTERRUPTED';

  if (event === 'Stop' && !errStr && !isErrorTermination) return null;

  const rawText = errStr || (event === 'StopFailure' ? lastMsg : '') || termReason;
  const parsed = classifyTurnError(rawText, {
    reason: termReason,
    code: event === 'StopFailure' ? errStr : undefined,
  });

  // For StopFailure, if both error code (e.g. `server_error`) and a descriptive last_assistant_message exist,
  // keep the descriptive text in detail so users can inspect it.
  const detailParts = [
    errStr,
    event === 'StopFailure' && lastMsg && lastMsg !== errStr ? lastMsg : '',
  ].filter(Boolean);
  const rawDetail = detailParts.join('\n').trim();
  const detail = rawDetail && rawDetail !== parsed.summary ? rawDetail : parsed.detail;

  return {
    kind: parsed.severity,
    message: parsed.summary,
    ...(detail ? { detail } : {}),
    at,
  };
}
