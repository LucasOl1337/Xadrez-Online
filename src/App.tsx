import React from 'react';
import type { Move, Square } from 'chess.js';
import { ChessEngine, type PromotionPiece } from './chess/chessEngine';
import { Camera, Bot, FileText, Zap, Users, Monitor, Lock, Play } from 'lucide-react';
import { ChessBoard } from './components/ChessBoard';
import { GamePanel, type CommentLine } from './components/GamePanel';
import { playChessSound } from './sound';
import { AgentArena, type ArenaMatchMode } from './agent/AgentArena';
import { roomManager, type PlayerColor, type RoomState } from './net/roomManager';
import { webrtcCall, type CallStatus } from './net/webrtcCall';

const START_FEN = new ChessEngine().getFen();

export default function App() {
  const [screen, setScreen] = React.useState<'landing' | 'game'>('landing');
  const [gameMode, setGameMode] = React.useState<'local' | 'online' | 'agent'>('local');
  const [agentInitialMode, setAgentInitialMode] = React.useState<ArenaMatchMode>('ai-vs-ai');
  const [moves, setMoves] = React.useState<Move[]>([]);
  const [gameResult, setGameResult] = React.useState<string | null>(null);
  const [historyIndex, setHistoryIndex] = React.useState<number | null>(null);
  const [boardFlipped, setBoardFlipped] = React.useState(false);
  const [whiteTime, setWhiteTime] = React.useState(300);
  const [blackTime, setBlackTime] = React.useState(300);
  const [activeColor, setActiveColor] = React.useState<'white' | 'black'>('white');
  const [timeControl] = React.useState({ minutes: 5, increment: 0 });
  const timerRef = React.useRef<ReturnType<typeof setInterval> | null>(null);

  // Online / camera match state
  const [room, setRoom] = React.useState<RoomState>(roomManager.currentState);
  const [onlineFen, setOnlineFen] = React.useState(START_FEN);
  const [matchNote, setMatchNote] = React.useState('');
  const [videoStatus, setVideoStatus] = React.useState('off');
  const [onlineMoveSans, setOnlineMoveSans] = React.useState<string[]>([]);
  const localVideoRef = React.useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = React.useRef<HTMLVideoElement | null>(null);
  const webrtcStartedForRoom = React.useRef<string | null>(null);
  const lastCommentKey = React.useRef<string>('');

  // AI commentator
  const [commentProfileId, setCommentProfileId] = React.useState('gpt-5-4-mini');
  const [autoComment, setAutoComment] = React.useState(true);
  const [commentBusy, setCommentBusy] = React.useState(false);
  const [commentLines, setCommentLines] = React.useState<CommentLine[]>([]);

  const isOnlineMode = gameMode === 'online';
  const isAgentMode = gameMode === 'agent';
  const localViewFen = historyIndex !== null ? getFenForHistoryIndex(historyIndex, moves) : undefined;
  const myColor: PlayerColor | undefined = room.color;
  const onlineStatusLabel = !isOnlineMode
    ? ''
    : room.status === 'connecting'
      ? 'Conectando…'
      : room.status === 'waiting'
        ? 'Aguardando oponente…'
        : room.status === 'playing'
          ? 'Ao vivo com oponente'
          : room.status === 'ended'
            ? 'Partida encerrada'
            : room.status === 'error'
              ? 'Erro de conexão'
              : 'Camera match';

  React.useEffect(() => {
    return roomManager.subscribe((state) => {
      setRoom(state);
      if (state.fen) setOnlineFen(state.fen);
      if (typeof state.whiteTime === 'number') setWhiteTime(state.whiteTime);
      if (typeof state.blackTime === 'number') setBlackTime(state.blackTime);

      if (state.resumed && Array.isArray(state.moves) && state.moves.length) {
        const sans = state.moves
          .map((m) => (m && typeof m === 'object' && 'san' in m ? String((m as { san?: string }).san || '') : ''))
          .filter(Boolean);
        if (sans.length) setOnlineMoveSans(sans);
      }

      if (state.lastServerMove && typeof state.lastServerMove === 'object') {
        const m = state.lastServerMove as { san?: string };
        if (m.san) {
          setOnlineMoveSans((prev) => (prev[prev.length - 1] === m.san ? prev : [...prev, m.san!]));
          playChessSound('move');
        }
      }

      if (state.gameOver) {
        const winner = state.gameOver.winner
          ? state.gameOver.winner === 'white' ? 'Brancas' : 'Pretas'
          : null;
        const text = state.gameOver.reason === 'checkmate' && winner
          ? `Xeque-mate. ${winner} vencem.`
          : state.gameOver.reason === 'resignation' && winner
            ? `${winner} vencem por abandono.`
            : state.gameOver.reason === 'time' && winner
              ? `${winner} vencem no tempo.`
              : state.gameOver.reason === 'opponent-left'
                ? 'Oponente saiu da partida.'
                : state.gameOver.reason === 'draw' || state.gameOver.reason === 'stalemate'
                  ? 'Empate.'
                  : `Fim: ${state.gameOver.reason}`;
        setGameResult(text);
      }
      if (state.error) setMatchNote(state.error);
      else if (state.status === 'waiting') setMatchNote('Na fila. Procurando estranho…');
      else if (state.status === 'playing' && state.resumed) setMatchNote('Partida restaurada após refresh.');
      else if (state.status === 'playing') setMatchNote('Oponente encontrado. Vídeo P2P + tabuleiro ao vivo.');
      else if (state.status === 'connecting') setMatchNote('Conectando ao servidor…');
    });
  }, []);

  // F5 recovery: resume match from sessionStorage
  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      const resumed = await roomManager.tryResumeSession();
      if (!resumed || cancelled) return;
      setGameMode('online');
      setScreen('game');
      setMatchNote('Reconectando à partida…');
      try {
        await webrtcCall.prepare(localVideoRef.current);
      } catch {
        // camera optional on resume
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  React.useEffect(() => {
    return webrtcCall.onStatus((status: CallStatus, detail) => {
      const map: Record<CallStatus, string> = {
        idle: 'off',
        media: 'câmera…',
        connecting: 'conectando…',
        connected: 'ligado',
        failed: 'falhou',
      };
      setVideoStatus(map[status] || status);
      if (detail) setMatchNote(detail);
      webrtcCall.attachRemoteVideo(remoteVideoRef.current);
    });
  }, []);

  // Keep video elements bound even after late mount / re-render.
  React.useEffect(() => {
    if (!isOnlineMode) return;
    webrtcCall.attachLocalVideo(localVideoRef.current);
    webrtcCall.attachRemoteVideo(remoteVideoRef.current);
  });

  // Start / restart WebRTC when match is live (incl. after rejoin)
  React.useEffect(() => {
    if (!isOnlineMode || room.status !== 'playing' || !room.opponentConnected || !room.code) return;
    const key = `${room.code}:${room.webrtcInitiator ? 'offer' : 'answer'}:${room.playerId || ''}`;
    if (webrtcStartedForRoom.current === key) return;
    webrtcStartedForRoom.current = key;

    void (async () => {
      try {
        // Fresh peer after F5 / opponent rejoin — keep local camera if already open.
        webrtcCall.resetPeer();
        await webrtcCall.prepare(localVideoRef.current);
        webrtcCall.attachLocalVideo(localVideoRef.current);
        webrtcCall.attachRemoteVideo(remoteVideoRef.current);
        await webrtcCall.startAs(room.webrtcInitiator, remoteVideoRef.current);
      } catch (error) {
        setMatchNote(error instanceof Error ? error.message : 'Falha ao iniciar câmera/WebRTC');
        setVideoStatus('falhou');
      }
    })();
  }, [isOnlineMode, room.status, room.opponentConnected, room.code, room.webrtcInitiator, room.playerId]);

  // Auto-comment after moves
  React.useEffect(() => {
    if (!isOnlineMode || !autoComment || room.status !== 'playing') return;
    if (!room.fen || !room.lastMove) return;
    const key = `${room.fen}|${room.lastMove}|${commentProfileId}`;
    if (lastCommentKey.current === key) return;
    lastCommentKey.current = key;
    void requestComment({ fen: room.fen, lastMove: room.lastMove, history: onlineMoveSans });
  }, [isOnlineMode, autoComment, room.fen, room.lastMove, room.status, commentProfileId, onlineMoveSans]);

  React.useEffect(() => {
    if (isOnlineMode || isAgentMode || gameResult) {
      if (timerRef.current) clearInterval(timerRef.current);
      return;
    }
    timerRef.current = setInterval(() => {
      if (activeColor === 'white') setWhiteTime((t) => Math.max(0, t - 1));
      else setBlackTime((t) => Math.max(0, t - 1));
    }, 1000);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [activeColor, isOnlineMode, isAgentMode, gameResult]);

  React.useEffect(() => {
    if (isOnlineMode && myColor === 'black') setBoardFlipped(true);
    if (isOnlineMode && myColor === 'white') setBoardFlipped(false);
  }, [isOnlineMode, myColor]);

  React.useEffect(() => {
    return () => {
      teardownOnline();
    };
  }, []);

  function resetClocks() {
    const t = timeControl.minutes * 60;
    setWhiteTime(t);
    setBlackTime(t);
    setActiveColor('white');
  }

  function resetMatchState() {
    setMoves([]);
    setGameResult(null);
    setHistoryIndex(null);
    setOnlineFen(START_FEN);
    setMatchNote('');
    setOnlineMoveSans([]);
    setCommentLines([]);
    lastCommentKey.current = '';
    resetClocks();
  }

  function teardownOnline() {
    webrtcCall.hangUp();
    webrtcStartedForRoom.current = null;
    if (localVideoRef.current) localVideoRef.current.srcObject = null;
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
    setVideoStatus('off');
  }

  function getFenForHistoryIndex(idx: number | null, moveList: Move[]): string | undefined {
    if (idx === null || !moveList.length) return undefined;
    const eng = new ChessEngine();
    for (let i = 0; i <= idx && i < moveList.length; i++) {
      const move = moveList[i];
      eng.makeMove(move.from, move.to, (move.promotion as PromotionPiece | undefined) || 'q');
    }
    return eng.getFen();
  }

  function jumpToHistory(idx: number | null) {
    if (isOnlineMode) return;
    setHistoryIndex(idx);
  }

  function handleMove(move: Move) {
    setMoves((p) => [...p, move]);
    setHistoryIndex(null);
    setActiveColor((c) => (c === 'white' ? 'black' : 'white'));
    playChessSound('move');
  }

  function handleOnlineMoveRequest(from: Square, to: Square, promotion?: PromotionPiece) {
    roomManager.makeMove(from, to, promotion);
  }

  async function requestComment(opts?: { fen?: string; lastMove?: string; history?: string[] }) {
    const fen = opts?.fen || onlineFen;
    if (!fen || commentBusy) return;
    setCommentBusy(true);
    try {
      const response = await fetch('/api/agent-comment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fen,
          profileId: commentProfileId,
          lastMove: opts?.lastMove || room.lastMove || '',
          history: opts?.history || onlineMoveSans.slice(-8),
          ply: Math.max(1, onlineMoveSans.length + 1),
        }),
      });
      const payload = await response.json() as {
        ok?: boolean;
        text?: string;
        label?: string;
        latencyMs?: number;
        error?: string;
      };
      if (!response.ok || !payload.ok || !payload.text) {
        throw new Error(payload.error || `Comentarista falhou (${response.status})`);
      }
      setCommentLines((prev) => [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          text: payload.text!,
          label: payload.label || commentProfileId,
          at: Date.now(),
          latencyMs: payload.latencyMs,
        },
        ...prev,
      ].slice(0, 12));
    } catch (error) {
      setMatchNote(error instanceof Error ? error.message : 'Falha no comentarista');
    } finally {
      setCommentBusy(false);
    }
  }

  async function beginCameraMatch(kind: 'stranger' | 'private' = 'stranger') {
    teardownOnline();
    setGameMode('online');
    setScreen('game');
    resetMatchState();
    setMatchNote(kind === 'stranger' ? 'Entrando na fila…' : 'Abrindo sala privada…');
    try {
      await webrtcCall.prepare(localVideoRef.current);
      setVideoStatus('câmera…');
    } catch {
      setMatchNote((n) => (n ? `${n} · câmera bloqueada` : 'Permissão de câmera negada — xadrez ainda funciona.'));
    }
    try {
      if (kind === 'stranger') {
        await roomManager.quickMatch({ minutes: timeControl.minutes, increment: timeControl.increment });
      } else {
        const code = prompt('Código da sala (deixe vazio para criar uma nova):')?.trim().toUpperCase();
        await roomManager.joinRoom(code || undefined, {
          minutes: timeControl.minutes,
          increment: timeControl.increment,
        });
      }
    } catch {
      // state already has error
    }
  }

  async function copyFEN() {
    const fen = isOnlineMode ? onlineFen : localViewFen || new ChessEngine().getFen();
    await navigator.clipboard.writeText(fen);
    alert('FEN copiado!');
  }

  async function copyPGN() {
    const eng = new ChessEngine();
    const sans = moves.map((move) => {
      const played = eng.makeMove(move.from, move.to, (move.promotion as PromotionPiece | undefined) || 'q');
      return played?.san;
    }).filter(Boolean);
    if (sans.length) {
      await navigator.clipboard.writeText(sans.join(' '));
      alert('PGN copiado!');
    }
  }

  function startQuickGame() {
    void beginCameraMatch('stranger');
  }

  function startLocal() {
    teardownOnline();
    roomManager.leave();
    setGameMode('local');
    setScreen('game');
    resetMatchState();
  }

  function startVsModel() {
    teardownOnline();
    roomManager.leave();
    setAgentInitialMode('human-white');
    setGameMode('agent');
    setScreen('game');
    resetMatchState();
  }

  function startPrivateRoom() {
    void beginCameraMatch('private');
  }

  function startCameraStranger() {
    void beginCameraMatch('stranger');
  }

  function startAgentArena() {
    teardownOnline();
    roomManager.leave();
    setAgentInitialMode('ai-vs-ai');
    setGameMode('agent');
    setScreen('game');
    resetMatchState();
  }

  function backToMenu() {
    teardownOnline();
    roomManager.leave();
    setScreen('landing');
    resetMatchState();
    setGameMode('local');
  }

  if (screen === 'landing') {
    return (
      <div className="landing-overlay">
        <div className="landing-card premium">
          <div className="landing-hero">
            <div className="brand-with-icon">
              <div className="brand-mark large"><Camera size={42} /></div>
              <div>
                <div className="landing-title">ChessCam</div>
                <div className="landing-subtitle">Jogue xadrez. Conheça gente de verdade.</div>
              </div>
            </div>
            <div className="landing-tagline">
              Webcam P2P • Matchmaking ao vivo • Comentarista IA
            </div>
          </div>

          <button
            className="quick-game-cta"
            onClick={startQuickGame}
            aria-label="Iniciar Jogo Rápido com um estranho via câmera"
          >
            <Zap size={22} style={{ marginRight: 10 }} />
            JOGO RÁPIDO — Encontrar oponente agora
            <span className="quick-badge">Recomendado</span>
          </button>

          <div className="landing-divider">ou escolha como quer jogar</div>

          <button className="agent-arena-cta" onClick={startAgentArena}>
            <div className="choice-icon"><Bot size={28} /></div>
            <div className="choice-body">
              <div className="choice-title">Arena IA vs IA</div>
              <div className="choice-desc">Escolha dois modelos do 9Router e assista a uma partida completa entre agentes.</div>
            </div>
            <span className="agent-arena-pill">NOVO</span>
          </button>

          <div className="landing-choices">
            <button className="choice-card" onClick={startLocal}>
              <div className="choice-icon"><Monitor size={26} /></div>
              <div className="choice-body">
                <div className="choice-title">Partida Local</div>
                <div className="choice-desc">Passa e joga no mesmo dispositivo, com regras oficiais e histórico.</div>
              </div>
            </button>

            <button className="choice-card" onClick={startVsModel}>
              <div className="choice-icon"><Play size={26} /></div>
              <div className="choice-body">
                <div className="choice-title">Jogar contra uma IA</div>
                <div className="choice-desc">Escolha Claude, GPT, Grok ou outro modelo e jogue de brancas ou pretas.</div>
                <div className="choice-sub">Com planos, chat, placar e replay completo</div>
              </div>
            </button>

            <button className="choice-card" onClick={startCameraStranger}>
              <div className="choice-icon"><Users size={26} /></div>
              <div className="choice-body">
                <div className="choice-title">Camera com Estranho</div>
                <div className="choice-desc">Webcam dos dois • Jogue contra pessoa real ao vivo</div>
              </div>
            </button>

            <button className="choice-card" onClick={startPrivateRoom}>
              <div className="choice-icon"><Lock size={26} /></div>
              <div className="choice-body">
                <div className="choice-title">Sala Privada</div>
                <div className="choice-desc">Convide amigos com código • Vídeo + tabuleiro</div>
              </div>
            </button>
          </div>

          <div className="landing-footer">
            <div className="tech-badges">
              <span>WebRTC P2P</span>
              <span>Comentarista IA</span>
              <span>9Router</span>
            </div>
            <button className="ghost-btn" onClick={() => alert('Em breve: puzzles, lições e replays públicos!')} type="button">
              Explorar mais (em breve)
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (isAgentMode) {
    return <AgentArena initialMode={agentInitialMode} onBack={backToMenu} />;
  }

  const opponentLabel = isOnlineMode
    ? room.opponentConnected
      ? 'Oponente (ao vivo)'
      : 'Aguardando oponente…'
    : 'Convidado';

  const youLabel = isOnlineMode && myColor
    ? `Você (${myColor === 'white' ? 'brancas' : 'pretas'})`
    : 'Você';

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark"><Camera size={18} /></div>
          <div>
            <div className="brand-name">ChessCam</div>
            <div className="brand-subtitle">Play chess. Meet live.</div>
          </div>
        </div>
        <div className="topbar-status">
          <span className={`status-dot ${isOnlineMode && room.status === 'playing' ? 'live' : ''}`} />
          {isOnlineMode ? onlineStatusLabel : 'Local'}
          {isOnlineMode && room.code ? ` · ${room.code}` : ''}
        </div>
        <button onClick={backToMenu} style={{ marginLeft: 'auto', fontSize: 12, padding: '4px 12px' }} type="button">
          ← Voltar ao menu
        </button>
      </header>

      <main className="game-layout">
        <section className="board-column">
          {isOnlineMode ? (
            <div className="video-stage" aria-label="Câmeras da partida">
              <div className="video-tile">
                <video
                  ref={(el) => {
                    remoteVideoRef.current = el;
                    webrtcCall.attachRemoteVideo(el);
                  }}
                  playsInline
                  autoPlay
                />
                <span className="video-label">
                  Oponente{videoStatus === 'ligado' ? ' · ao vivo' : videoStatus !== 'off' ? ` · ${videoStatus}` : ''}
                </span>
                {videoStatus !== 'ligado' ? (
                  <div className="video-empty">
                    <span>{room.opponentConnected ? 'Conectando vídeo…' : 'Aguardando oponente'}</span>
                  </div>
                ) : null}
              </div>
              <div className="video-tile local">
                <video
                  ref={(el) => {
                    localVideoRef.current = el;
                    webrtcCall.attachLocalVideo(el);
                  }}
                  muted
                  playsInline
                  autoPlay
                />
                <span className="video-label">Você</span>
              </div>
            </div>
          ) : null}

          <div className="player-strip dark">
            <div className="player-avatar">B</div>
            <div className="player-meta">
              <div className="player-name">{myColor === 'black' ? youLabel : opponentLabel}</div>
              <div className="player-label">black</div>
            </div>
            <div className={`player-clock ${blackTime < 30 ? 'low-time' : ''}`}>
              {Math.floor(blackTime / 60)}:{(blackTime % 60).toString().padStart(2, '0')}
            </div>
          </div>

          <ChessBoard
            onGameOver={isOnlineMode ? undefined : setGameResult}
            onMove={isOnlineMode ? undefined : handleMove}
            onReset={isOnlineMode ? undefined : resetMatchState}
            externalFen={isOnlineMode ? onlineFen : localViewFen}
            playerColor={isOnlineMode ? myColor : boardFlipped ? 'black' : undefined}
            onMoveRequest={isOnlineMode ? handleOnlineMoveRequest : undefined}
            disabled={
              isOnlineMode
                ? room.status !== 'playing' || Boolean(gameResult)
                : historyIndex !== null
            }
            arrows={[]}
          />

          <div className="player-strip light">
            <div className="player-avatar">W</div>
            <div className="player-meta">
              <div className="player-name">{myColor === 'white' || !isOnlineMode ? youLabel : opponentLabel}</div>
              <div className="player-label">white</div>
            </div>
            <div className={`player-clock ${whiteTime < 30 ? 'low-time' : ''}`}>
              {Math.floor(whiteTime / 60)}:{(whiteTime % 60).toString().padStart(2, '0')}
            </div>
          </div>

          {!isOnlineMode && moves.length > 0 && (
            <div style={{ display: 'flex', gap: 6, justifyContent: 'center', marginTop: 6, fontSize: 12, flexWrap: 'wrap' }}>
              <button onClick={() => jumpToHistory(0)} type="button">⏮</button>
              <button onClick={() => jumpToHistory((historyIndex ?? moves.length - 1) - 1)} type="button">◀</button>
              <span>{historyIndex === null ? 'Live' : `${(historyIndex ?? 0) + 1}/${moves.length}`}</span>
              <button onClick={() => jumpToHistory((historyIndex ?? -1) + 1)} type="button">▶</button>
              <button onClick={() => jumpToHistory(null)} type="button">Live</button>
            </div>
          )}
        </section>

        <div className="side-panel">
          <GamePanel
            isOnlineMode={isOnlineMode}
            roomCode={room.code}
            moves={moves}
            matchStatus={isOnlineMode ? room.status : undefined}
            matchNote={isOnlineMode ? matchNote : undefined}
            videoStatus={isOnlineMode ? videoStatus : undefined}
            commentLines={commentLines}
            commentProfileId={commentProfileId}
            commentBusy={commentBusy}
            autoComment={autoComment}
            onCommentProfileChange={setCommentProfileId}
            onToggleAutoComment={setAutoComment}
            onRequestComment={() => { void requestComment(); }}
            onStartCameraMatch={() => { void beginCameraMatch('stranger'); }}
            onOfferDraw={() => {
              if (isOnlineMode) roomManager.offerDraw();
              else setGameResult('Empate por acordo.');
            }}
            onResign={() => {
              if (isOnlineMode) roomManager.resign();
              else setGameResult('Você abandonou.');
            }}
            onFlipBoard={() => setBoardFlipped((f) => !f)}
          />

          <div className="panel-card">
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button onClick={copyFEN} style={{ fontSize: 12, padding: '6px 10px' }} type="button"><FileText size={14} /> FEN</button>
              <button onClick={copyPGN} style={{ fontSize: 12, padding: '6px 10px' }} type="button"><FileText size={14} /> PGN</button>
            </div>
          </div>

          {gameResult && (
            <div style={{ padding: 8, background: 'rgba(16,185,129,0.15)', color: '#4ade80', textAlign: 'center', fontWeight: 600 }}>
              {gameResult}
            </div>
          )}
          <div style={{ fontSize: 11, opacity: 0.6, padding: '4px 8px' }}>
            WebRTC (STUN) · matchmaking WebSocket · comentarista 9Router
          </div>
        </div>
      </main>
    </div>
  );
}
