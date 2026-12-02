import { parseSlashCommand } from '../../../shared/protocol.ts';
import type { SlashCommandItem } from '../../../shared/protocol.ts';

/**
 * Extracts the active slash command query while the user is typing a command token
 * at the start of a single-line composer input (e.g. "/" -> "", "/co" -> "co").
 * Returns null once the user types whitespace (arguments) or newlines.
 */
export function extractSlashQuery(input: string): string | null {
  if (!input.startsWith('/') || input.includes('\n') || input.includes('\r')) return null;
  const rest = input.slice(1);
  if (/\s/.test(rest)) return null;
  return rest;
}

export function filterSlashCommands(commands: readonly SlashCommandItem[], query: string): SlashCommandItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...commands];

  const ranked: Array<{ item: SlashCommandItem; rank: number; idx: number }> = [];
  for (let i = 0; i < commands.length; i++) {
    const item = commands[i];
    const name = item.name.toLowerCase();
    const desc = item.description.toLowerCase();
    let rank = -1;
    if (name === q) rank = 0;
    else if (name.startsWith(q)) rank = 1;
    else if (name.includes(q)) rank = 2;
    else if (desc.includes(q)) rank = 3;
    if (rank >= 0) ranked.push({ item, rank, idx: i });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.idx - b.idx);
  return ranked.map((r) => r.item);
}

/**
 * Whether pressing Enter on a highlighted menu item should fill `/<name> ` for arguments
 * instead of immediately submitting an empty command.
 */
export function shouldAutoFillArgsOnEnter(item: SlashCommandItem): boolean {
  return item.behavior === 'chat' && Boolean(item.argHint?.trim().startsWith('<'));
}

export interface ResolvedSlashExecution {
  mode: 'chat' | 'control' | 'terminal';
  command: string;
  item?: SlashCommandItem;
}

/**
 * Resolves how a submitted composer text should be executed when it is a single-line slash command.
 * Returns null for regular messages or multi-line input.
 */
export function resolveSlashExecution(
  input: string,
  commands: readonly SlashCommandItem[],
): ResolvedSlashExecution | null {
  const parsed = parseSlashCommand(input);
  if (!parsed) return null;
  const key = parsed.name.toLowerCase();
  const item = commands.find((c) => c.name.toLowerCase() === key);
  if (!item) {
    return { mode: 'chat', command: parsed.raw };
  }
  if (item.behavior === 'terminal') {
    // Interactive TUI pickers (e.g. /model, /permissions, /mcp) need terminal view when called without args;
    // when the user explicitly supplies arguments (e.g. "/model sonnet"), send directly without forcing a view switch.
    return {
      mode: parsed.args ? 'control' : 'terminal',
      command: parsed.raw,
      item,
    };
  }
  if (item.behavior === 'control') {
    return { mode: 'control', command: parsed.raw, item };
  }
  return { mode: 'chat', command: parsed.raw, item };
}
