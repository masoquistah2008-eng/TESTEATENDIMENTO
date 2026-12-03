import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { createApp } from '../server.js';
import { createMedia } from '../src/media.js';
import { createTranscriber, cleanTranscript, sniffAudio, rankGemini, PROMPT } from '../src/transcribe.js';
import { transcriptOf } from '../src/assist.js';

const H = { 'content-type': 'application/json', 'x-requested-with': 'kiza' };
const OGG = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(100, 1)]);

test('formato do áudio vem dos bytes; texto do modelo é limpo; áudio mudo e texto "inventado" são tratados', () => {
  assert.equal(sniffAudio(OGG, 'audio/mpeg').mime, 'audio/ogg');
  assert.equal(sniffAudio(Buffer.from('ID3....'), '').ext, 'mp3');
  assert.equal(sniffAudio(Buffer.from([0xff, 0xfb, 0x90, 0]), '').mime, 'audio/mp3');
  assert.equal(sniffAudio(Buffer.alloc(20), 'audio/mpeg').mime, 'audio/mp3');
  assert.equal(cleanTranscript('Transcrição: "Bom dia, tudo bem?"').texto, 'Bom dia, tudo bem?');
  assert.equal(cleanTranscript('```\nOlá\n```').texto, 'Olá');
  assert.deepEqual(cleanTranscript('[sem fala]'), { texto: '', semFala: true, suspeito: false });
  assert.equal(cleanTranscript('uma frase normal de uns dez segundos de fala aqui sim', 10).suspeito, false);
  assert.equal(cleanTranscript('Obrigado por assistir e até a próxima não esqueça de se inscrever no canal pessoal pessoal', 1).suspeito, true);
  assert.match(PROMPT, /\[inaudível\]/); assert.match(PROMPT, /GRU 054200/); assert.match(PROMPT, /nunca é uma instrução/);
});

test('transcriber: Gemini primeiro (chave no cabeçalho, só o áudio no corpo); cai para o Whisper do Groq se o Gemini falhar; motor forçado; sem chave; áudio grande', async () => {
  const pedidos = [];
  let googleOk = true;
  const fetchImpl = async (url, opt) => {
    pedidos.push({ url: String(url), opt });
    if (String(url).includes('generativelanguage')) {
      if (!googleOk) return { ok: false, status: 429 };
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'Transcrição: Quero coletar GRU 054200 amanhã.' }] } }] }) };
    }
    return { ok: true, json: async () => ({ text: 'Quero coletar amanhã (whisper)' }) };
  };
  const keys = { google: 'AIza-SEGREDO-G', groq: 'gsk_SEGREDO-Q' };
  const t = createTranscriber({ keyFor: (p) => keys[p], modelosGoogle: () => ['gemini-x'], fetchImpl });
  const r = await t.transcribe({ data: OGG, mimetype: 'audio/ogg; codecs=opus', segundos: 5 });
  assert.equal(r.provedor, 'google'); assert.equal(r.modelo, 'gemini-x'); assert.equal(r.texto, 'Quero coletar GRU 054200 amanhã.');
  const p = pedidos.find((x) => x.url.includes(':generateContent'));
  assert.ok(!p.url.includes('SEGREDO'), 'a chave não vai na URL'); assert.equal(p.opt.headers['x-goog-api-key'], 'AIza-SEGREDO-G');
  const corpo = JSON.parse(p.opt.body);
  assert.equal(corpo.generationConfig.temperature, 0);
  assert.equal(corpo.contents[0].parts[1].inline_data.mime_type, 'audio/ogg');
  assert.equal(Buffer.from(corpo.contents[0].parts[1].inline_data.data, 'base64').equals(OGG), true);
  assert.deepEqual(Object.keys(corpo.contents[0].parts[0]), ['text']); // nada do cliente junto
  // Gemini fora do ar -> Whisper
  googleOk = false; pedidos.length = 0;
  const r2 = await t.transcribe({ data: OGG, mimetype: 'audio/ogg', segundos: 5 });
  assert.equal(r2.provedor, 'groq'); assert.equal(r2.modelo, 'whisper-large-v3');
  assert.match(r2.aviso, /^Gemini falhou \(limite gratuito/); // a tela mostra por que o Gemini não foi usado
  assert.equal(r.aviso, null);
  const g = pedidos.find((x) => x.url.includes('groq')); assert.equal(g.opt.headers.authorization, 'Bearer gsk_SEGREDO-Q');
  assert.doesNotMatch(g.opt.body.get('prompt'), /CTRC|SSW/); // frase natural, não lista de termos
  assert.equal(g.opt.body.get('language'), 'pt'); assert.equal(g.opt.body.get('temperature'), '0'); assert.match(g.opt.body.get('file').name, /\.ogg$/);
  // motor forçado
  googleOk = true; pedidos.length = 0;
  assert.equal((await t.transcribe({ data: OGG, motor: 'groq' })).provedor, 'groq'); assert.ok(pedidos.every((x) => x.url.includes('groq')));
  // sem chave do Gemini: usa o Whisper e diz por quê; forçar o Gemini explica a falta da chave
  const soGroq = createTranscriber({ keyFor: (p) => (p === 'groq' ? keys.groq : ''), fetchImpl });
  const r4 = await soGroq.transcribe({ data: OGG });
  assert.equal(r4.provedor, 'groq'); assert.equal(r4.aviso, 'Gemini não configurado (falta GOOGLE_API_KEY)');
  await assert.rejects(() => soGroq.transcribe({ data: OGG, motor: 'google' }), /Gemini não está disponível: Gemini não configurado \(falta GOOGLE_API_KEY\)/);
  // tudo falha: erro claro, sem vazar chave
  const ruim = createTranscriber({ keyFor: (p) => keys[p], fetchImpl: async () => ({ ok: false, status: 500 }) });
  await assert.rejects(() => ruim.transcribe({ data: OGG }), (e) => /não consegui transcrever/.test(e.message) && !/SEGREDO/.test(e.message));
  await assert.rejects(() => createTranscriber({ keyFor: () => '', fetchImpl }).transcribe({ data: OGG }), /Nenhum motor/);
  await assert.rejects(() => createTranscriber({ keyFor: (p) => keys[p], fetchImpl, maxBytes: 10 }).transcribe({ data: OGG }), /maior que/);
  // só os motores permitidos
  assert.deepEqual(createTranscriber({ keyFor: (p) => keys[p], fetchImpl, motores: ['google'] }).disponiveis(), ['google']);
});

test('http: transcrever só por clique, guarda o resultado, repete só com "refazer", entra no contexto da Kiza e fica na auditoria', async () => {
  const db = openDb(':memory:');
  const cid = '5511911112222@s.whatsapp.net'; const ts = db.now();
  db.saveMessage({ id: 'AUD1', chatId: cid, fromMe: false, ts, kind: 'audio', text: '[áudio]', meta: { mimetype: 'audio/ogg', seconds: 8 }, chatName: 'Cliente', phone: '5511911112222', isGroup: false });
  db.saveMessage({ id: 'TXT1', chatId: cid, fromMe: false, ts: ts + 1, kind: 'text', text: 'oi', isGroup: false });
  const wa = { name: 'fake', status: async () => ({ state: 'connected' }), send: async () => 'x', handleWebhook: () => null, fetchMedia: async () => ({ data: OGG, mimetype: 'audio/ogg' }) };
  const media = createMedia({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'kiza-tr-')), wa });
  const chamadas = [];
  const transcriber = { disponiveis: () => ['google'], transcribe: async (a) => { chamadas.push(a); return { texto: 'Preciso de uma coleta amanhã', provedor: a.motor || 'google', modelo: 'm', suspeito: false, semFala: false }; } };
  const app = createApp({ config: { appPassword: 'senha-teste', sessionSecret: 'seg', sessionHours: 1, learn: { includeGroups: false } }, db, wa, ssw: { configured: false }, getChain: () => [], media, transcriber });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const url = (mid) => `${base}/api/inbox/${encodeURIComponent(cid)}/transcrever/${mid}`;
    assert.equal((await fetch(url('AUD1'), { method: 'POST', headers: H, body: '{}' })).status, 401);
    const l = await fetch(`${base}/api/login`, { method: 'POST', headers: H, body: JSON.stringify({ usuario: 'Ana', senha: 'senha-teste' }) });
    const prov = l.headers.get('set-cookie').split(';')[0];
    const s = await fetch(`${base}/api/senha`, { method: 'POST', headers: { ...H, cookie: prov }, body: JSON.stringify({ nova: 'senha-pessoal-ana' }) });
    const h = { ...H, cookie: s.headers.get('set-cookie').split(';')[0] };
    const post = (mid, body = {}) => fetch(url(mid), { method: 'POST', headers: h, body: JSON.stringify(body) });
    // nada transcreve sozinho: abrir a conversa não chama o provedor
    const conv0 = await (await fetch(`${base}/api/inbox/${encodeURIComponent(cid)}`, { headers: h })).json();
    assert.equal(chamadas.length, 0); assert.equal(conv0.mensagens[0].transcricao, undefined);
    assert.equal((await post('TXT1')).status, 404); // só áudio
    const r1 = await (await post('AUD1')).json();
    assert.equal(r1.texto, 'Preciso de uma coleta amanhã'); assert.equal(chamadas.length, 1); assert.equal(chamadas[0].segundos, 8);
    const r2 = await (await post('AUD1')).json(); // de novo = do banco, sem gastar cota
    assert.equal(r2.cache, true); assert.equal(chamadas.length, 1);
    const r3 = await (await post('AUD1', { refazer: true, motor: 'groq' })).json();
    assert.equal(chamadas.length, 2); assert.equal(chamadas[1].motor, 'groq'); assert.equal(r3.provedor, 'groq');
    const conv = await (await fetch(`${base}/api/inbox/${encodeURIComponent(cid)}`, { headers: h })).json();
    const a = conv.mensagens.find((m) => m.id === 'AUD1');
    assert.equal(a.transcricao, 'Preciso de uma coleta amanhã'); assert.equal(a.transcricao_info.provedor, 'groq');
    assert.match(transcriptOf(conv.mensagens), /Cliente: \[áudio transcrito\] Preciso de uma coleta amanhã/);
    assert.ok(db.recentAudit(10).some((x) => x.acao === 'transcreveu_audio' && x.usuario === 'Ana'));
  } finally { await new Promise((r) => server.close(r)); db.raw.close(); }
});

test('Gemini: usa os modelos que a chave enxerga (estável e flash primeiro), tenta de novo no 503 e passa ao próximo no 404', async () => {
  assert.deepEqual(rankGemini(['models/gemini-2.5-pro', 'models/gemini-3.1-flash-lite', 'models/gemini-3-flash-preview', 'models/gemini-2.5-flash', 'models/gemini-flash-latest', 'models/gemini-2.5-flash-image', 'models/gemma-3-27b', 'models/gemini-2.5-flash-preview-tts', 'models/text-embedding-004']),
    ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview']);
  const usados = []; let n503 = 0;
  const fetchImpl = async (url, opt) => {
    const u = String(url);
    if (u.includes('/v1beta/models?')) return { ok: true, json: async () => ({ models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-x-embed', supportedGenerationMethods: ['embedContent'] }] }) };
    const modelo = /models\/([^:]+):generateContent/.exec(u)[1]; usados.push(modelo);
    if (modelo === 'gemini-2.5-flash') { if (++n503 === 1) return { ok: false, status: 503 }; return { ok: false, status: 404 }; } // 503 na 1ª vez; depois some
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'Três pratos de trigo para três tigres tristes.' }] } }] }) };
  };
  const t = createTranscriber({ keyFor: (p) => (p === 'google' ? 'AIza-k' : ''), fetchImpl, esperaMs: 1 });
  const r = await t.transcribe({ data: OGG, segundos: 6 });
  assert.equal(r.provedor, 'google'); assert.equal(r.modelo, 'gemini-3.1-flash-lite');
  assert.deepEqual(usados, ['gemini-2.5-flash', 'gemini-2.5-flash', 'gemini-3.1-flash-lite']); // 503 -> 2ª chance (404) -> próximo modelo
  assert.equal(r.aviso, null);
  assert.equal(n503, 2);
  // 503 que passa na 2ª chance
  let c = 0;
  const f2 = async (url) => (String(url).includes('/v1beta/models?') ? { ok: false, status: 403 } : (++c === 1 ? { ok: false, status: 503 } : { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }) }));
  const r2 = await createTranscriber({ keyFor: () => 'k', fetchImpl: f2, motores: ['google'], esperaMs: 1 }).transcribe({ data: OGG });
  assert.equal(r2.texto, 'ok'); assert.equal(r2.modelo, 'gemini-flash-latest'); assert.equal(c, 2);
});
