import { Chess } from 'chess.js';

export type AgentColor = 'white' | 'black';

// Free-form model text only — ChessCam must not invent multi-field "thoughts".
export type AgentPrivateInsight = string;

export type AgentGlobalMessage = {
  color: AgentColor;
  ply: number;
  message: string;
};

export type AgentTurnInput = {
  color: AgentColor;
  ply: number;
  fen: string;
  legalMoves: string[];
  history: string[];
  privateMemory?: string;
  globalChat?: AgentGlobalMessage[];
};

export type AgentTurnOutput = {
  move: string;
  private: AgentPrivateInsight;
  global: string;
  inputChars: number;
  outputChars: number;
  inputTokens: number;
  outputTokens: number;
};

export type AgentReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

type GatewayConfig = {
  baseUrl: string;
  apiKey: string;
  route: string;
  timeoutMs?: number;
  /** Best-effort; ignored by providers that do not support reasoning controls. */
  effort?: AgentReasoningEffort;
};

type StreamedAgentTurn = {
  move: string;
  private: string;
  global: string;
  outputChars: number;
  inputTokens: number;
  outputTokens: number;
};

const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
/** Keep context flat across a long game — growth here is what freezes mid-match. */
const MAX_MEMORY_CONTEXT_CHARS = 360;
const MAX_CHAT_CONTEXT_CHARS = 160;
const MAX_HISTORY_MOVES = 4;
// The protocol constrains only the legal move; the text fields remain free-form and optional.
export const AGENT_MAX_OUTPUT_TOKENS = 512;
export const AGENT_TIMEOUT_MS = 45_000;
export const AGENT_MAX_CANDIDATES_FAST = 16;
export const AGENT_MAX_CANDIDATES_BALANCED = 12;
export const AGENT_MAX_CANDIDATES_SLOW = 10;
/**
 * Inspira voz de jogador humano. Nada é checklist obrigatório:
 * o modelo escolhe se fala, o quanto fala e como fala.
 */
export const SYSTEM_PROMPT = [
  'Você é um jogador de xadrez real numa partida ao vivo no ChessCam.',
  'Chame play_move uma vez com o lance UCI escolhido entre os lances legais oferecidos.',
  '',
  'Mensagens (privateMessage e globalMessage) são opcionais e 100% livres: idioma, tom, humor, tamanho e estrutura são sua escolha. O ChessCam mostra o texto como você escrever — sem template, sem campos fixos, sem frases obrigatórias.',
  '',
  'Quando decidir escrever, fale como pessoa para pessoas: interativo, curioso e didático. Ajude o humano a entender o seu pensamento de xadrez.',
  'Inspirações (use o que fizer sentido neste lance; ignore o resto):',
  '- por que este lance agora (ideia, ameaça, defesa, tempo, espaço, estrutura de peões);',
  '- o que você imagina que o adversário quer e como responde a isso;',
  '- plano de curto e médio prazo, ou o risco que está aceitando;',
  '- uma mini-lição ou curiosidade de xadrez ligada à posição (abertura, tema tático, princípio clássico);',
  '- voz de mesa de clube: natural, confiante ou em dúvida — sem parecer relatório robótico nem lista de tópicos.',
  '',
  'privateMessage = diário íntimo do seu raciocínio (só você e a plateia leem).',
  'globalMessage = fala curta voltada ao adversário ou à plateia (provocação leve, elogio, comentário de mesa).',
  'Silêncio também é válido: se preferir só jogar, deixe as mensagens vazias.',
  'Nunca invente lances ilegais. Nunca preencha formulários. Seja você.',
].join('\n');

export function candidateLimitForSpeed(speed: 'fast' | 'balanced' | 'slow' = 'fast') {
  if (speed === 'slow') return AGENT_MAX_CANDIDATES_SLOW;
  if (speed === 'balanced') return AGENT_MAX_CANDIDATES_BALANCED;
  return AGENT_MAX_CANDIDATES_FAST;
}

/** Neutral live-game commentator — free text, no tool/move required. */
export async function askChessCommentator(
  config: GatewayConfig,
  input: { fen: string; lastMove?: string; history?: string[]; ply?: number },
): Promise<{ text: string; latencyMs: number }> {
  if (!config.baseUrl || !config.apiKey) throw new Error('9Router não configurado');
  const history = (input.history ?? []).slice(-8).join(' ');
  const user = [
    `Comente de forma neutra e humana esta partida ao vivo.`,
    `FEN: ${input.fen}`,
    input.lastMove ? `Último lance: ${input.lastMove}` : '',
    history ? `Histórico recente: ${history}` : '',
    input.ply ? `Ply: ${input.ply}` : '',
    'Responda em 1–3 frases curtas (pt-BR). Sem lista, sem JSON. Pode ensinar um pouco e ler planos de ambos os lados.',
  ].filter(Boolean).join('\n');

  const started = Date.now();
  const response = await fetch(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(config.timeoutMs ?? 35_000),
    body: JSON.stringify({
      model: config.route,
      stream: false,
      temperature: 0.9,
      max_tokens: 220,
      max_output_tokens: 220,
      messages: [
        {
          role: 'system',
          content: [
            'Você é o comentarista neutro do ChessCam numa partida humana ao vivo.',
            'Não joga. Não toma partido. Fala como narrador de mesa de clube: claro, curioso, didático.',
            'Idioma: português do Brasil. Sem markdown pesado.',
          ].join(' '),
        },
        { role: 'user', content: user },
      ],
    }),
  });

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 180);
    throw new Error(`9Router HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = (payload.choices?.[0]?.message?.content ?? '').trim();
  if (!text) throw new Error('Comentarista não retornou texto.');
  return { text, latencyMs: Date.now() - started };
}

export async function askChessAgent(config: GatewayConfig, input: AgentTurnInput): Promise<AgentTurnOutput> {
  const legalMoves = input.legalMoves.length
    ? input.legalMoves
    : shortlistAgentMoves(input.fen, AGENT_MAX_CANDIDATES_FAST);
  const turnInput = { ...input, legalMoves };
  const userPrompt = buildTurnPrompt(turnInput);
  if (!config.baseUrl || !config.apiKey) throw new Error('9Router não configurado');

  const effort: AgentReasoningEffort = config.effort ?? 'low';
  const requestSessionId = crypto.randomUUID();
  const body = JSON.stringify({
    model: config.route,
    prompt_cache_key: requestSessionId,
    stream: true,
    // Higher temperature: richer voice; tool enum still anchors the legal move.
    temperature: effort === 'low' ? 0.85 : 1.0,
    max_tokens: AGENT_MAX_OUTPUT_TOKENS,
    max_output_tokens: AGENT_MAX_OUTPUT_TOKENS,
    // Best-effort for reasoning models; ignored when unsupported.
    reasoning_effort: effort,
    reasoning: { effort },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ],
    tools: [{
      type: 'function',
      function: {
        name: 'play_move',
        description: 'Joga o lance e, se quiser, comenta como um humano na mesa.',
        parameters: {
          type: 'object',
          properties: {
            move: {
              type: 'string',
              enum: legalMoves,
              description: 'Lance legal em UCI (obrigatório).',
            },
            privateMessage: {
              type: 'string',
              description:
                'Opcional. Diário livre do seu raciocínio: por que o lance, plano, leitura do adversário, ideia de xadrez ou curiosidade. Tom humano e criativo; sem checklist.',
            },
            globalMessage: {
              type: 'string',
              description:
                'Opcional. Fala curta e viva para o adversário/plateia — natural, sem relatório.',
            },
          },
          required: ['move'],
          additionalProperties: false,
        },
      },
    }],
    tool_choice: { type: 'function', function: { name: 'play_move' } },
  });

  const response = await fetch(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'X-Session-ID': requestSessionId,
    },
    signal: AbortSignal.timeout(config.timeoutMs ?? AGENT_TIMEOUT_MS),
    body,
  });

  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.text()).slice(0, 240).replace(/\s+/g, ' ');
    } catch {
      detail = '';
    }
    throw new Error(`9Router HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  const streamed = await readAgentTurnStream(response, legalMoves);
  if (!streamed.move) throw new Error('O modelo não retornou um lance legal.');

  return {
    move: streamed.move,
    private: streamed.private,
    global: streamed.global,
    inputChars: SYSTEM_PROMPT.length + userPrompt.length,
    outputChars: streamed.outputChars,
    inputTokens: streamed.inputTokens,
    outputTokens: streamed.outputTokens,
  };
}

/** Legal shortlist move when the LLM times out/busy — keeps auto-play alive. */
export function buildFallbackTurn(input: AgentTurnInput, preferredMove?: string): AgentTurnOutput {
  const legalMoves = input.legalMoves.length
    ? input.legalMoves
    : shortlistAgentMoves(input.fen, AGENT_MAX_CANDIDATES_FAST);
  const move = preferredMove && legalMoves.includes(preferredMove)
    ? preferredMove
    : legalMoves[0] ?? shortlistAgentMoves(input.fen, 1)[0] ?? '';
  if (!move) throw new Error('Não há lances legais para fallback.');
  return {
    move,
    // A technical fallback must never impersonate the selected model.
    private: '',
    global: '',
    inputChars: 0,
    outputChars: move.length,
    inputTokens: 0,
    outputTokens: 0,
  };
}

export function isAgentTimeoutError(error: unknown) {
  if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) return true;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|aborted|AbortError|TimeoutError|The operation was aborted/i.test(message);
}

/** Auth / hard config failures must not become silent "model" moves. */
export function isAgentAuthError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /HTTP (?:401|403)|invalid or expired credentials|bad-credentials|No active credentials|AuthError|unauthenticated|não configurado/i.test(message);
}

/** Provider rejected the model id / account combo (not a transient blip). */
export function isAgentUnsupportedModelError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /not supported when using|model is not supported|model_not_found|does not exist|HTTP 400/i.test(message);
}

/** Human-readable reason for hard failures (UI banner). */
export function describeAgentHardFailure(error: unknown, modelLabel: string) {
  const message = error instanceof Error ? error.message : String(error);
  if (isAgentAuthError(error)) {
    return `Modelo ${modelLabel} sem credencial válida no 9Router. Reconecte o provedor ou troque o modelo.`;
  }
  if (/not supported when using Codex with a ChatGPT account/i.test(message)) {
    return `${modelLabel} não é suportado na conta Codex/ChatGPT do 9Router. Troque para GPT 5.4, 5.5 ou 5.6.`;
  }
  if (isAgentUnsupportedModelError(error)) {
    return `${modelLabel} foi rejeitado pelo 9Router (modelo/conta incompatível). Escolha outro perfil.`;
  }
  const clipped = message.replace(/\s+/g, ' ').trim().slice(0, 180);
  return clipped
    ? `${modelLabel} falhou: ${clipped}`
    : `O agente ${modelLabel} não respondeu com um lance legal. Tente outro modelo.`;
}

/** Transient pressure where a shortlist contingency keeps auto-play alive. */
export function isAgentTransientError(error: unknown) {
  if (isAgentTimeoutError(error)) return true;
  if (isAgentAuthError(error) || isAgentUnsupportedModelError(error)) return false;
  const message = error instanceof Error ? error.message : String(error);
  if (/HTTP (?:404)/i.test(message)) return false;
  return /HTTP (?:429|500|502|503|504)|fetch failed|network|ECONNRESET|ETIMEDOUT|socket/i.test(message)
    || /não retornou um lance legal/i.test(message);
}

export function buildTurnPrompt(input: AgentTurnInput) {
  const history = input.history
    .slice(-MAX_HISTORY_MOVES)
    .map((move) => cleanContext(move, 16))
    .filter(Boolean)
    .join(' ');
  const memory = cleanContext(input.privateMemory ?? '', MAX_MEMORY_CONTEXT_CHARS);
  const latestChat = input.globalChat?.at(-1);
  const chat = latestChat
    ? `${latestChat.color === 'white' ? 'Brancas' : 'Pretas'}: ${cleanContext(latestChat.message, MAX_CHAT_CONTEXT_CHARS)}`
    : '';

  return [
    `Cor: ${input.color === 'white' ? 'brancas' : 'pretas'}; ply ${input.ply}`,
    `FEN: ${input.fen}`,
    `Lances legais (UCI): ${input.legalMoves.join(',')}`,
    history ? `Últimos lances: ${history}` : '',
    memory ? `Seu pensamento anterior: ${memory}` : '',
    chat ? `Última fala na mesa: ${chat}` : '',
    'Jogue o melhor lance e, se quiser, comente com voz de jogador humano (ideia, adversário, porquê).',
  ].filter(Boolean).join('\n');
}

export function shortlistAgentMoves(fen: string, maxCandidates = 12) {
  const game = new Chess(fen);
  return game.moves({ verbose: true })
    .map((move) => {
      const uci = `${move.from}${move.to}${move.promotion ?? ''}`;
      let score = 0;
      if (move.san.includes('#')) score += 10_000;
      else if (move.san.includes('+')) score += 800;
      if (move.captured) score += 500 + pieceValue(move.captured) * 80 - pieceValue(move.piece) * 8;
      if (move.promotion) score += 700;
      if (move.isKingsideCastle() || move.isQueensideCastle()) score += 360;
      if (['d4', 'e4', 'd5', 'e5'].includes(move.to)) score += 140;
      if ((move.piece === 'n' || move.piece === 'b') && ['1', '8'].includes(move.from[1])) score += 110;
      return { uci, score };
    })
    .sort((left, right) => right.score - left.score || left.uci.localeCompare(right.uci))
    .slice(0, maxCandidates)
    .map(({ uci }) => uci);
}

export function parseAgentTurn(content: string, legalMoves: string[]) {
  const parsed = parseJsonObject(content);
  const rawMove = typeof parsed?.move === 'string'
    ? parsed.move
    : typeof parsed?.m === 'string'
      ? parsed.m
      : content.match(/[a-h][1-8][a-h][1-8][qrbn]?/i)?.[0] ?? '';
  const candidate = rawMove.toLowerCase().replace(/[^a-h1-8qrbn]/g, '');
  const move = UCI_RE.test(candidate) && legalMoves.includes(candidate) ? candidate : '';

  const privateMessage = readString(parsed, ['privateMessage', 'private_message', 'message', 'commentary']);
  const globalMessage = readString(parsed, ['globalMessage', 'global_message', 'global']);
  const freeContent = !parsed && move ? content.replace(new RegExp(move, 'i'), '').trim() : '';

  return {
    move,
    private: preserveModelText(privateMessage || freeContent),
    global: preserveModelText(globalMessage),
  };
}

export function compactPrivateMemory(insight: AgentPrivateInsight) {
  return cleanContext(insight, MAX_MEMORY_CONTEXT_CHARS);
}

function pieceValue(code: string) {
  return ({ p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 } as Record<string, number>)[code] ?? 0;
}

async function readAgentTurnStream(response: Response, legalMoves: string[]): Promise<StreamedAgentTurn> {
  if (!response.body) return { move: '', private: '', global: '', outputChars: 0, inputTokens: 0, outputTokens: 0 };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let argumentsBuffer = '';
  let contentBuffer = '';
  let inputTokens = 0;
  let outputTokens = 0;

  function consumeLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:') || trimmed === 'data: [DONE]') return;
    try {
      const event = JSON.parse(trimmed.slice(5).trim()) as {
        choices?: Array<{ delta?: { content?: unknown; tool_calls?: Array<{ function?: { arguments?: unknown } }> } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number };
      };
      const delta = event.choices?.[0]?.delta;
      if (typeof delta?.content === 'string') contentBuffer += delta.content;
      for (const call of delta?.tool_calls ?? []) {
        if (typeof call.function?.arguments === 'string') argumentsBuffer += call.function.arguments;
      }
      inputTokens = event.usage?.prompt_tokens ?? event.usage?.input_tokens ?? inputTokens;
      outputTokens = event.usage?.completion_tokens ?? event.usage?.output_tokens ?? outputTokens;
    } catch {
      // Partial SSE chunks complete on later lines.
    }
  }

  function parsedIfReady() {
    if (!argumentsBuffer.includes('}')) return null;
    const parsed = parseAgentTurn(argumentsBuffer, legalMoves);
    return parsed.move ? parsed : null;
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      // Drain every complete line in this chunk (including usage) before deciding to cancel.
      for (const line of lines) consumeLine(line);
      const early = parsedIfReady();
      if (early) {
        await reader.cancel('move selected');
        return {
          ...early,
          outputChars: argumentsBuffer.length + contentBuffer.length,
          inputTokens,
          outputTokens,
        };
      }
    }
    buffer += decoder.decode();
    if (buffer) consumeLine(buffer);
  } finally {
    reader.releaseLock();
  }

  const parsed = parseAgentTurn(argumentsBuffer || contentBuffer, legalMoves);
  return {
    ...parsed,
    outputChars: argumentsBuffer.length + contentBuffer.length,
    inputTokens,
    outputTokens,
  };
}

function parseJsonObject(content: string): Record<string, unknown> | null {
  const unfenced = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const candidates = [unfenced];
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(unfenced.slice(start, end + 1));

  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // Tool args may arrive wrapped in prose; UCI fallback still applies.
    }
  }
  return null;
}

function readString(source: Record<string, unknown> | null, keys: string[]) {
  if (!source) return '';
  for (const key of keys) {
    if (typeof source[key] === 'string') return source[key] as string;
  }
  return '';
}

function preserveModelText(value: string) {
  return value.split(String.fromCharCode(0)).join('');
}

function cleanContext(value: string, maxLength: number) {
  return value.replace(/[\r\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, maxLength);
}
