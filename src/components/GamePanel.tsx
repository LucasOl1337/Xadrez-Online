import type { Move } from 'chess.js';
import { AGENT_MODEL_PROFILES } from '../agent/models';

export type CommentLine = {
  id: string;
  text: string;
  label: string;
  at: number;
  latencyMs?: number;
};

interface GamePanelProps {
  isOnlineMode: boolean;
  roomCode?: string;
  moves?: Move[];
  matchStatus?: string;
  matchNote?: string;
  videoStatus?: string;
  commentLines?: CommentLine[];
  commentProfileId?: string;
  commentBusy?: boolean;
  autoComment?: boolean;
  onCommentProfileChange?: (id: string) => void;
  onToggleAutoComment?: (value: boolean) => void;
  onRequestComment?: () => void;
  onStartCameraMatch?: () => void;
  onOfferDraw?: () => void;
  onResign?: () => void;
  onFlipBoard?: () => void;
}

export function GamePanel({
  isOnlineMode,
  roomCode,
  moves = [],
  matchStatus,
  matchNote,
  videoStatus,
  commentLines = [],
  commentProfileId = 'gpt-5-4-mini',
  commentBusy = false,
  autoComment = true,
  onCommentProfileChange,
  onToggleAutoComment,
  onRequestComment,
  onStartCameraMatch,
  onOfferDraw,
  onResign,
  onFlipBoard,
}: GamePanelProps) {
  const statusText =
    matchStatus === 'connecting' ? 'Conectando…'
      : matchStatus === 'waiting' ? 'Na fila'
        : matchStatus === 'playing' ? 'Partida ao vivo'
          : matchStatus === 'ended' ? 'Encerrada'
            : matchStatus === 'error' ? 'Erro'
              : roomCode ? 'Sala' : 'Pronto';

  const availableModels = AGENT_MODEL_PROFILES.filter((p) => p.available);

  return (
    <aside className="game-panel" aria-label="Game panel">
      <div className="panel-card room-card">
        <div className="panel-kicker">📷 Camera Room</div>
        {isOnlineMode ? (
          <div>
            <div className="room-code-row">
              <span className="room-code">{roomCode || '------'}</span>
              <button
                className="icon-button"
                onClick={() => navigator.clipboard?.writeText(roomCode || '')}
                title="Copy room code"
                type="button"
              >
                ⎘
              </button>
            </div>
            <div style={{ marginTop: 6, fontSize: 12, fontWeight: 600, color: matchStatus === 'playing' ? '#4ade80' : '#fbbf24' }}>
              {statusText}
              {videoStatus ? ` · vídeo: ${videoStatus}` : ''}
            </div>
            {matchNote ? (
              <div style={{ marginTop: 4, fontSize: 12, color: '#a3a3a3', lineHeight: 1.35 }}>{matchNote}</div>
            ) : null}
            <button className="match-button" onClick={onStartCameraMatch} type="button">
              {roomCode ? 'Buscar outro oponente' : 'Start Camera Match'}
            </button>
            <div style={{ marginTop: 6, fontSize: 12, color: '#666' }}>
              Matchmaking + WebRTC P2P · lances no servidor
            </div>
          </div>
        ) : (
          <div style={{ fontSize: 13, color: '#888', marginTop: 8, lineHeight: 1.35 }}>
            Local test board. Start a Camera Match from the landing to play live against strangers.
          </div>
        )}
      </div>

      {isOnlineMode ? (
        <div className="panel-card">
          <div className="panel-title">🎙️ Comentarista IA (neutro)</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              Modelo
              <select
                value={commentProfileId}
                onChange={(e) => onCommentProfileChange?.(e.target.value)}
                style={{ padding: '6px 8px', borderRadius: 6, background: '#1a1a1a', color: '#eee', border: '1px solid #333' }}
              >
                {availableModels.map((p) => (
                  <option key={p.id} value={p.id}>{p.label} · {p.effort}</option>
                ))}
              </select>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={autoComment}
                onChange={(e) => onToggleAutoComment?.(e.target.checked)}
              />
              Comentar a cada lance
            </label>
            <button
              type="button"
              className="match-button"
              disabled={commentBusy}
              onClick={onRequestComment}
              style={{ opacity: commentBusy ? 0.6 : 1 }}
            >
              {commentBusy ? 'Comentando…' : 'Pedir comentário agora'}
            </button>
            <div
              style={{
                maxHeight: 160,
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                marginTop: 4,
              }}
            >
              {commentLines.length === 0 ? (
                <div style={{ color: '#777', fontSize: 12 }}>
                  O comentarista aparece aqui — neutro, didático, sobre a partida ao vivo.
                </div>
              ) : (
                commentLines.map((line) => (
                  <div
                    key={line.id}
                    style={{
                      background: 'rgba(255,255,255,0.04)',
                      border: '1px solid #2a2a2a',
                      borderRadius: 8,
                      padding: '8px 10px',
                      lineHeight: 1.4,
                    }}
                  >
                    <div style={{ fontSize: 10, opacity: 0.65, marginBottom: 4 }}>
                      {line.label}
                      {line.latencyMs ? ` · ${(line.latencyMs / 1000).toFixed(1)}s` : ''}
                    </div>
                    <div style={{ fontSize: 12 }}>{line.text}</div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}

      <div className="panel-card time-control-card">
        <div className="panel-title">Time Control {isOnlineMode ? '(online)' : '(local)'} +0s</div>
        <div className="time-presets" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {['5+0', '10+5', '15+10', '∞'].map((tc) => (
            <button key={tc} className="time-preset-btn" style={{ fontSize: 12, padding: '4px 10px' }} type="button">
              {tc}
            </button>
          ))}
        </div>
      </div>

      <div className="panel-card actions-card">
        <div className="panel-title">Actions</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <button className="draw-button" onClick={onOfferDraw} style={{ width: '100%' }} type="button">
            Offer Draw
          </button>
          <button className="resign-button" onClick={onResign} style={{ width: '100%' }} type="button">
            Resign
          </button>
          <button
            className="draw-button"
            onClick={onFlipBoard}
            style={{ width: '100%', background: '#3a3a2e' }}
            type="button"
          >
            ⟳ Flip Board
          </button>
        </div>
      </div>

      <div className="panel-card move-card">
        <div className="panel-title">
          Moves <span style={{ fontSize: 10, opacity: 0.7 }}>(local history)</span>
        </div>
        {moves.length > 0 ? (
          <div style={{ fontSize: 12, opacity: 0.85 }}>{moves.length} moves played</div>
        ) : (
          <div className="empty-moves" style={{ fontSize: 12 }}>
            No moves yet
          </div>
        )}
      </div>
    </aside>
  );
}
