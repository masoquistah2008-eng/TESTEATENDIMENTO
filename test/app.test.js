import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createAuth } from '../src/auth.js';
import { buildChain, describeChain } from '../src/llm/providers.js';
import { createTools } from '../src/tools.js';
import { buildTranscript } from '../src/learn.js';
import { describeMessage } from '../src/whatsapp/baileys.js';
import { parseStatus, parseWebhook } from '../src/whatsapp/uazapi.js';
import { createApp } from '../server.js';

const mem = () => openDb(':memory:');

test('banco: dedup de mensagens, busca e conversas', () => {
  const db = mem();
  const m = { id: 'A1', chatId: '5511999990000@s.whatsapp.net', fromMe: false, ts: 1000, text: 'Bom dia, coleta NF 12345', chatName: 'Cliente X', phone: '5511999990000' };
  assert.equal(db.saveMessage(m), true);
  assert.equal(db.saveMessage(m), false); // mesmo id = ignorado
  db.saveMessage({ ...m, id: 'A2', fromMe: true, ts: 1010, text: 'Coleta GRU 1' });
  assert.equal(db.searchMessages('coleta 12345').length, 1);
  assert.equal(db.searchMessages('100%').length, 0); // % não vira curinga
  const [c] = db.listChats();
  assert.equal(c.last_from_me, 1);
  assert.equal(db.stats().mensagens, 2);
});

test('banco: aprovação só decide uma vez', () => {
  const db = mem();
  db.saveMessage({ id: '1', chatId: 'c@s.whatsapp.net', ts: 1, text: 'oi' });
  const id = db.addOutbox('c@s.whatsapp.net', 'Olá', 'teste');
  assert.equal(db.decideOutbox(id, 'sending'), true);
  assert.equal(db.decideOutbox(id, 'sending'), false);
  assert.equal(db.finishOutbox(id, 'sent'), true);
  assert.equal(db.listOutbox('pending').length, 0);
});

test('auth: token assinado, adulterado e expirado', () => {
  const a = createAuth({ password: 'x', secret: 's3', hours: 1 });
  const req = (tok) => ({ headers: { cookie: `kiza_session=${encodeURIComponent(tok)}` } });
  let cookie;
  a.login({ ip: '1.1.1.1', body: { senha: 'x' }, secure: true }, { setHeader: (_k, v) => { cookie = v; }, json() {}, status() { return this; } });
  const tok = decodeURIComponent(cookie.split(';')[0].split('=')[1]);
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /Secure/); assert.match(cookie, /SameSite=Strict/);
  assert.equal(a.isAuthenticated(req(tok)), true);
  assert.equal(a.isAuthenticated(req(tok.slice(0, -2) + 'xx')), false);
  const old = createAuth({ password: 'x', secret: 's3', hours: -1 });
  let c2; old.login({ ip: '2.2.2.2', body: { senha: 'x' } }, { setHeader: (_k, v) => { c2 = v; }, json() {}, status() { return this; } });
  assert.equal(a.isAuthenticated(req(decodeURIComponent(c2.split(';')[0].split('=')[1]))), false);
});

test('auth: bloqueia após 5 senhas erradas', () => {
  const a = createAuth({ password: 'certa', secret: 's', hours: 1 });
  const res = () => { const r = { code: 0, status(c) { r.code = c; return r; }, json() {}, setHeader() {} }; return r; };
  for (let i = 0; i < 5; i++) a.login({ ip: '9.9.9.9', body: { senha: 'errada' } }, res());
  const r = res(); a.login({ ip: '9.9.9.9', body: { senha: 'certa' } }, r);
  assert.equal(r.code, 429);
});

test('cérebro: cadeia compatível com as variáveis da Kiza', () => {
  assert.deepEqual(buildChain({}), []);
  const c = buildChain({ CEREBRO_PROVEDOR: 'anthropic', CEREBRO_API_KEY: 'k1' });
  assert.deepEqual(c, [{ provider: 'anthropic', model: 'claude-opus-5-5', apiKey: 'k1' }]);
  const g = buildChain({ CEREBRO_PROVEDOR: 'groq', CEREBRO_MODELO: 'm1', CEREBRO_API_KEY: 'kg', CEREBRO_FALLBACKS: 'openrouter:vendor/model:free, google:gem-1, semchave:x', OPENROUTER_API_KEY: 'ko', GOOGLE_API_KEY: 'kgo' });
  assert.deepEqual(g.map((x) => `${x.provider}:${x.model}`), ['groq:m1', 'openrouter:vendor/model:free', 'google:gem-1']);
  assert.equal(describeChain(g).principal, 'groq:m1');
  assert.ok(!JSON.stringify(describeChain(g)).includes('kg')); // nunca mostra chave
  assert.match(describeChain([], { CEREBRO_PROVEDOR: 'groq' }).aviso, /CEREBRO_MODELO/);
});

test('ferramentas: propor_envio cria rascunho, ensinamento salva, id inválido falha', async () => {
  const db = mem();
  db.saveMessage({ id: '1', chatId: 'c@s.whatsapp.net', ts: 5, text: 'Chegada na filial?', chatName: 'Maria' });
  const t = createTools({ db, ssw: { configured: false } });
  assert.ok(!t.defs.some((d) => d.name === 'consultar_nota_ssw'));
  const out = await t.execute('propor_envio', { chat_id: 'c@s.whatsapp.net', texto: 'Chega hoje.', motivo: 'rastreio' });
  assert.match(out, /NÃO foi enviado/);
  assert.equal(db.listOutbox('pending').length, 1);
  await t.execute('salvar_ensinamento', { titulo: 'Prazo GRU', conteudo: '2 dias úteis' });
  assert.equal(db.listNotes().length, 1);
  await assert.rejects(() => t.execute('propor_envio', { chat_id: 'nao-existe', texto: 'x' }));
  const lista = JSON.parse(await t.execute('listar_conversas', { so_sem_resposta: true }));
  assert.equal(lista[0].nome, 'Maria');
});

test('aprendizado: transcrição anonimiza (sem telefone/nome)', () => {
  const txt = buildTranscript([
    { chat_id: '5511999990000@s.whatsapp.net', from_me: 0, ts: 1, text: 'Quero coletar' },
    { chat_id: '5511999990000@s.whatsapp.net', from_me: 1, ts: 2, text: 'Coleta GRU 1' },
  ]);
  assert.match(txt, /### Conversa 1/);
  assert.ok(!txt.includes('5511999990000'));
});

test('baileys: descreve tipos de mensagem', () => {
  assert.deepEqual(describeMessage({ conversation: 'oi' }), { kind: 'text', text: 'oi' });
  assert.equal(describeMessage({ documentMessage: { fileName: 'nf.pdf' } }).text, '[documento: nf.pdf]');
  assert.equal(describeMessage({ reactionMessage: {} }), null);
});

test('uazapi: status em lista branca e webhook tolerante', () => {
  const s = parseStatus({ instance: { status: 'connected', owner: '5583999999999', token: 'SEGREDO' }, status: { connected: true, loggedIn: true } });
  assert.deepEqual(s, { state: 'connected', qr: null, me: '5583999999999' });
  assert.ok(!JSON.stringify(s).includes('SEGREDO'));
  assert.throws(() => parseStatus({ foo: 1 }));
  const w = parseWebhook({ EventType: 'messages', message: { chatid: '5511@s.whatsapp.net', messageid: 'X1', text: 'oi', fromMe: false, senderName: 'Ana', messageTimestamp: 1700000000000 } });
  assert.equal(w.text, 'oi'); assert.equal(w.ts, 1700000000);
  assert.equal(parseWebhook({ EventType: 'presence', message: {} }), null);
});

// ---------- HTTP ----------
async function withServer(fn, over = {}) {
  const db = mem();
  const sent = [];
  const wa = { name: 'fake', status: async () => ({ driver: 'fake', state: 'qr', qr: 'data:image/png;base64,AAAA', me: null, error: null }), connect: async () => ({}), disconnect: async () => {}, send: async (id, text) => { sent.push([id, text]); }, handleWebhook: () => null };
  const config = { appPassword: 'senha-teste', sessionSecret: 'seg', sessionHours: 1, learn: { includeGroups: false } };
  const app = createApp({ config, db, wa, ssw: { configured: false }, getChain: () => [], ...over });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn({ base, db, sent }); } finally { await new Promise((r) => server.close(r)); }
}
const H = { 'content-type': 'application/json', 'x-requested-with': 'kiza' };
async function login(base) {
  const r = await fetch(`${base}/api/login`, { method: 'POST', headers: H, body: JSON.stringify({ senha: 'senha-teste' }) });
  return r.headers.get('set-cookie').split(';')[0];
}

test('http: tudo exige login; login certo libera; CSRF barrado', async () => {
  await withServer(async ({ base }) => {
    assert.equal((await fetch(`${base}/api/status`)).status, 401);
    assert.equal((await fetch(`${base}/api/conversas`)).status, 401);
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const bad = await fetch(`${base}/api/login`, { method: 'POST', headers: H, body: JSON.stringify({ senha: 'errada' }) });
    assert.equal(bad.status, 401);
    const cookie = await login(base);
    const ok = await fetch(`${base}/api/status`, { headers: { cookie } });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.whatsapp.state, 'qr'); assert.equal(body.ia.configurado, false);
    const noCsrf = await fetch(`${base}/api/notas`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ titulo: 'a', conteudo: 'b' }) });
    assert.equal(noCsrf.status, 403);
    const chat = await fetch(`${base}/api/chat`, { method: 'POST', headers: { ...H, cookie }, body: JSON.stringify({ mensagem: 'oi' }) });
    assert.equal(chat.status, 400); // IA não configurada
  });
});

test('http: aprovar envia uma única vez; recusar não envia', async () => {
  await withServer(async ({ base, db, sent }) => {
    db.saveMessage({ id: '1', chatId: 'c@s.whatsapp.net', ts: 1, text: 'oi' });
    const a = db.addOutbox('c@s.whatsapp.net', 'Texto A', 'x');
    const b = db.addOutbox('c@s.whatsapp.net', 'Texto B', 'x');
    const cookie = await login(base);
    const h = { ...H, cookie };
    const r1 = await fetch(`${base}/api/aprovacoes/${a}/aprovar`, { method: 'POST', headers: h, body: JSON.stringify({ texto: 'Texto A editado' }) });
    assert.equal(r1.status, 200);
    const r2 = await fetch(`${base}/api/aprovacoes/${a}/aprovar`, { method: 'POST', headers: h, body: '{}' });
    assert.equal(r2.status, 409);
    await fetch(`${base}/api/aprovacoes/${b}/recusar`, { method: 'POST', headers: h, body: '{}' });
    assert.deepEqual(sent, [['c@s.whatsapp.net', 'Texto A editado']]);
  });
});

test('backup: gera arquivo legível e respeita a retenção', async () => {
  const { backupNow } = await import('../src/backup.js');
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiza-bk-'));
  try {
    const db = openDb(path.join(dir, 'kiza-atendimento.db'));
    db.saveMessage({ id: '1', chatId: 'c@s.whatsapp.net', ts: 1, text: 'olá' });
    fs.mkdirSync(path.join(dir, 'backups'));
    for (const n of ['200001010000', '200001020000', '200001030000']) fs.writeFileSync(path.join(dir, 'backups', `kiza-atendimento-${n}.db`), 'x');
    const file = await backupNow(db, dir, 2);
    const left = fs.readdirSync(path.join(dir, 'backups'));
    assert.equal(left.length, 2); // mantém só os 2 mais novos (inclui o recém-criado)
    assert.ok(left.includes(path.basename(file)));
    const copy = new DatabaseSync(file);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1);
    copy.close(); db.raw.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cérebro: CEREBRO_PROVEDOR vazio deduz o provedor pelo formato da chave (caso da Kiza)', () => {
  const env = { CEREBRO_PROVEDOR: '', CEREBRO_MODELO: '', CEREBRO_API_KEY: 'sk-ant-usr-exemplo', GROQ_API_KEY: 'gsk_exemplo' };
  assert.deepEqual(buildChain(env), [{ provider: 'anthropic', model: 'claude-opus-5-5', apiKey: 'sk-ant-usr-exemplo' }]);
  assert.equal(buildChain({ CEREBRO_API_KEY: 'gsk_x', CEREBRO_MODELO: 'm' })[0].provider, 'groq');
});
