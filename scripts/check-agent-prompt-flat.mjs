/**
 * Red-capable check: agent request size must stay flat from opening to middlegame.
 */
import { Chess } from 'chess.js';
import {
  AGENT_MAX_CANDIDATES_FAST,
  buildFallbackTurn,
  buildTurnPrompt,
  candidateLimitForSpeed,
  shortlistAgentMoves,
  SYSTEM_PROMPT,
} from '../src/agent/agentGateway.ts';

const OPENING = new Chess();
const MID = new Chess();
const line = ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7', 'Re1', 'b5', 'Bb3', 'd6', 'c3', 'O-O', 'h3', 'Nb8', 'd4', 'Nbd7'];
for (const san of line) MID.move(san);

function measure(game, label) {
  const all = game.moves({ verbose: true }).map((m) => `${m.from}${m.to}${m.promotion ?? ''}`);
  const short = shortlistAgentMoves(game.fen(), candidateLimitForSpeed('fast'));
  const bigMemory = 'x'.repeat(2_000);
  const prompt = buildTurnPrompt({
    color: game.turn() === 'w' ? 'white' : 'black',
    ply: game.history().length + 1,
    fen: game.fen(),
    legalMoves: short,
    history: game.history().slice(-8),
    privateMemory: bigMemory,
    globalChat: [
      { color: 'white', ply: 1, message: 'a'.repeat(500) },
      { color: 'black', ply: 2, message: 'b'.repeat(500) },
    ],
  });
  const inputChars = SYSTEM_PROMPT.length + prompt.length;
  const enumChars = JSON.stringify(short).length;
  return { label, ply: game.history().length, allCount: all.length, shortCount: short.length, inputChars, enumChars };
}

const opening = measure(OPENING, 'opening');
const mid = measure(MID, 'middlegame-20');

const fallback = buildFallbackTurn({
  color: 'white',
  ply: mid.ply + 1,
  fen: MID.fen(),
  legalMoves: shortlistAgentMoves(MID.fen(), AGENT_MAX_CANDIDATES_FAST),
  history: [],
});
const probe = new Chess(MID.fen());
const fallbackLegal = Boolean(probe.move({
  from: fallback.move.slice(0, 2),
  to: fallback.move.slice(2, 4),
  promotion: fallback.move[4] || undefined,
}));

const shortCapOk = opening.shortCount <= AGENT_MAX_CANDIDATES_FAST && mid.shortCount <= AGENT_MAX_CANDIDATES_FAST;
// Absolute cap: even with huge memory/chat, prompt must stay bounded.
const absoluteCapOk = opening.inputChars < 1_200 && mid.inputChars < 1_200;
const sizeFlatOk = Math.abs(mid.inputChars - opening.inputChars) < 120 && mid.enumChars === opening.enumChars;
const midHadGrowth = mid.allCount > opening.allCount;

console.table([opening, mid]);
console.log({ fallbackMove: fallback.move, fallbackLegal, shortCapOk, absoluteCapOk, sizeFlatOk, midHadGrowth });

if (!shortCapOk || !absoluteCapOk || !sizeFlatOk || !fallbackLegal || !midHadGrowth) {
  console.error('RED: expected shortlist cap, flat bounded prompt, and legal fallback.');
  process.exitCode = 1;
} else {
  console.log('GREEN: prompt/enum stay flat; fallback is legal; shortlist capped.');
}
