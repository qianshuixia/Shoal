import type { AgentKind, CliToolInfo } from '../../shared/protocol.ts';
import { agentLabel } from '../../shared/protocol.ts';
import claudeUrl from './icons/claude-color.svg?url';
import codexUrl from './icons/codex-color.svg?url';
import agyUrl from './icons/antigravity-color.svg?url';
import piUrl from './icons/pi-color.svg?url';
import geminiUrl from './icons/gemini-color.svg?url';
import kimiUrl from './icons/kimi-color.svg?url';
import qwenUrl from './icons/qwen-color.svg?url';
import copilotUrl from './icons/copilot-color.svg?url';
import ampUrl from './icons/amp-color.svg?url';

// Brand-colored marks from lobehub/lobe-icons (@lobehub/icons-static-svg 1.102.0, MIT).
// Loaded as images so each one keeps its own gradient and filter ids.
// The task color is shown separately (.task-swatch), not on the icon.
const COLOR: Partial<Record<AgentKind, string>> = {
  claude: claudeUrl,
  codex: codexUrl,
  agy: agyUrl,
  pi: piUrl,
  gemini: geminiUrl,
  kimi: kimiUrl,
  qwen: qwenUrl,
  copilot: copilotUrl,
  amp: ampUrl,
};

const SHORT_LABELS: Record<string, string> = {
  agy: 'Agy',
  codex: 'Codex',
  claude: 'Claude',
  pi: 'Pi',
  gemini: 'Gemini',
  kimi: 'Kimi',
  qwen: 'Qwen',
  copilot: 'Copilot',
  'cursor-agent': 'Cursor',
  droid: 'Droid',
  opencode: 'OpenCode',
  aider: 'Aider',
  amp: 'Amp',
  cline: 'Cline',
  goose: 'Goose',
};

export function agentShortLabel(agent: AgentKind, cliTools?: readonly Pick<CliToolInfo, 'id' | 'label'>[]): string {
  return SHORT_LABELS[agent] ?? agentLabel(agent, cliTools);
}

// Test agent: a plain prompt glyph in the text color.
const FAKE = 'M3 5.5L4.4 4.1 11.3 11 4.4 17.9 3 16.5 8.5 11zM12 18h9v2h-9z';

export function AgentIcon({
  agent,
  fallbackAgent,
  className = 'agent-icon',
}: {
  agent: AgentKind;
  fallbackAgent?: AgentKind;
  className?: string;
}) {
  const url = COLOR[agent] ?? (fallbackAgent ? COLOR[fallbackAgent] : undefined);
  if (url) return <img className={className} data-testid="agent-icon" data-agent={agent} src={url} alt="" draggable={false} />;
  return (
    <svg className={className} data-testid="agent-icon" data-agent={agent} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d={FAKE} />
    </svg>
  );
}
