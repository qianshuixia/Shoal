import type { UsageCounts } from './protocol.ts';

export const PRICING_TABLE_VERSION = '2026-12';

/** Public API reference pricing in USD per 1,000,000 tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type PriceMatchKind = 'exact' | 'alias' | 'override' | 'unpriced';

export interface PriceLookupResult {
  price: ModelPrice | null;
  matchKind: PriceMatchKind;
  normalizedModel: string;
}

export interface CostEstimate {
  costUsd: number | null;
  pricedTokens: number;
  unpricedTokens: number;
  matchKind: PriceMatchKind;
}

const P_OPUS_45: ModelPrice = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
const P_OPUS_40: ModelPrice = { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 };
const P_SONNET_4: ModelPrice = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const P_HAIKU_45: ModelPrice = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
const P_HAIKU_35: ModelPrice = { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 };

const P_GPT_54: ModelPrice = { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 };
const P_GPT_54_MINI: ModelPrice = { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 };
const P_GPT_54_NANO: ModelPrice = { input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0 };
const P_GPT_52: ModelPrice = { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 };
const P_GPT_5: ModelPrice = { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 };
const P_GPT_5_MINI: ModelPrice = { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 };
const P_GPT_5_NANO: ModelPrice = { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 };
const P_GPT_41: ModelPrice = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 };
const P_GPT_41_MINI: ModelPrice = { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 };
const P_GPT_41_NANO: ModelPrice = { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 };
const P_GPT_4O: ModelPrice = { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 };
const P_GPT_4O_MINI: ModelPrice = { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 };
const P_O3: ModelPrice = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 };
const P_O4_MINI: ModelPrice = { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 };

const P_GEMINI_3_PRO: ModelPrice = { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 };
const P_GEMINI_3_FLASH: ModelPrice = { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 };
const P_GEMINI_25_PRO: ModelPrice = { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 0 };
const P_GEMINI_25_FLASH: ModelPrice = { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0 };
const P_GEMINI_25_LITE: ModelPrice = { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 };

const P_DEEPSEEK_V32: ModelPrice = { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 };
const P_KIMI_K2: ModelPrice = { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 };
const P_MINIMAX_M2: ModelPrice = { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0 };
const P_QWEN3_CODER: ModelPrice = { input: 0.8, output: 3.2, cacheRead: 0.16, cacheWrite: 0 };
const P_GLM_46: ModelPrice = { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 };
const P_GROK_4: ModelPrice = { input: 3, output: 15, cacheRead: 0.75, cacheWrite: 0 };

// Use Map so prototype keys like "constructor", "toString", "__proto__" can NEVER hit inherited Object properties.
const EXACT_PRICES = new Map<string, ModelPrice>([
  // Anthropic Claude
  ['claude-opus-4-7', P_OPUS_45],
  ['claude-opus-4.7', P_OPUS_45],
  ['claude-opus-4-6', P_OPUS_45],
  ['claude-opus-4.6', P_OPUS_45],
  ['claude-opus-4-5', P_OPUS_45],
  ['claude-opus-4.5', P_OPUS_45],
  ['claude-opus-4-1', P_OPUS_40],
  ['claude-opus-4.1', P_OPUS_40],
  ['claude-opus-4', P_OPUS_40],
  ['claude-opus-4-0', P_OPUS_40],
  ['claude-sonnet-4-6', P_SONNET_4],
  ['claude-sonnet-4.6', P_SONNET_4],
  ['claude-sonnet-4-5', P_SONNET_4],
  ['claude-sonnet-4.5', P_SONNET_4],
  ['claude-sonnet-4', P_SONNET_4],
  ['claude-sonnet-4-0', P_SONNET_4],
  ['claude-3-7-sonnet', P_SONNET_4],
  ['claude-3.7-sonnet', P_SONNET_4],
  ['claude-3-5-sonnet', P_SONNET_4],
  ['claude-3.5-sonnet', P_SONNET_4],
  ['claude-haiku-4-5', P_HAIKU_45],
  ['claude-haiku-4.5', P_HAIKU_45],
  ['claude-3-5-haiku', P_HAIKU_35],
  ['claude-3.5-haiku', P_HAIKU_35],

  // OpenAI GPT / o-series
  ['gpt-5.4', P_GPT_54],
  ['gpt-5.4-codex', P_GPT_54],
  ['gpt-5.4-mini', P_GPT_54_MINI],
  ['gpt-5.4-nano', P_GPT_54_NANO],
  ['gpt-5.3-codex', P_GPT_52],
  ['gpt-5.2', P_GPT_52],
  ['gpt-5.2-codex', P_GPT_52],
  ['gpt-5.1', P_GPT_5],
  ['gpt-5.1-codex', P_GPT_5],
  ['gpt-5.1-codex-max', P_GPT_5],
  ['gpt-5.1-codex-mini', P_GPT_5_MINI],
  ['gpt-5', P_GPT_5],
  ['gpt-5-codex', P_GPT_5],
  ['gpt-5-codex-mini', P_GPT_5_MINI],
  ['gpt-5-mini', P_GPT_5_MINI],
  ['gpt-5-nano', P_GPT_5_NANO],
  ['gpt-4.1', P_GPT_41],
  ['gpt-4.1-mini', P_GPT_41_MINI],
  ['gpt-4.1-nano', P_GPT_41_NANO],
  ['gpt-4o', P_GPT_4O],
  ['gpt-4o-mini', P_GPT_4O_MINI],
  ['o3', P_O3],
  ['o3-mini', P_O4_MINI],
  ['o4-mini', P_O4_MINI],

  // Google Gemini (public API models only; internal/private Gemini 4 models remain strictly unpriced)
  ['gemini-3.1-pro', P_GEMINI_3_PRO],
  ['gemini-3.1-pro-preview', P_GEMINI_3_PRO],
  ['gemini-3-pro', P_GEMINI_3_PRO],
  ['gemini-3-pro-preview', P_GEMINI_3_PRO],
  ['gemini-3-flash', P_GEMINI_3_FLASH],
  ['gemini-3-flash-preview', P_GEMINI_3_FLASH],
  ['gemini-2.5-pro', P_GEMINI_25_PRO],
  ['gemini-2.5-pro-preview', P_GEMINI_25_PRO],
  ['gemini-2.5-pro-exp', P_GEMINI_25_PRO],
  ['gemini-2.5-flash', P_GEMINI_25_FLASH],
  ['gemini-2.5-flash-preview', P_GEMINI_25_FLASH],
  ['gemini-2.5-flash-lite', P_GEMINI_25_LITE],
  ['gemini-2.0-flash', P_GEMINI_25_LITE],

  // DeepSeek
  ['deepseek-chat', P_DEEPSEEK_V32],
  ['deepseek-reasoner', P_DEEPSEEK_V32],
  ['deepseek-v3', P_DEEPSEEK_V32],
  ['deepseek-v3.1', P_DEEPSEEK_V32],
  ['deepseek-v3.2', P_DEEPSEEK_V32],
  ['deepseek-r1', P_DEEPSEEK_V32],

  // Moonshot Kimi (explicit official releases only — never wildcard unknown suffixes!)
  ['kimi-k2', P_KIMI_K2],
  ['kimi-k2-0711', P_KIMI_K2],
  ['kimi-k2-0711-preview', P_KIMI_K2],
  ['kimi-k2-0905', P_KIMI_K2],
  ['kimi-k2-0905-preview', P_KIMI_K2],
  ['kimi-k2-turbo-preview', P_KIMI_K2],
  ['kimi-k2-thinking', P_KIMI_K2],
  ['kimi-k2-thinking-turbo', P_KIMI_K2],
  ['kimi-k2.5', P_KIMI_K2],
  ['kimi-for-coding', P_KIMI_K2],
  ['k2p5', P_KIMI_K2],

  // MiniMax / Qwen / GLM / xAI
  ['minimax-m2', P_MINIMAX_M2],
  ['minimax-m2.5', P_MINIMAX_M2],
  ['minimax-m1', P_MINIMAX_M2],
  ['qwen3-coder', P_QWEN3_CODER],
  ['qwen3-coder-plus', P_QWEN3_CODER],
  ['qwen3-max', P_QWEN3_CODER],
  ['glm-4.7', P_GLM_46],
  ['glm-4.6', P_GLM_46],
  ['glm-4.5', P_GLM_46],
  ['grok-4', P_GROK_4],
  ['grok-3', P_GROK_4],
]);

// Strict explicit versioned aliases: ONLY official numeric date/preview suffixes (valid 20xx YYYYMMDD / MM-DD / -latest).
// Unknown suffixes like "-private-test" or invalid dates like "-99999999" are strictly rejected as unpriced.
const VALID_YYYYMMDD = '20\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])';
const VALID_MMDD = '(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])';
const EXPLICIT_ALIASES: Array<[RegExp, ModelPrice]> = [
  [new RegExp(`^claude-opus-4[.-][567](?:-${VALID_YYYYMMDD}|-latest)$`), P_OPUS_45],
  [new RegExp(`^claude-opus-4(?:[.-][01])?(?:-${VALID_YYYYMMDD}|-latest)$`), P_OPUS_40],
  [new RegExp(`^claude-sonnet-4(?:[.-][056])?(?:-${VALID_YYYYMMDD}|-latest)$`), P_SONNET_4],
  [new RegExp(`^claude-3[.-][57]-sonnet(?:-${VALID_YYYYMMDD}|-latest)$`), P_SONNET_4],
  [new RegExp(`^claude-haiku-4[.-]5(?:-${VALID_YYYYMMDD}|-latest)$`), P_HAIKU_45],
  [new RegExp(`^claude-3[.-]5-haiku(?:-${VALID_YYYYMMDD}|-latest)$`), P_HAIKU_35],
  [new RegExp(`^gemini-2\\.5-pro-(?:preview|exp)-${VALID_MMDD}$`), P_GEMINI_25_PRO],
  [new RegExp(`^gemini-2\\.5-flash-lite-(?:preview|exp)-${VALID_MMDD}$`), P_GEMINI_25_LITE],
  [new RegExp(`^gemini-2\\.5-flash-(?:preview|exp)-${VALID_MMDD}$`), P_GEMINI_25_FLASH],
  [new RegExp(`^gemini-3(?:\\.1)?-pro-preview-${VALID_MMDD}$`), P_GEMINI_3_PRO],
  [new RegExp(`^gemini-3(?:\\.1)?-flash-preview-${VALID_MMDD}$`), P_GEMINI_3_FLASH],
];

const PROVIDER_PREFIX_RE = /^(?:anthropic|openai|openai-codex|google|vertex|bedrock|openrouter|deepseek|moonshot|kimi|xai|alibaba|qwen|zhipu|minimax|custom|proxy)\//i;
const EFFORT_SUFFIX_RE = /(?::thinking|-thinking|-xhigh|-high|-medium|-low|-minimal|\[1m\])$/i;
const DATE_SUFFIX_RE = /-(20\d{2})(\d{2})(\d{2})$/;
const MMDD_SUFFIX_RE = /-(\d{2})-(\d{2})$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() + 1 === month && dt.getUTCDate() === day;
}

function hasValidSuffixDate(slug: string): boolean {
  const m8 = DATE_SUFFIX_RE.exec(slug);
  if (m8) return isValidCalendarDate(Number(m8[1]), Number(m8[2]), Number(m8[3]));
  const m4 = MMDD_SUFFIX_RE.exec(slug);
  if (m4) return isValidCalendarDate(2024, Number(m4[1]), Number(m4[2])); // leap-year check allows 02-29, rejects 02-31/04-31
  return true;
}

export function normalizeModelSlug(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (!s) return '';
  for (let i = 0; i < 3; i++) {
    const next = s.replace(PROVIDER_PREFIX_RE, '');
    if (next === s) break;
    s = next;
  }
  if (s.includes('/')) s = s.split('/').at(-1) ?? s;
  if (!s.startsWith('kimi-k2-thinking')) {
    for (let i = 0; i < 2; i++) {
      const next = s.replace(EFFORT_SUFFIX_RE, '');
      if (next === s) break;
      s = next;
    }
  }
  return s;
}

function isValidPrice(p: unknown): p is ModelPrice {
  if (!p || typeof p !== 'object') return false;
  const o = p as Record<string, unknown>;
  return (
    typeof o.input === 'number' && Number.isFinite(o.input) && o.input >= 0 &&
    typeof o.output === 'number' && Number.isFinite(o.output) && o.output >= 0 &&
    typeof o.cacheRead === 'number' && Number.isFinite(o.cacheRead) && o.cacheRead >= 0 &&
    typeof o.cacheWrite === 'number' && Number.isFinite(o.cacheWrite) && o.cacheWrite >= 0
  );
}

function getOwnOverride(overrides: Readonly<Record<string, ModelPrice>>, key: string): ModelPrice | undefined {
  if (!key || !Object.prototype.hasOwnProperty.call(overrides, key)) return undefined;
  const val = overrides[key];
  return isValidPrice(val) ? val : undefined;
}

export function lookupModelPrice(
  rawModel: string,
  overrides?: Readonly<Record<string, ModelPrice>>,
): PriceLookupResult {
  const raw = rawModel.trim().toLowerCase();
  const normalized = normalizeModelSlug(rawModel);
  if (!normalized || normalized === '<synthetic>' || normalized === 'unknown') {
    return { price: null, matchKind: 'unpriced', normalizedModel: normalized };
  }

  if (overrides) {
    const direct = getOwnOverride(overrides, rawModel) ?? getOwnOverride(overrides, raw) ?? getOwnOverride(overrides, normalized);
    if (direct) {
      return { price: direct, matchKind: 'override', normalizedModel: normalized };
    }
  }

  const exact = EXACT_PRICES.get(normalized);
  if (exact && isValidPrice(exact)) {
    return { price: exact, matchKind: 'exact', normalizedModel: normalized };
  }

  const mDate = DATE_SUFFIX_RE.exec(normalized);
  if (mDate && isValidCalendarDate(Number(mDate[1]), Number(mDate[2]), Number(mDate[3]))) {
    const dateless = normalized.slice(0, mDate.index);
    const datelessExact = EXACT_PRICES.get(dateless);
    if (datelessExact && isValidPrice(datelessExact)) {
      return { price: datelessExact, matchKind: 'alias', normalizedModel: dateless };
    }
  }

  if (hasValidSuffixDate(normalized)) {
    for (const [re, price] of EXPLICIT_ALIASES) {
      if (re.test(normalized) && isValidPrice(price)) {
        return { price, matchKind: 'alias', normalizedModel: normalized };
      }
    }
  }

  return { price: null, matchKind: 'unpriced', normalizedModel: normalized };
}

/**
 * Computes API-equivalent cost estimate for a single model's token counts.
 * `unallocated` tokens (from coarse historical partial summaries without input/output/cache split)
 * are strictly excluded from pricedTokens and costUsd to preserve pricing honesty.
 */
export function estimateCountsCost(
  model: string,
  c: UsageCounts,
  overrides?: Readonly<Record<string, ModelPrice>>,
): CostEstimate {
  const splitTokens = c.input + c.output + c.cacheRead + c.cacheWrite;
  const unalloc = c.unallocated ?? 0;
  const lookup = lookupModelPrice(model, overrides);
  if (!lookup.price || !isValidPrice(lookup.price) || splitTokens <= 0) {
    return {
      costUsd: null,
      pricedTokens: 0,
      unpricedTokens: splitTokens + unalloc,
      matchKind: lookup.matchKind,
    };
  }
  const p = lookup.price;
  const usd =
    (c.input * p.input +
      c.output * p.output +
      c.cacheRead * p.cacheRead +
      c.cacheWrite * p.cacheWrite) /
    1_000_000;
  if (!Number.isFinite(usd)) {
    return {
      costUsd: null,
      pricedTokens: 0,
      unpricedTokens: splitTokens + unalloc,
      matchKind: 'unpriced',
    };
  }
  return {
    costUsd: usd,
    pricedTokens: splitTokens,
    unpricedTokens: unalloc,
    matchKind: lookup.matchKind,
  };
}

export function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '—';
  if (usd === 0) return '$0.00';
  if (usd < 0.01) return '<$0.01';
  if (usd < 100) return `$${usd.toFixed(2)}`;
  if (usd < 10_000) return `$${Math.round(usd).toLocaleString('en-US')}`;
  return `$${(usd / 1000).toFixed(1)}K`;
}
