import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { contextWindow, generateLearnCards, transcriptOf } from '../src/assist.js';

// Kiza-Learn: a carta precisa mostrar (e a IA precisa ler) a conversa toda do atendimento, não só as últimas mensagens.
const C = '5511911112222@s.whatsapp.net';
const msg = (id, ts, from_me, text) => ({ id, ts, from_me, text });

test('contextWindow: vai até o começo do atendimento, corta em pausa longa e respeita o orçamento', () => {
  const t = 1_700_000_000;
  const velha = [msg('a', t - 3 * 86400, 0, 'conversa de 3 dias atrás'), msg('b', t - 3 * 86400 + 60, 1, 'resposta antiga')];
  const hoje = Array.from({ length: 20 }, (_, k) => msg('h' + k, t + k * 60, k % 2, 'mensagem ' + k));
  const all = [...velha, ...hoje];
  const i = all.length - 1;
  const w = contextWindow(all, i);
  assert.equal(w[0].id, 'h0', 'começa no início do atendimento de hoje (a pausa de dias separa o anterior)');
  assert.equal(w.length, 20); assert.equal(w.at(-1).id, 'h19');
  assert.equal(contextWindow(all, i, { maxMsgs: 5 }).length, 5);                 // orçamento de mensagens: mantém as mais recentes
  assert.equal(contextWindow(all, i, { maxMsgs: 5 }).at(-1).id, 'h19');
  const longas = Array.from({ length: 10 }, (_, k) => msg('l' + k, t + k, 0, 'x'.repeat(1500)));
  assert.ok(contextWindow(longas, 9, { maxChars: 4000 }).length < 10);           // orçamento de caracteres
  assert.equal(contextWindow(longas, 0).length, 1);
});

test('transcriptOf com quebras: formulário e endereço não viram uma linha só', () => {
  const m = [msg('1', 1_700_000_000, 0, 'Endereço:\nRua A, 10\nCEP 08441-060')];
  assert.match(transcriptOf(m, 700, { quebras: true }), /Endereço: ⏎ Rua A, 10 ⏎ CEP 08441-060/);
  assert.ok(!transcriptOf(m).includes('⏎'));
});

test('Kiza-Learn: só pergunta no fim de uma sequência do cliente e a carta guarda a conversa inteira (com quebras de linha)', async () => {
  const db = openDb(':memory:'); const t = db.now() - 5000;
  const add = (id, k, fromMe, text) => db.saveMessage({ id, chatId: C, ts: t + k * 60, fromMe, text, chatName: 'Cliente' });
  add('m1', 0, false, 'Bom dia, quero agendar uma coleta');
  add('m2', 1, true, 'Olá, Bom dia! Pode me passar os dados?');
  add('m3', 2, false, 'Rua Novo Cruzeiro, 3\nJd. Robru\nCEP 08441-060');   // início da sequência do cliente
  add('m4', 3, false, 'Peso 85 kg, 2 volumes');                            // fim da sequência -> é esta que vira pergunta
  add('m5', 4, true, 'Coleta registrada!');
  const cands = db.learnCandidates(50);
  assert.deepEqual(cands.map((c) => c.msg_id).sort(), ['m1', 'm4'], 'm3 não: o cliente ainda não tinha terminado de escrever');
  const prompts = [];
  const runFn = async ({ history }) => { prompts.push(history[0].content); return '{"entendi":"Cliente quer coleta","resposta":"Ok"}'; };
  const n = await generateLearnCards({ db, chain: [{ provider: 'x' }], tools: { defs: [], execute: async () => ({}) }, n: 5, runFn });
  assert.equal(n, 2);
  const card = db.listLearnCards('pending', 10).find((c) => c.msg_id === 'm4');
  const lines = card.contexto.split('\n');
  assert.equal(lines.length, 4, 'm1..m4: a conversa toda até a mensagem em análise');
  assert.match(lines[0], /Bom dia, quero agendar uma coleta/);   // o começo da conversa não fica de fora
  assert.match(lines[2], /Rua Novo Cruzeiro, 3 ⏎ Jd\. Robru ⏎ CEP 08441-060/);
  assert.match(lines[3], /Peso 85 kg/);
  const pm4 = prompts.find((p) => p.includes('Peso 85 kg'));
  assert.ok(pm4.includes('Bom dia, quero agendar') && pm4.includes('CEP 08441-060'), 'a IA também lê a conversa inteira');
  assert.equal(card.real_reply, 'Coleta registrada!');
  db.raw.close();
});
