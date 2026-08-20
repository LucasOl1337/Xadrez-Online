import { Chess } from 'chess.js';
import {
  askChessAgent,
  askChessCommentator,
  buildFallbackTurn,
  candidateLimitForSpeed,
  compactPrivateMemory,
  describeAgentHardFailure,
  isAgentAuthError,
  isAgentTimeoutError,
  isAgentTransientError,
  isAgentUnsupportedModelError,
  shortlistAgentMoves,
  type AgentGlobalMessage,
} from '../../src/agent/agentGateway';
import { AGENT_MODEL_PROFILES, getAgentModelProfile, timeoutMsForProfile } from '../../src/agent/models';

export interface Env {
  ASSETS: Fetcher;
  CHESSCAM_HUB: DurableObjectNamespace<ChessCamHub>;
  NINE_ROUTER_API_KEY: string;
  NINE_ROUTER_BASE_URL: string;
}

type PlayerColor = 'white' | 'black';

type TimeControl = {
  minutes?: number;
  increment?: number;
};

type ClientState = {
  /** Connection id (changes on every WebSocket). */
  id: string;
  /** Stable player identity (survives F5 / reconnect). */
  playerId: string;
  ws: WebSocket;
  roomCode?: string;
  color?: PlayerColor;
  connected: boolean;
  disconnectedAt?: number;
};

type RoomState = {
  code: string;
  game: Chess;
  /** Keyed by playerId (stable), not connection id. */
  players: Map<string, ClientState>;
  createdAt: number;
  whiteTime: number;
  blackTime: number;
  increment: number;
  lastMoveTimestamp: number;
  history: Array<{ from: string; to: string; promotion?: string; san?: string }>;
  /** Grace timers for soft disconnect (F5 / network blip). */
  purgeTimers: Map<string, ReturnType<typeof setTimeout>>;
};

type ClientMessage = {
  type: string;
  playerId?: string;
  roomCode?: string;
  move?: { from?: string; to?: string; promotion?: string };
  payload?: unknown;
  timeControl?: TimeControl;
};

const RECONNECT_GRACE_MS = 90_000;

const START_FEN = new Chess().fen();
const ROOM_CODE_RE = /[^A-Z0-9]/g;
const AGENT_MINUTE_LIMIT = 40;
const AGENT_HOUR_LIMIT = 360;

type AgentRateWindow = {
  minuteStartedAt: number;
  minuteCount: number;
  hourStartedAt: number;
  hourCount: number;
};

type AgentMoveBody = {
  fen?: unknown;
  profileId?: unknown;
  color?: unknown;
  ply?: unknown;
  history?: unknown;
  privateMemory?: unknown;
  globalChat?: unknown;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected a WebSocket upgrade.', { status: 426 });
      }

      const id = env.CHESSCAM_HUB.idFromName('global-matchmaking-v1');
      return env.CHESSCAM_HUB.get(id).fetch(request);
    }

    if (url.pathname === '/api/health') {
      return Response.json({ ok: true, service: 'chesscam-worker' });
    }

    if (url.pathname === '/api/agent-upstream') {
      // Diagnostic: which 9Router instance the Arena actually calls (host only — never the full key).
      const baseUrl = (env.NINE_ROUTER_BASE_URL || '').replace(/\/$/, '');
      const apiKey = env.NINE_ROUTER_API_KEY || '';
      let host = '';
      let protocol = '';
      try {
        const parsed = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`);
        host = parsed.host;
        protocol = parsed.protocol.replace(':', '');
      } catch {
        host = baseUrl ? '(unparseable)' : '(missing)';
      }
      const keyFingerprint = apiKey
        ? `${apiKey.slice(0, 8)}…${apiKey.slice(-4)} (len=${apiKey.length})`
        : '(missing)';

      if (!baseUrl || !apiKey) {
        return Response.json({
          ok: false,
          service: 'chesscam-worker',
          host,
          protocol,
          keyFingerprint,
          error: 'NINE_ROUTER_BASE_URL ou NINE_ROUTER_API_KEY ausente no Worker.',
        }, { status: 503 });
      }

      const probeModel = url.searchParams.get('probe') === '1';
      const modelsUrl = `${baseUrl}/models`;
      let modelsStatus = 0;
      let modelsCount = 0;
      let modelsError = '';
      let sampleIds: string[] = [];
      try {
        const modelsRes = await fetch(modelsUrl, {
          headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(12_000),
        });
        modelsStatus = modelsRes.status;
        if (modelsRes.ok) {
          const payload = await modelsRes.json() as { data?: Array<{ id?: string }> };
          const ids = (payload.data ?? []).map((item) => item.id).filter((id): id is string => Boolean(id));
          modelsCount = ids.length;
          sampleIds = ids.filter((id) => /gpt-5\.4-mini|gpt-5\.6-sol|grok-4\.5|gpt-5\.5/i.test(id)).slice(0, 12);
        } else {
          modelsError = (await modelsRes.text()).slice(0, 200);
        }
      } catch (error) {
        modelsError = error instanceof Error ? error.message : String(error);
      }

      let probe: Record<string, unknown> | undefined;
      if (probeModel) {
        const started = Date.now();
        try {
          const chatRes = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            signal: AbortSignal.timeout(45_000),
            body: JSON.stringify({
              model: 'cx/gpt-5.4-mini',
              stream: false,
              max_tokens: 16,
              temperature: 0,
              messages: [{ role: 'user', content: 'Reply with exactly: CHESSCAM-PROBE-OK' }],
            }),
          });
          const text = await chatRes.text();
          probe = {
            status: chatRes.status,
            latencyMs: Date.now() - started,
            bodyPreview: text.slice(0, 280),
          };
        } catch (error) {
          probe = {
            status: 0,
            latencyMs: Date.now() - started,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }

      return Response.json({
        ok: modelsStatus === 200,
        service: 'chesscam-worker',
        host,
        protocol,
        baseUrlPath: (() => {
          try {
            return new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`).pathname;
          } catch {
            return '';
          }
        })(),
        keyFingerprint,
        modelsStatus,
        modelsCount,
        modelsError: modelsError || undefined,
        sampleIds,
        expectedDashboardHint:
          'Arena calls ONLY this host. If your 9Router Usage page is another IP/host or another API key, those requests will not appear there.',
        probe,
      });
    }

    if (url.pathname === '/api/realtime-health') {
      const id = env.CHESSCAM_HUB.idFromName('global-matchmaking-v1');
      return env.CHESSCAM_HUB.get(id).fetch(request);
    }

    if (url.pathname === '/api/agent-models') {
      return Response.json({
        ok: true,
        profiles: AGENT_MODEL_PROFILES.map(({ id, label, route, available, speed, effort, note }) => ({
          id, label, route, available, speed, effort, note,
        })),
      });
    }

    if (url.pathname === '/api/agent-move') {
      const id = env.CHESSCAM_HUB.idFromName('agent-arena-v3');
      const headers = new Headers(request.headers);
      headers.set('X-ChessCam-Agent-Move', '1');
      headers.set('X-ChessCam-Origin-Host', url.hostname);
      return env.CHESSCAM_HUB.get(id).fetch(new Request(request, { headers }));
    }

    if (url.pathname === '/api/agent-comment') {
      const id = env.CHESSCAM_HUB.idFromName('agent-arena-v3');
      const headers = new Headers(request.headers);
      headers.set('X-ChessCam-Agent-Comment', '1');
      return env.CHESSCAM_HUB.get(id).fetch(new Request(request, { headers }));
    }

    return env.ASSETS.fetch(request);
  },
};

export class ChessCamHub implements DurableObject {
  private clients = new Map<WebSocket, ClientState>();
  private rooms = new Map<string, RoomState>();
  private agentRateWindows = new Map<string, AgentRateWindow>();
  private agentCooldowns = new Map<string, number>();
  private activeAgentRoutes = new Set<string>();
  /** FIFO queue of client ids waiting for quick-match (not a single slot). */
  private waitingQueue: string[] = [];

  constructor(private state: DurableObjectState, private env: Env) {
    void this.state;
    void this.env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/agent-move' || request.headers.get('X-ChessCam-Agent-Move') === '1') {
      return this.handleAgentMoveRequest(request);
    }

    if (url.pathname === '/api/agent-comment' || request.headers.get('X-ChessCam-Agent-Comment') === '1') {
      return this.handleAgentCommentRequest(request);
    }

    if (url.pathname === '/api/realtime-health') {
      this.pruneWaitingQueue();
      const liveRooms = Array.from(this.rooms.values()).filter((r) => r.players.size >= 2).length;
      return Response.json({
        ok: true,
        rooms: this.rooms.size,
        liveMatches: liveRooms,
        clients: this.clients.size,
        waiting: this.waitingQueue.length > 0,
        waitingCount: this.waitingQueue.length,
      });
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('ChessCam realtime hub. Connect with WebSocket on /ws.', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.handleSocket(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleAgentMoveRequest(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return Response.json({ ok: false, error: 'Método não permitido.' }, { status: 405 });
    }

    const origin = request.headers.get('Origin');
    const expectedHost = request.headers.get('X-ChessCam-Origin-Host') || new URL(request.url).hostname;
    if (origin && new URL(origin).hostname !== expectedHost) {
      return Response.json({ ok: false, error: 'Origem não permitida.' }, { status: 403 });
    }

    const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > 16_384) {
      return Response.json({ ok: false, error: 'Requisição muito grande.' }, { status: 413 });
    }

    const clientKey = request.headers.get('CF-Connecting-IP') || 'unknown';
    const retryAfter = this.consumeAgentRateLimit(clientKey);
    if (retryAfter > 0) {
      return Response.json(
        { ok: false, error: 'Muitas jogadas em sequência. Aguarde um instante.' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } },
      );
    }

    let body: AgentMoveBody;
    try {
      body = await request.json() as AgentMoveBody;
    } catch {
      return Response.json({ ok: false, error: 'JSON inválido.' }, { status: 400 });
    }

    const fen = typeof body.fen === 'string' ? body.fen.trim() : '';
    const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
    const color = body.color === 'black' ? 'black' : body.color === 'white' ? 'white' : '';
    const ply = Math.max(1, Math.min(300, Number(body.ply) || 1));
    const history = Array.isArray(body.history)
      ? body.history.slice(-8).filter((item): item is string => typeof item === 'string').map((item) => item.slice(0, 16))
      : [];
    const privateMemory = typeof body.privateMemory === 'string' ? body.privateMemory.replace(/[\r\n\t]+/g, ' ').slice(0, 1000) : '';
    const globalChat: AgentGlobalMessage[] = Array.isArray(body.globalChat)
      ? body.globalChat.slice(-6).flatMap((item) => {
          if (!item || typeof item !== 'object') return [];
          const candidate = item as Record<string, unknown>;
          if ((candidate.color !== 'white' && candidate.color !== 'black') || typeof candidate.message !== 'string') return [];
          return [{
            color: candidate.color,
            ply: Math.max(1, Math.min(300, Number(candidate.ply) || 1)),
            message: candidate.message.replace(/[\r\n\t]+/g, ' ').slice(0, 180),
          }];
        })
      : [];
    const profile = getAgentModelProfile(profileId);

    if (!profile || !profile.available) {
      return Response.json({ ok: false, error: 'Modelo indisponível no 9Router da VM.' }, { status: 409 });
    }
    if (!fen || fen.length > 120 || !color) {
      return Response.json({ ok: false, error: 'Posição ou cor inválida.' }, { status: 400 });
    }

    const cooldownUntil = this.agentCooldowns.get(profile.route) ?? 0;
    const onCooldown = cooldownUntil > Date.now();

    let game: Chess;
    try {
      game = new Chess(fen);
    } catch {
      return Response.json({ ok: false, error: 'FEN inválido.' }, { status: 400 });
    }

    const expectedColor = game.turn() === 'w' ? 'white' : 'black';
    if (color !== expectedColor || game.isGameOver()) {
      return Response.json({ ok: false, error: 'A posição não está pronta para este agente.' }, { status: 409 });
    }

    const allLegalMoves = game.moves({ verbose: true }).map((move) => `${move.from}${move.to}${move.promotion ?? ''}`);
    if (!allLegalMoves.length) {
      return Response.json({ ok: false, error: 'Não há lances legais.' }, { status: 409 });
    }

    // Always shortlist: midgame has ~35–45 legal moves; full enum slows constrained decoding.
    const legalMoves = shortlistAgentMoves(fen, candidateLimitForSpeed(profile.speed));
    const turnInput = { color, fen, legalMoves, history, ply, privateMemory, globalChat };
    const startedAt = Date.now();

    // Soft wait if the same route is mid-flight (avoid hard AGENT_BUSY that kills the match).
    const waitDeadline = Date.now() + 4_000;
    while (this.activeAgentRoutes.has(profile.route) && Date.now() < waitDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    // If still busy or cooling down, keep the match alive with a tactical shortlist move.
    if (this.activeAgentRoutes.has(profile.route) || onCooldown) {
      const fallback = buildFallbackTurn(turnInput);
      return Response.json({
        ok: true,
        move: fallback.move,
        private: fallback.private,
        global: fallback.global,
        memory: compactPrivateMemory(fallback.private),
        inputChars: fallback.inputChars,
        outputChars: fallback.outputChars,
        inputTokens: 0,
        outputTokens: 0,
        fallback: true,
        latencyMs: Date.now() - startedAt,
        note: onCooldown ? 'cooldown-fallback' : 'busy-fallback',
      });
    }

    this.activeAgentRoutes.add(profile.route);
    try {
      const turn = await askChessAgent(
        {
          baseUrl: this.env.NINE_ROUTER_BASE_URL,
          apiKey: this.env.NINE_ROUTER_API_KEY,
          route: profile.route,
          timeoutMs: timeoutMsForProfile(profile),
          effort: profile.effort,
        },
        turnInput,
      );

      this.agentCooldowns.delete(profile.route);
      return Response.json({
        ok: true,
        move: turn.move,
        private: turn.private,
        global: turn.global,
        memory: compactPrivateMemory(turn.private),
        inputChars: turn.inputChars,
        outputChars: turn.outputChars,
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
        fallback: false,
        latencyMs: Date.now() - startedAt,
      });
    } catch (error) {
      console.error('agent-move failed', stringifyError(error));

      // Auth / unsupported model: never impersonate the selected model with a shortlist move.
      if (isAgentAuthError(error) || isAgentUnsupportedModelError(error)) {
        return Response.json(
          {
            ok: false,
            error: describeAgentHardFailure(error, profile.label),
            code: isAgentAuthError(error) ? 'AGENT_AUTH' : 'AGENT_UNSUPPORTED',
            retryable: false,
          },
          { status: isAgentAuthError(error) ? 401 : 400 },
        );
      }

      // Only transient pressure keeps the match alive via shortlist contingency.
      if (isAgentTimeoutError(error) || isAgentTransientError(error)) {
        this.agentCooldowns.set(profile.route, Date.now() + 12_000);
        try {
          const fallback = buildFallbackTurn(turnInput);
          return Response.json({
            ok: true,
            move: fallback.move,
            private: fallback.private,
            global: fallback.global,
            memory: compactPrivateMemory(fallback.private),
            inputChars: fallback.inputChars,
            outputChars: fallback.outputChars,
            inputTokens: 0,
            outputTokens: 0,
            fallback: true,
            latencyMs: Date.now() - startedAt,
            note: isAgentTimeoutError(error) ? 'timeout-fallback' : 'error-fallback',
          });
        } catch {
          /* fall through */
        }
      }

      return Response.json(
        {
          ok: false,
          error: describeAgentHardFailure(error, profile.label),
          code: 'AGENT_FAILED',
          retryable: false,
        },
        { status: 502 },
      );
    } finally {
      this.activeAgentRoutes.delete(profile.route);
    }
  }

  /** Neutral free-text commentary for live human matches (no tool call). */
  private async handleAgentCommentRequest(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return Response.json({ ok: false, error: 'Método não permitido.' }, { status: 405 });
    }

    const clientKey = `comment:${request.headers.get('CF-Connecting-IP') || 'unknown'}`;
    const retryAfter = this.consumeAgentRateLimit(clientKey);
    if (retryAfter > 0) {
      return Response.json(
        { ok: false, error: 'Muitos comentários em sequência. Aguarde um instante.' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } },
      );
    }

    let body: {
      fen?: unknown;
      profileId?: unknown;
      lastMove?: unknown;
      history?: unknown;
      ply?: unknown;
    };
    try {
      body = await request.json() as typeof body;
    } catch {
      return Response.json({ ok: false, error: 'JSON inválido.' }, { status: 400 });
    }

    const fen = typeof body.fen === 'string' ? body.fen.trim() : '';
    const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : 'gpt-5-4-mini';
    const lastMove = typeof body.lastMove === 'string' ? body.lastMove.slice(0, 32) : '';
    const history = Array.isArray(body.history)
      ? body.history.filter((item): item is string => typeof item === 'string').map((item) => item.slice(0, 16)).slice(-8)
      : [];
    const ply = Math.max(1, Math.min(300, Number(body.ply) || 1));
    const profile = getAgentModelProfile(profileId);

    if (!profile?.available) {
      return Response.json({ ok: false, error: 'Modelo indisponível no 9Router.' }, { status: 409 });
    }
    if (!fen || fen.length > 120) {
      return Response.json({ ok: false, error: 'FEN inválido.' }, { status: 400 });
    }
    try {
      // validate FEN
      void new Chess(fen);
    } catch {
      return Response.json({ ok: false, error: 'FEN inválido.' }, { status: 400 });
    }

    try {
      const result = await askChessCommentator(
        {
          baseUrl: this.env.NINE_ROUTER_BASE_URL,
          apiKey: this.env.NINE_ROUTER_API_KEY,
          route: profile.route,
          timeoutMs: 35_000,
          effort: profile.effort,
        },
        { fen, lastMove, history, ply },
      );
      return Response.json({
        ok: true,
        text: result.text,
        profileId: profile.id,
        label: profile.label,
        latencyMs: result.latencyMs,
      });
    } catch (error) {
      console.error('agent-comment failed', stringifyError(error));
      return Response.json(
        { ok: false, error: describeAgentHardFailure(error, profile.label) },
        { status: isAgentAuthError(error) ? 401 : 502 },
      );
    }
  }

  private consumeAgentRateLimit(clientKey: string) {
    const now = Date.now();
    const current = this.agentRateWindows.get(clientKey) ?? {
      minuteStartedAt: now,
      minuteCount: 0,
      hourStartedAt: now,
      hourCount: 0,
    };
    if (now - current.minuteStartedAt >= 60_000) {
      current.minuteStartedAt = now;
      current.minuteCount = 0;
    }
    if (now - current.hourStartedAt >= 3_600_000) {
      current.hourStartedAt = now;
      current.hourCount = 0;
    }
    if (current.minuteCount >= AGENT_MINUTE_LIMIT) {
      return Math.max(1, Math.ceil((60_000 - (now - current.minuteStartedAt)) / 1000));
    }
    if (current.hourCount >= AGENT_HOUR_LIMIT) {
      return Math.max(1, Math.ceil((3_600_000 - (now - current.hourStartedAt)) / 1000));
    }
    current.minuteCount += 1;
    current.hourCount += 1;
    this.agentRateWindows.set(clientKey, current);
    return 0;
  }

  private handleSocket(ws: WebSocket) {
    ws.accept();

    const client: ClientState = {
      id: crypto.randomUUID(),
      playerId: crypto.randomUUID(),
      ws,
      connected: true,
    };

    this.clients.set(ws, client);
    this.send(client, { type: 'connected', id: client.id, playerId: client.playerId });

    ws.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data)) as ClientMessage;
        this.ensurePlayerId(client, message);
        this.handleMessage(client, message);
      } catch (error) {
        this.send(client, { type: 'error', message: `Invalid message: ${stringifyError(error)}` });
      }
    });

    ws.addEventListener('close', () => this.disconnect(client));
    ws.addEventListener('error', () => this.disconnect(client));
  }

  private ensurePlayerId(client: ClientState, message: ClientMessage) {
    const raw = typeof message.playerId === 'string' ? message.playerId.trim() : '';
    if (raw.length >= 8 && raw.length <= 80) {
      client.playerId = raw;
    }
  }

  private handleMessage(client: ClientState, message: ClientMessage) {
    switch (message.type) {
      case 'hello':
        // Identity only — used right after connect / before rejoin.
        this.send(client, { type: 'connected', id: client.id, playerId: client.playerId });
        break;
      case 'quick-match':
        this.quickMatch(client, message.timeControl);
        break;
      case 'join-room':
        this.joinRoom(client, normalizeRoomCode(message.roomCode) || generateRoomCode(this.rooms), message.timeControl);
        break;
      case 'rejoin':
        this.rejoinRoom(client, normalizeRoomCode(message.roomCode) || '');
        break;
      case 'make-move':
        this.makeMove(client, message);
        break;
      case 'webrtc-offer':
      case 'webrtc-answer':
      case 'ice-candidate':
        this.forwardToOpponent(client, { type: message.type, from: client.playerId, payload: message.payload });
        break;
      case 'leave':
        this.hardLeaveRoom(client, true);
        break;
      case 'rematch':
        this.handleRematch(client);
        break;
      case 'resign':
        this.handleResign(client);
        break;
      case 'offer-draw':
        this.handleOfferDraw(client);
        break;
      case 'accept-draw':
        this.handleAcceptDraw(client);
        break;
      case 'decline-draw':
        this.handleDeclineDraw(client);
        break;
      default:
        this.send(client, { type: 'error', message: `Unknown message type: ${message.type}` });
    }
  }

  private quickMatch(client: ClientState, timeControl?: TimeControl) {
    this.removeFromWaitingQueue(client.playerId);
    this.softClearSeat(client);
    this.pruneWaitingQueue();

    while (this.waitingQueue.length > 0) {
      const waitingPlayerId = this.waitingQueue.shift()!;
      if (waitingPlayerId === client.playerId) continue;
      const waiting = this.findLiveClientByPlayerId(waitingPlayerId);
      if (!waiting || !waiting.connected) continue;

      let room = waiting.roomCode ? this.getRoom(waiting.roomCode) : undefined;
      if (!room || this.connectedPlayerCount(room) >= 2) {
        room = this.createRoom(undefined, timeControl);
        this.addClientToRoom(waiting, room, 'white');
      } else if (!waiting.color) {
        this.addClientToRoom(waiting, room, 'white');
      }

      this.addClientToRoom(client, room, 'black');
      this.send(client, this.roomJoinedPayload(room, client, true, false));
      this.send(waiting, {
        type: 'opponent-connected',
        roomCode: room.code,
        opponent: { id: client.playerId },
        initiator: true,
        fen: room.game.fen(),
        whiteTime: room.whiteTime,
        blackTime: room.blackTime,
      });
      return;
    }

    const room = this.createRoom(undefined, timeControl);
    this.addClientToRoom(client, room, 'white');
    this.waitingQueue.push(client.playerId);
    this.send(client, this.roomJoinedPayload(room, client, false, false));
  }

  private joinRoom(client: ClientState, roomCode: string, timeControl?: TimeControl) {
    this.removeFromWaitingQueue(client.playerId);
    this.softClearSeat(client);

    // Rejoin path if this player already owns a seat in that room.
    const existing = this.rooms.get(roomCode);
    if (existing?.players.has(client.playerId)) {
      this.rejoinRoom(client, roomCode);
      return;
    }

    const room = existing ?? this.createRoom(roomCode, timeControl);
    if (this.seatedPlayerCount(room) >= 2) {
      this.send(client, { type: 'error', message: 'Room is full.' });
      return;
    }

    const color = nextAvailableColor(room);
    this.addClientToRoom(client, room, color);
    const hasOpponent = this.seatedPlayerCount(room) >= 2;
    this.send(client, this.roomJoinedPayload(room, client, hasOpponent, false));

    if (hasOpponent) {
      const opponent = this.getOpponent(client);
      if (opponent) {
        this.removeFromWaitingQueue(opponent.playerId);
        this.send(opponent, {
          type: 'opponent-connected',
          roomCode: room.code,
          opponent: { id: client.playerId },
          initiator: true,
          fen: room.game.fen(),
          whiteTime: room.whiteTime,
          blackTime: room.blackTime,
        });
      }
    }
  }

  /** Resume a seat after F5 / brief disconnect. */
  private rejoinRoom(client: ClientState, roomCode: string) {
    if (!roomCode) {
      this.send(client, { type: 'error', message: 'Sala inválida para rejoin.' });
      return;
    }
    const room = this.getRoom(roomCode);
    if (!room) {
      this.send(client, { type: 'error', message: 'Partida expirou ou não existe mais.' });
      return;
    }
    const previous = room.players.get(client.playerId);
    if (!previous?.color) {
      this.send(client, { type: 'error', message: 'Você não tem assento nesta sala.' });
      return;
    }

    this.clearPurgeTimer(room, client.playerId);

    // Drop any stale connection for this playerId.
    if (previous.ws !== client.ws) {
      try { previous.ws.close(); } catch { /* ignore */ }
      this.clients.delete(previous.ws);
    }

    client.roomCode = room.code;
    client.color = previous.color;
    client.connected = true;
    client.disconnectedAt = undefined;
    room.players.set(client.playerId, client);

    const opponent = this.getOpponent(client);
    this.send(client, this.roomJoinedPayload(room, client, Boolean(opponent), false));
    if (opponent?.connected) {
      this.send(opponent, {
        type: 'opponent-reconnected',
        roomCode: room.code,
        opponent: { id: client.playerId },
        fen: room.game.fen(),
      });
    }
  }

  private makeMove(client: ClientState, message: ClientMessage) {
    const room = this.getRoom(client.roomCode);
    if (!room) {
      this.send(client, { type: 'error', message: 'Room not found.' });
      return;
    }

    const player = room.players.get(client.playerId);
    if (!player?.color || !player.connected) {
      this.send(client, { type: 'error', message: 'You are not seated in this room.' });
      return;
    }

    const currentTurn: PlayerColor = room.game.turn() === 'w' ? 'white' : 'black';
    if (player.color !== currentTurn) {
      this.send(client, { type: 'error', message: 'Not your turn.' });
      return;
    }

    const { from, to, promotion = 'q' } = message.move ?? {};
    if (!from || !to) {
      this.send(client, { type: 'error', message: 'Move must include from and to squares.' });
      return;
    }

    try {
      const move = room.game.move({ from, to, promotion });
      if (!move) {
        this.send(client, { type: 'error', message: 'Invalid move.' });
        return;
      }

      const fen = room.game.fen();
      // Real elapsed time + increment (chess.com style)
      const now = Date.now();
      const elapsed = Math.floor((now - room.lastMoveTimestamp) / 1000);
      const inc = room.increment || 0;

      if (player.color === 'white') {
        room.whiteTime = Math.max(0, room.whiteTime - elapsed) + inc;
      } else {
        room.blackTime = Math.max(0, room.blackTime - elapsed) + inc;
      }
      room.lastMoveTimestamp = now;

      // Basic server-side timeout
      if (room.whiteTime <= 0) {
        this.broadcast(room, { type: 'game-over', reason: 'time', winner: 'black' });
        return;
      }
      if (room.blackTime <= 0) {
        this.broadcast(room, { type: 'game-over', reason: 'time', winner: 'white' });
        return;
      }

      room.history.push({ from, to, promotion, san: move.san });
      this.broadcast(room, { type: 'move-made', move, fen, lastMove: `${from}-${to}`, whiteTime: room.whiteTime, blackTime: room.blackTime });

      if (room.game.isCheckmate()) {
        this.broadcast(room, { type: 'game-over', reason: 'checkmate', winner: player.color });
      } else if (room.game.isStalemate()) {
        this.broadcast(room, { type: 'game-over', reason: 'stalemate' });
      } else if (room.game.isDraw()) {
        this.broadcast(room, { type: 'game-over', reason: 'draw' });
      }
    } catch (error) {
      this.send(client, { type: 'error', message: `Move failed: ${stringifyError(error)}` });
    }
  }

  private forwardToOpponent(client: ClientState, payload: unknown) {
    const opponent = this.getOpponent(client);
    if (opponent?.connected) this.send(opponent, payload);
  }

  /** Soft disconnect: keep seat for grace period so F5 can rejoin. */
  private disconnect(client: ClientState) {
    this.clients.delete(client.ws);
    // Ignore duplicate close/error events on an already soft-disconnected seat.
    if (!client.connected && client.disconnectedAt) return;

    this.removeFromWaitingQueue(client.playerId);
    const room = this.getRoom(client.roomCode);
    if (!room) return;

    const seat = room.players.get(client.playerId);
    // Seat already rebound to a newer connection (rejoin).
    if (!seat || seat.ws !== client.ws) return;

    seat.connected = false;
    seat.disconnectedAt = Date.now();

    const opponent = this.getOpponent(client);
    if (opponent?.connected) {
      this.send(opponent, {
        type: 'opponent-disconnected',
        roomCode: room.code,
        graceMs: RECONNECT_GRACE_MS,
      });
    }

    this.clearPurgeTimer(room, client.playerId);
    room.purgeTimers.set(
      client.playerId,
      setTimeout(() => {
        const current = room.players.get(client.playerId);
        if (current && !current.connected && current.ws === client.ws) {
          this.hardLeaveRoom(current, true);
        }
      }, RECONNECT_GRACE_MS),
    );
  }


  private handleRematch(client: ClientState) {
    const room = this.getRoom(client.roomCode);
    if (!room) return;

    room.game.reset();
    room.lastMoveTimestamp = Date.now();

    const payload = {
      type: 'rematch',
      fen: room.game.fen(),
      whiteTime: room.whiteTime,
      blackTime: room.blackTime,
    };

    this.broadcast(room, payload);
  }

  private handleResign(client: ClientState) {
    const room = this.getRoom(client.roomCode);
    if (!room) return this.send(client, { type: 'error', message: 'Room not found.' });
    const player = room.players.get(client.playerId);
    if (!player?.color) return this.send(client, { type: 'error', message: 'You are not seated in this room.' });
    const winner = player.color === 'white' ? 'black' : 'white';
    this.broadcast(room, { type: 'game-over', reason: 'resignation', winner });
  }

  private handleOfferDraw(client: ClientState) {
    const room = this.getRoom(client.roomCode);
    if (!room) return;
    const opponent = this.getOpponent(client);
    if (opponent) {
      this.send(opponent, { type: 'draw-offer' });
    }
  }

  private handleAcceptDraw(client: ClientState) {
    const room = this.getRoom(client.roomCode);
    if (!room) return;
    const opponent = this.getOpponent(client);
    if (opponent) this.send(opponent, { type: 'draw-accepted' });
    this.broadcast(room, { type: 'game-over', reason: 'draw' });
  }

  private handleDeclineDraw(client: ClientState) {
    const room = this.getRoom(client.roomCode);
    if (!room) return;
    const opponent = this.getOpponent(client);
    if (opponent) this.send(opponent, { type: 'draw-declined' });
  }

  /** Explicit leave / grace expired — dissolve seat and maybe the room. */
  private hardLeaveRoom(client: ClientState, notifyOpponent: boolean) {
    this.removeFromWaitingQueue(client.playerId);
    const room = this.getRoom(client.roomCode);
    if (!room) {
      client.roomCode = undefined;
      client.color = undefined;
      return;
    }

    this.clearPurgeTimer(room, client.playerId);
    room.players.delete(client.playerId);
    client.roomCode = undefined;
    client.color = undefined;

    const remaining = Array.from(room.players.values());
    if (notifyOpponent) {
      remaining.forEach((player) => {
        if (player.connected) this.send(player, { type: 'opponent-left' });
      });
    }
    // 1v1: dissolve when a seat is permanently gone.
    remaining.forEach((player) => {
      this.clearPurgeTimer(room, player.playerId);
      player.roomCode = undefined;
      player.color = undefined;
      this.removeFromWaitingQueue(player.playerId);
    });
    room.purgeTimers.forEach((timer) => clearTimeout(timer));
    room.purgeTimers.clear();
    this.rooms.delete(room.code);
  }

  /** Clear seat before re-queue / new join (not a soft F5 disconnect). */
  private softClearSeat(client: ClientState) {
    this.removeFromWaitingQueue(client.playerId);
    const room = this.getRoom(client.roomCode);
    if (!room) {
      client.roomCode = undefined;
      client.color = undefined;
      return;
    }
    if (this.seatedPlayerCount(room) >= 2) {
      // Abandoning a live match → hard leave (notifies opponent).
      this.hardLeaveRoom(client, true);
      return;
    }
    // Alone waiting — drop empty room.
    this.clearPurgeTimer(room, client.playerId);
    room.players.delete(client.playerId);
    this.rooms.delete(room.code);
    client.roomCode = undefined;
    client.color = undefined;
  }

  private removeFromWaitingQueue(playerId: string) {
    this.waitingQueue = this.waitingQueue.filter((id) => id !== playerId);
  }

  private pruneWaitingQueue() {
    const openIds = new Set(
      Array.from(this.clients.values())
        .filter((c) => c.connected && c.ws.readyState === WebSocket.OPEN)
        .map((c) => c.playerId),
    );
    this.waitingQueue = this.waitingQueue.filter((id) => openIds.has(id));
  }

  private findLiveClientByPlayerId(playerId: string) {
    return Array.from(this.clients.values()).find(
      (c) => c.playerId === playerId && c.connected && c.ws.readyState === WebSocket.OPEN,
    );
  }

  private seatedPlayerCount(room: RoomState) {
    return room.players.size;
  }

  private connectedPlayerCount(room: RoomState) {
    return Array.from(room.players.values()).filter((p) => p.connected).length;
  }

  private clearPurgeTimer(room: RoomState, playerId: string) {
    const timer = room.purgeTimers.get(playerId);
    if (timer) clearTimeout(timer);
    room.purgeTimers.delete(playerId);
  }

  private addClientToRoom(client: ClientState, room: RoomState, color: PlayerColor) {
    this.clearPurgeTimer(room, client.playerId);
    client.roomCode = room.code;
    client.color = color;
    client.connected = true;
    client.disconnectedAt = undefined;
    room.players.set(client.playerId, client);
  }

  private roomJoinedPayload(room: RoomState, client: ClientState, opponent: boolean, initiator: boolean) {
    const opp = this.getOpponent(client);
    return {
      type: 'room-joined',
      roomCode: room.code,
      color: client.color,
      playerId: client.playerId,
      opponent: opponent && opp ? { id: opp.playerId, connected: opp.connected } : undefined,
      initiator,
      fen: room.game.fen(),
      moves: room.history,
      whiteTime: room.whiteTime,
      blackTime: room.blackTime,
      resumed: room.history.length > 0,
    };
  }

  private createRoom(code = generateRoomCode(this.rooms), timeControl?: TimeControl): RoomState {
    const { initialTime, increment } = normalizeTimeControl(timeControl);
    const room: RoomState = {
      code,
      game: new Chess(),
      players: new Map(),
      createdAt: Date.now(),
      whiteTime: initialTime,
      blackTime: initialTime,
      increment,
      lastMoveTimestamp: Date.now(),
      history: [],
      purgeTimers: new Map(),
    };
    this.rooms.set(code, room);
    return room;
  }

  private getRoom(code?: string) {
    return code ? this.rooms.get(code) : undefined;
  }

  private getOpponent(client: ClientState) {
    const room = this.getRoom(client.roomCode);
    if (!room) return undefined;
    return Array.from(room.players.values()).find((player) => player.playerId !== client.playerId);
  }

  private broadcast(room: RoomState, payload: unknown) {
    room.players.forEach((player) => {
      if (player.connected) this.send(player, payload);
    });
  }

  private send(client: ClientState, payload: unknown) {
    if (client.connected && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify(payload));
    }
  }
}

function normalizeTimeControl(timeControl?: TimeControl) {
  const minutes = Math.max(0, timeControl?.minutes ?? 5);
  return {
    initialTime: minutes > 0 ? minutes * 60 : 24 * 60 * 60,
    increment: Math.max(0, timeControl?.increment ?? 0),
  };
}

function normalizeRoomCode(roomCode?: string) {
  return roomCode?.toUpperCase().replace(ROOM_CODE_RE, '').slice(0, 8);
}

function generateRoomCode(existingRooms: Map<string, RoomState>) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  while (true) {
    const code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    if (!existingRooms.has(code)) return code;
  }
}

function nextAvailableColor(room: RoomState): PlayerColor {
  const colors = new Set(Array.from(room.players.values()).map((player) => player.color));
  return colors.has('white') ? 'black' : 'white';
}

function stringifyError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

void START_FEN;
