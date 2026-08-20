/**
 * Persist online match identity across F5 (sessionStorage).
 */

export type MatchSession = {
  playerId: string;
  roomCode: string;
  color: 'white' | 'black';
  savedAt: number;
};

const KEY = 'chesscam-online-match-v1';
const MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2h

function randomId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function getOrCreatePlayerId(): string {
  try {
    const existing = sessionStorage.getItem('chesscam-player-id');
    if (existing && existing.length >= 8) return existing;
    const id = randomId();
    sessionStorage.setItem('chesscam-player-id', id);
    return id;
  } catch {
    return randomId();
  }
}

export function saveMatchSession(session: Omit<MatchSession, 'savedAt'>) {
  try {
    const payload: MatchSession = { ...session, savedAt: Date.now() };
    sessionStorage.setItem(KEY, JSON.stringify(payload));
  } catch {
    // private mode / quota
  }
}

export function loadMatchSession(): MatchSession | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as MatchSession;
    if (!data?.roomCode || !data?.playerId || !data?.color) return null;
    if (Date.now() - (data.savedAt || 0) > MAX_AGE_MS) {
      clearMatchSession();
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export function clearMatchSession() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}
