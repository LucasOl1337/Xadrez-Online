import assert from 'node:assert/strict';
import { askChessAgent, buildFallbackTurn } from '../src/agent/agentGateway.ts';

const encoder = new TextEncoder();
let capturedRequest;
const authoredPrivate = 'Sacrifico espaço agora.\nDepois quero transformar a tensão em ataque — sem seguir receita.';
const authoredGlobal = 'Você vai aceitar a complicação?';
const argumentsJson = JSON.stringify({
  move: 'e2e4',
  privateMessage: authoredPrivate,
  globalMessage: authoredGlobal,
});
const splitAt = Math.floor(argumentsJson.length / 2);

globalThis.fetch = async (_url, init) => {
  capturedRequest = JSON.parse(String(init?.body));
  const events = [argumentsJson.slice(0, splitAt), argumentsJson.slice(splitAt)]
    .map((argumentsPart) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: argumentsPart } }] } }] })}\n\n`)
    .join('');
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`${events}data: ${JSON.stringify({ usage: { prompt_tokens: 91, completion_tokens: 37 } })}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

const turn = await askChessAgent(
  { baseUrl: 'https://router.test', apiKey: 'secret', route: 'independent-model' },
  {
    color: 'white',
    ply: 1,
    fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    legalMoves: ['e2e4'],
    history: [],
    privateMemory: '',
    globalChat: [],
  },
);

assert.equal(turn.move, 'e2e4');
assert.equal(turn.private, authoredPrivate, 'ChessCam must preserve the model-authored private message verbatim');
assert.equal(turn.global, authoredGlobal, 'ChessCam must preserve the model-authored global message verbatim');
assert.equal(turn.inputTokens, 91);
assert.equal(turn.outputTokens, 37);

const systemPrompt = capturedRequest.messages?.find((message) => message.role === 'system')?.content ?? '';
assert.doesNotMatch(systemPrompt, /opponentPlan|opponentPrediction|longTermStrategy|adaptations|O que vou fazer|Meu objetivo/i);
assert.match(systemPrompt, /liberdade/i);
assert.ok(capturedRequest.temperature >= 0.7, 'temperature must allow variation between agents');
assert.ok(capturedRequest.max_output_tokens >= 256, 'models need enough output budget to write in their own voice');

const properties = capturedRequest.tools?.[0]?.function?.parameters?.properties ?? {};
assert.equal(properties.privateMessage?.type, 'string');
assert.equal(properties.globalMessage?.type, 'string');
assert.equal(properties.privateMessage?.enum, undefined, 'the model message must not be selected from canned options');

const fallback = buildFallbackTurn({
  color: 'white',
  ply: 1,
  fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  legalMoves: ['e2e4'],
  history: [],
});
assert.equal(fallback.private, '', 'technical fallback must not impersonate the selected model');
assert.equal(fallback.global, '', 'technical fallback must not speak in the selected model’s name');

console.log('GREEN: the gateway preserves each model’s freely authored message without a five-field template.');
