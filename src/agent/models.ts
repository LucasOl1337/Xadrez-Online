export type AgentReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export type AgentModelProfile = {
  id: string;
  label: string;
  route: string;
  available: boolean;
  speed: 'fast' | 'balanced' | 'slow';
  /** Requested reasoning effort when the provider supports it. */
  effort: AgentReasoningEffort;
  note?: string;
};

/**
 * Arena profiles. Routes must exist on the production 9Router (/v1/models).
 * `available: false` only for known-broken credentials, not for missing catalog rows.
 */
export const AGENT_MODEL_PROFILES: AgentModelProfile[] = [
  // —— OpenAI via CX (Codex/ChatGPT path through 9Router) ——
  { id: 'gpt-5-4-mini', label: 'GPT 5.4 Mini', route: 'cx/gpt-5.4-mini', available: true, speed: 'fast', effort: 'low' },
  { id: 'gpt-5-4-mini-xhigh', label: 'GPT 5.4 Mini xhigh', route: 'cx/gpt-5.4-mini-xhigh', available: true, speed: 'slow', effort: 'xhigh' },
  { id: 'gpt-5-4', label: 'GPT 5.4', route: 'cx/gpt-5.4', available: true, speed: 'balanced', effort: 'medium' },

  { id: 'gpt-5-5', label: 'GPT 5.5', route: 'cx/gpt-5.5', available: true, speed: 'balanced', effort: 'medium' },
  { id: 'gpt-5-5-high', label: 'GPT 5.5 High', route: 'cx/gpt-5.5-high', available: true, speed: 'slow', effort: 'high' },
  { id: 'gpt-5-5-xhigh', label: 'GPT 5.5 xhigh', route: 'cx/gpt-5.5-xhigh', available: true, speed: 'slow', effort: 'xhigh' },

  { id: 'gpt-5-6-sol', label: 'GPT 5.6 Sol', route: 'cx/gpt-5.6-sol', available: true, speed: 'fast', effort: 'low' },
  { id: 'gpt-5-6-luna', label: 'GPT 5.6 Luna', route: 'cx/gpt-5.6-luna', available: true, speed: 'balanced', effort: 'medium' },
  { id: 'gpt-5-6-terra', label: 'GPT 5.6 Terra', route: 'cx/gpt-5.6-terra', available: true, speed: 'balanced', effort: 'medium' },

  // Codex family — 9Router returns 400 on ChatGPT-linked Codex accounts:
  // "model is not supported when using Codex with a ChatGPT account".
  {
    id: 'gpt-5-3-codex',
    label: 'GPT 5.3 Codex',
    route: 'cx/gpt-5.3-codex',
    available: false,
    speed: 'balanced',
    effort: 'medium',
    note: '9Router: Codex via conta ChatGPT não suporta este modelo. Use GPT 5.4/5.5/5.6.',
  },
  {
    id: 'gpt-5-3-codex-high',
    label: 'GPT 5.3 Codex High',
    route: 'cx/gpt-5.3-codex-high',
    available: false,
    speed: 'slow',
    effort: 'high',
    note: '9Router: Codex via conta ChatGPT não suporta este modelo.',
  },
  {
    id: 'gpt-5-3-codex-xhigh',
    label: 'GPT 5.3 Codex xhigh',
    route: 'cx/gpt-5.3-codex-xhigh',
    available: false,
    speed: 'slow',
    effort: 'xhigh',
    note: '9Router: Codex via conta ChatGPT não suporta este modelo.',
  },
  {
    id: 'gpt-5-3-codex-spark',
    label: 'GPT 5.3 Codex Spark',
    route: 'cx/gpt-5.3-codex-spark',
    available: false,
    speed: 'fast',
    effort: 'low',
    note: '9Router: Codex via conta ChatGPT não suporta este modelo.',
  },

  // —— Grok (production 9Router / gcli) ——
  { id: 'grok-4-5-low', label: 'Grok 4.5 Low', route: 'gcli/grok-4.5-low', available: true, speed: 'fast', effort: 'low' },
  { id: 'grok-4-5', label: 'Grok 4.5', route: 'gcli/grok-4.5', available: true, speed: 'balanced', effort: 'medium' },
  { id: 'grok-4-5-high', label: 'Grok 4.5 High', route: 'gcli/grok-4.5-high', available: true, speed: 'slow', effort: 'high' },

  // —— Claude (re-enable when VM credentials are healthy) ——
  {
    id: 'claude-fable-5',
    label: 'Claude Fable 5',
    route: 'cc/claude-fable-5',
    available: false,
    speed: 'fast',
    effort: 'low',
    note: 'Credencial Claude da VM precisa ser reconectada.',
  },
  {
    id: 'claude-sonnet-5',
    label: 'Claude Sonnet 5',
    route: 'cc/claude-sonnet-5',
    available: false,
    speed: 'balanced',
    effort: 'medium',
    note: 'Credencial Claude da VM precisa ser reconectada.',
  },
  {
    id: 'claude-opus-4-8-high',
    label: 'Claude Opus 4.8 Alto',
    route: 'cc/claude-opus-4-8(max)',
    available: false,
    speed: 'slow',
    effort: 'high',
    note: 'Credencial Claude da VM precisa ser reconectada.',
  },
];

export const AGENT_MODEL_ROUTES = [...new Set(AGENT_MODEL_PROFILES.map((profile) => profile.route))];

export function getAgentModelProfile(id: string) {
  return AGENT_MODEL_PROFILES.find((profile) => profile.id === id);
}

export function timeoutMsForProfile(profile: Pick<AgentModelProfile, 'speed' | 'effort'>) {
  if (profile.speed === 'slow' || profile.effort === 'xhigh') return 55_000;
  if (profile.speed === 'balanced' || profile.effort === 'high') return 40_000;
  return 28_000;
}
