/**
 * WebSocket protocol — shared shape with server/worker.
 */

export type TimeControl = {
  minutes?: number;
  increment?: number;
};

export type ClientMessage =
  | { type: 'hello'; playerId: string }
  | { type: 'quick-match'; playerId: string; timeControl?: TimeControl }
  | { type: 'join-room'; playerId: string; roomCode?: string; timeControl?: TimeControl }
  | { type: 'rejoin'; playerId: string; roomCode: string }
  | { type: 'make-move'; playerId?: string; move: { from: string; to: string; promotion?: string } }
  | { type: 'offer-draw' | 'accept-draw' | 'decline-draw' | 'resign' | 'leave' | 'rematch'; playerId?: string }
  | { type: 'webrtc-offer' | 'webrtc-answer' | 'ice-candidate'; playerId?: string; payload: unknown };

export type ServerMessage =
  | { type: 'connected'; id: string; playerId?: string }
  | {
      type: 'room-joined';
      roomCode: string;
      color: 'white' | 'black';
      playerId?: string;
      opponent?: { id?: string; connected?: boolean };
      initiator?: boolean;
      fen?: string;
      moves?: unknown[];
      whiteTime?: number;
      blackTime?: number;
      resumed?: boolean;
    }
  | {
      type: 'opponent-connected';
      roomCode: string;
      opponent: { id: string };
      initiator?: boolean;
      fen?: string;
      whiteTime?: number;
      blackTime?: number;
    }
  | {
      type: 'opponent-reconnected';
      roomCode: string;
      opponent: { id: string };
      fen?: string;
    }
  | {
      type: 'opponent-disconnected';
      roomCode?: string;
      graceMs?: number;
    }
  | {
      type: 'move-made';
      move: unknown;
      fen: string;
      lastMove: string;
      whiteTime?: number;
      blackTime?: number;
    }
  | {
      type: 'game-over';
      reason: 'checkmate' | 'stalemate' | 'draw' | 'resignation' | 'time' | string;
      winner?: 'white' | 'black';
    }
  | { type: 'draw-offer' | 'draw-accepted' | 'draw-declined' | 'opponent-left' }
  | { type: 'rematch'; fen?: string; whiteTime?: number; blackTime?: number }
  | { type: 'webrtc-offer' | 'webrtc-answer' | 'ice-candidate'; from: string; payload: unknown }
  | { type: 'error'; message: string };
