/**
 * Room Manager — matchmaking + online game state over WebSocket.
 * Survives F5 via rejoin + sessionStorage playerId/roomCode.
 */

import { wsClient } from './wsClient';
import type { ServerMessage, TimeControl } from './protocol';
import {
  clearMatchSession,
  getOrCreatePlayerId,
  loadMatchSession,
  saveMatchSession,
} from './matchSession';

export type PlayerColor = 'white' | 'black';

export type MatchStatus = 'idle' | 'connecting' | 'waiting' | 'playing' | 'ended' | 'error';

export interface RoomState {
  status: MatchStatus;
  code?: string;
  color?: PlayerColor;
  playerId?: string;
  opponentConnected: boolean;
  webrtcInitiator: boolean;
  fen?: string;
  lastMove?: string;
  whiteTime?: number;
  blackTime?: number;
  lastServerMove?: unknown;
  moves?: unknown[];
  resumed?: boolean;
  error?: string;
  gameOver?: {
    reason: string;
    winner?: PlayerColor;
  };
  clientId?: string;
}

type RoomListener = (state: RoomState) => void;

const INITIAL: RoomState = {
  status: 'idle',
  opponentConnected: false,
  webrtcInitiator: false,
};

class RoomManager {
  private state: RoomState = { ...INITIAL };
  private listeners: RoomListener[] = [];
  private wired = false;
  private playerId = getOrCreatePlayerId();

  private ensureWired() {
    if (this.wired) return;
    this.wired = true;
    wsClient.onMessage((msg: ServerMessage) => this.handleMessage(msg));
  }

  private handleMessage(msg: ServerMessage) {
    switch (msg.type) {
      case 'connected':
        this.patch({ clientId: msg.id, playerId: msg.playerId || this.playerId });
        break;

      case 'room-joined':
        this.patch({
          status: msg.opponent?.connected === false
            ? 'playing'
            : msg.opponent
              ? 'playing'
              : 'waiting',
          code: msg.roomCode,
          color: msg.color,
          playerId: msg.playerId || this.playerId,
          opponentConnected: Boolean(msg.opponent?.connected !== false && msg.opponent),
          webrtcInitiator: Boolean(msg.opponent && msg.initiator),
          fen: msg.fen,
          whiteTime: msg.whiteTime,
          blackTime: msg.blackTime,
          moves: msg.moves,
          resumed: Boolean(msg.resumed),
          error: msg.opponent && msg.opponent.connected === false
            ? 'Oponente desconectou temporariamente — reconectando…'
            : undefined,
          gameOver: undefined,
          lastServerMove: undefined,
          lastMove: undefined,
        });
        if (msg.roomCode && msg.color) {
          saveMatchSession({
            playerId: msg.playerId || this.playerId,
            roomCode: msg.roomCode,
            color: msg.color,
          });
        }
        break;

      case 'opponent-connected':
        this.patch({
          status: 'playing',
          code: msg.roomCode,
          opponentConnected: true,
          webrtcInitiator: Boolean(msg.initiator),
          fen: msg.fen ?? this.state.fen,
          whiteTime: msg.whiteTime ?? this.state.whiteTime,
          blackTime: msg.blackTime ?? this.state.blackTime,
          error: undefined,
        });
        if (msg.roomCode && this.state.color) {
          saveMatchSession({
            playerId: this.playerId,
            roomCode: msg.roomCode,
            color: this.state.color,
          });
        }
        break;

      case 'opponent-reconnected':
        this.patch({
          status: 'playing',
          opponentConnected: true,
          fen: msg.fen ?? this.state.fen,
          error: 'Oponente voltou.',
          webrtcInitiator: true, // re-offer video
        });
        break;

      case 'opponent-disconnected':
        this.patch({
          opponentConnected: false,
          error: `Oponente saiu um instante — aguardando reconexão (${Math.round((msg.graceMs ?? 90_000) / 1000)}s)…`,
        });
        break;

      case 'move-made':
        this.patch({
          fen: msg.fen,
          lastMove: msg.lastMove,
          lastServerMove: msg.move,
          whiteTime: msg.whiteTime ?? this.state.whiteTime,
          blackTime: msg.blackTime ?? this.state.blackTime,
          status: 'playing',
        });
        break;

      case 'game-over':
        this.patch({
          status: 'ended',
          gameOver: {
            reason: msg.reason,
            winner: msg.winner,
          },
        });
        clearMatchSession();
        break;

      case 'opponent-left':
        this.patch({
          status: 'ended',
          opponentConnected: false,
          webrtcInitiator: false,
          error: 'Oponente saiu da partida.',
          gameOver: { reason: 'opponent-left' },
        });
        clearMatchSession();
        break;

      case 'draw-offer':
        this.patch({ error: 'Oponente ofereceu empate.' });
        break;

      case 'rematch':
        this.patch({
          status: 'playing',
          fen: msg.fen,
          whiteTime: msg.whiteTime,
          blackTime: msg.blackTime,
          lastMove: undefined,
          gameOver: undefined,
          error: undefined,
          moves: [],
        });
        break;

      case 'error':
        this.patch({
          status: this.state.status === 'connecting' || this.state.status === 'waiting' ? 'error' : this.state.status,
          error: msg.message,
        });
        break;

      default:
        break;
    }
  }

  private patch(partial: Partial<RoomState>) {
    this.state = { ...this.state, ...partial };
    this.listeners.forEach((listener) => listener(this.state));
  }

  subscribe(listener: RoomListener) {
    this.ensureWired();
    this.listeners.push(listener);
    listener(this.state);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  get currentState() {
    return this.state;
  }

  getPlayerId() {
    return this.playerId;
  }

  private async ensureConnected() {
    this.ensureWired();
    if (!wsClient.isConnected) await wsClient.connect();
    wsClient.send({ type: 'hello', playerId: this.playerId });
  }

  /** Random stranger / quick match. */
  async quickMatch(timeControl?: TimeControl): Promise<void> {
    this.patch({
      status: 'connecting',
      error: undefined,
      gameOver: undefined,
      opponentConnected: false,
      code: undefined,
      fen: undefined,
      lastMove: undefined,
      resumed: false,
    });
    try {
      await this.ensureConnected();
      wsClient.send({ type: 'quick-match', playerId: this.playerId, timeControl });
    } catch (error) {
      this.patch({
        status: 'error',
        error: error instanceof Error ? error.message : 'Falha ao conectar no servidor de partidas.',
      });
      throw error;
    }
  }

  /** Private room by code (creates if empty). */
  async joinRoom(roomCode?: string, timeControl?: TimeControl): Promise<void> {
    this.patch({
      status: 'connecting',
      error: undefined,
      gameOver: undefined,
      opponentConnected: false,
      fen: undefined,
      lastMove: undefined,
      resumed: false,
    });
    try {
      await this.ensureConnected();
      wsClient.send({ type: 'join-room', playerId: this.playerId, roomCode, timeControl });
    } catch (error) {
      this.patch({
        status: 'error',
        error: error instanceof Error ? error.message : 'Falha ao entrar na sala.',
      });
      throw error;
    }
  }

  /** Resume after F5 using sessionStorage. */
  async tryResumeSession(): Promise<boolean> {
    const session = loadMatchSession();
    if (!session) return false;
    this.playerId = session.playerId;
    this.patch({
      status: 'connecting',
      code: session.roomCode,
      color: session.color,
      playerId: session.playerId,
      error: 'Reconectando à partida…',
      opponentConnected: false,
    });
    try {
      await this.ensureConnected();
      wsClient.send({ type: 'rejoin', playerId: this.playerId, roomCode: session.roomCode });
      return true;
    } catch {
      clearMatchSession();
      this.patch({ status: 'error', error: 'Não foi possível reconectar. Entre de novo na fila.' });
      return false;
    }
  }

  makeMove(from: string, to: string, promotion?: string) {
    wsClient.send({
      type: 'make-move',
      playerId: this.playerId,
      move: { from, to, promotion },
    });
  }

  resign() {
    wsClient.send({ type: 'resign', playerId: this.playerId });
  }

  offerDraw() {
    wsClient.send({ type: 'offer-draw', playerId: this.playerId });
  }

  leave() {
    if (wsClient.isConnected) {
      wsClient.send({ type: 'leave', playerId: this.playerId });
    }
    clearMatchSession();
    this.patch({ ...INITIAL, playerId: this.playerId });
  }

  disconnect() {
    this.leave();
    wsClient.disconnect();
  }
}

export const roomManager = new RoomManager();
