import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createAuth, hashPassword, checkPassword } from '../src/auth.js';
import { buildChain, describeChain } from '../src/llm/providers.js';
import { pickModel, listModels } from '../src/llm/models.js';
import { createBrain } from '../src/llm/brain.js';
import { createRastreio } from '../src/rastreio.js';
import { createOwnerChannel, parseNumbers, sameNumber } from '../src/owner.js';
import { createUazapiDriver } from '../src/whatsapp/uazapi.js';
import { createTools } from '../src/tools.js';
import { buildTranscript } from '../src/learn.js';
import { describeMessage } from '../src/whatsapp/baileys.js';
import { parseStatus, parseWebhook } from '../src/whatsapp/uazapi.js';
import { createApp } from '../server.js';
import { buildSystem } from '../src/kiza.js';
import { createDrafter } from '../src/drafter.js';
import { analyzeChat, generateLearnCards, parseJsonLoose } from '../src/assist.js';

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

test('auth: token assinado, adulterado e expirado (cookie guarda a pessoa)', () => {
  const db = mem();
  const a = createAuth({ password: 'x', secret: 's3', hours: 1, db });
  const req = (tok) => ({ headers: { cookie: `kiza_session=${encodeURIComponent(tok)}` } });
  let cookie; let body;
  a.login({ ip: '1.1.1.1', body: { usuario: 'Luiz', senha: 'x' }, secure: true }, { setHeader: (_k, v) => { cookie = v; }, json(b) { body = b; }, status() { return this; } });
  const tok = decodeURIComponent(cookie.split(';')[0].split('=')[1]);
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /Secure/); assert.match(cookie, /SameSite=Strict/);
  assert.deepEqual(body, { ok: true, usuario: 'Luiz', trocarSenha: true }); // chave-mestra: obriga a criar senha própria
  assert.deepEqual(a.session(req(tok)), { usuario: 'Luiz', trocarSenha: true });
  assert.equal(a.isAuthenticated(req(tok.slice(0, -2) + 'xx')), false);
  const old = createAuth({ password: 'x', secret: 's3', hours: -1, db });
  let c2; old.login({ ip: '2.2.2.2', body: { usuario: 'Luiz', senha: 'x' } }, { setHeader: (_k, v) => { c2 = v; }, json() {}, status() { return this; } });
  assert.equal(a.isAuthenticated(req(decodeURIComponent(c2.split(';')[0].split('=')[1]))), false);
  db.raw.close();
});

test('auth: bloqueia após 5 senhas erradas', () => {
  const db = mem();
  const a = createAuth({ password: 'certa', secret: 's', hours: 1, db });
  const res = () => { const r = { code: 0, status(c) { r.code = c; return r; }, json() {}, setHeader() {} }; return r; };
  for (let i = 0; i < 5; i++) a.login({ ip: '9.9.9.9', body: { usuario: 'Luiz', senha: 'errada' } }, res());
  const r = res(); a.login({ ip: '9.9.9.9', body: { usuario: 'Luiz', senha: 'certa' } }, r);
  assert.equal(r.code, 429);
  db.raw.close();
});

test('auth: senha pessoal usa scrypt com sal (nunca a senha em claro) e confere certo/errado', () => {
  const h1 = hashPassword('minha-senha-123'); const h2 = hashPassword('minha-senha-123');
  assert.match(h1, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.notEqual(h1, h2); // sal diferente
  assert.ok(!h1.includes('minha-senha'));
  assert.equal(checkPassword('minha-senha-123', h1), true);
  assert.equal(checkPassword('minha-senha-124', h1), false);
  assert.equal(checkPassword('qualquer', ''), false);
  assert.equal(checkPassword('qualquer', 'lixo$a$b'), false);
});

test('cérebro: cadeia compatível com as variáveis da Kiza', () => {
  assert.deepEqual(buildChain({}), []);
  const c = buildChain({ CEREBRO_PROVEDOR: 'anthropic', CEREBRO_API_KEY: 'k1', CEREBRO_SO_GRATIS: '0' });
  assert.deepEqual(c, [{ provider: 'anthropic', model: 'claude-opus-5-5', apiKey: 'k1' }]);
  const g = buildChain({ CEREBRO_PROVEDOR: 'groq', CEREBRO_MODELO: 'm1', CEREBRO_API_KEY: 'kg', CEREBRO_FALLBACKS: 'openrouter:vendor/model:free, google:gem-1, semchave:x', OPENROUTER_API_KEY: 'ko', GOOGLE_API_KEY: 'kgo' });
  assert.deepEqual(g.map((x) => `${x.provider}:${x.model}`), ['groq:m1', 'openrouter:vendor/model:free', 'google:gem-1']);
  assert.equal(describeChain(g).principal, 'groq:m1');
  assert.ok(!JSON.stringify(describeChain(g)).includes('kg')); // nunca mostra chave
  assert.match(describeChain([], { CEREBRO_PROVEDOR: 'groq' }).aviso, /CEREBRO_PROVEDOR|Cérebro/);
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
/** Entra como `usuario` pelo caminho real: chave-mestra (APP_PASSWORD) -> cria a senha pessoal -> cookie definitivo. */
async function login(base, usuario = 'Luiz') {
  const r = await fetch(`${base}/api/login`, { method: 'POST', headers: H, body: JSON.stringify({ usuario, senha: 'senha-teste' }) });
  const provisorio = r.headers.get('set-cookie').split(';')[0];
  const s = await fetch(`${base}/api/senha`, { method: 'POST', headers: { ...H, cookie: provisorio }, body: JSON.stringify({ nova: 'senha-pessoal-' + usuario }) });
  return s.headers.get('set-cookie').split(';')[0];
}

test('http: tudo exige login; login certo libera; CSRF barrado', async () => {
  await withServer(async ({ base }) => {
    assert.equal((await fetch(`${base}/api/status`)).status, 401);
    assert.equal((await fetch(`${base}/api/conversas`)).status, 401);
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const bad = await fetch(`${base}/api/login`, { method: 'POST', headers: H, body: JSON.stringify({ usuario: 'Luiz', senha: 'errada' }) });
    assert.equal(bad.status, 401);
    assert.equal((await fetch(`${base}/api/login`, { method: 'POST', headers: H, body: JSON.stringify({ senha: 'senha-teste' }) })).status, 401); // sem nome não entra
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
    db.saveMessage({ id: '2', chatId: 'd@s.whatsapp.net', ts: 1, text: 'oi' });
    const b = db.addOutbox('d@s.whatsapp.net', 'Texto B', 'x');
    const mesmaConversa = db.addOutbox('c@s.whatsapp.net', 'Outro rascunho da mesma conversa', 'x');
    const cookie = await login(base);
    const h = { ...H, cookie };
    const r1 = await fetch(`${base}/api/aprovacoes/${a}/aprovar`, { method: 'POST', headers: h, body: JSON.stringify({ texto: 'Texto A editado' }) });
    assert.equal(r1.status, 200);
    const r2 = await fetch(`${base}/api/aprovacoes/${a}/aprovar`, { method: 'POST', headers: h, body: '{}' });
    assert.equal(r2.status, 409);
    await fetch(`${base}/api/aprovacoes/${b}/recusar`, { method: 'POST', headers: h, body: '{}' });
    assert.deepEqual(sent, [['c@s.whatsapp.net', 'Texto A editado']]);
    // rastro: quem decidiu, mensagem gravada na conversa com o nome de quem aprovou, histórico e auditoria
    assert.equal(db.getOutbox(a).decided_by, 'Luiz'); assert.equal(db.getOutbox(a).status, 'sent'); assert.ok(db.getOutbox(a).sent_msg_id);
    assert.equal(db.getOutbox(b).decided_by, 'Luiz'); assert.equal(db.getOutbox(b).status, 'rejected');
    assert.equal(db.getOutbox(mesmaConversa).status, 'obsolete'); // a conversa andou: rascunho antigo dela não pode mais ser aprovado
    assert.equal((await fetch(`${base}/api/aprovacoes/${mesmaConversa}/aprovar`, { method: 'POST', headers: h, body: '{}' })).status, 409);
    const ultima = db.getMessages('c@s.whatsapp.net').at(-1);
    assert.equal(ultima.text, 'Texto A editado'); assert.equal(ultima.from_me, 1); assert.equal(ultima.sender_name, 'Luiz');
    const hist = await fetch(`${base}/api/aprovacoes?status=historico`, { headers: h }).then((r) => r.json());
    assert.deepEqual(hist.filter((x) => x.status !== 'obsolete').map((x) => [x.id, x.status, x.decided_by]).sort(), [[a, 'sent', 'Luiz'], [b, 'rejected', 'Luiz']].sort());
    assert.deepEqual((await fetch(`${base}/api/auditoria`, { headers: h }).then((r) => r.json())).map((x) => x.acao).filter((x) => /envio/.test(x)).sort(), ['aprovou_envio', 'recusou_envio']);
  });
});

test('http: login por pessoa (chave-mestra só para criar a senha própria; troca derruba sessões; equipe controla o acesso)', async () => {
  await withServer(async ({ base, db }) => {
    const post = (p, body, cookie) => fetch(`${base}${p}`, { method: 'POST', headers: cookie ? { ...H, cookie } : H, body: JSON.stringify(body) });
    const get = (p, cookie) => fetch(`${base}${p}`, { headers: cookie ? { cookie } : {} });
    // 1) primeiro acesso com a chave-mestra: só consegue definir a senha
    const r1 = await post('/api/login', { usuario: ' Luiz ', senha: 'senha-teste' });
    assert.equal(r1.status, 200); assert.deepEqual(await r1.json(), { ok: true, usuario: 'Luiz', trocarSenha: true });
    const prov = r1.headers.get('set-cookie').split(';')[0];
    assert.deepEqual(await get('/api/sessao', prov).then((r) => r.json()), { autenticado: true, usuario: 'Luiz', trocarSenha: true });
    const bloq = await get('/api/inbox', prov); assert.equal(bloq.status, 403); assert.equal((await bloq.json()).trocarSenha, true);
    assert.equal((await post('/api/senha', { nova: 'curta' }, prov)).status, 400);                 // mínimo de 8
    assert.equal((await post('/api/senha', { nova: 'senha-teste' }, prov)).status, 400);           // não pode ser a da equipe
    const s1 = await post('/api/senha', { nova: 'senha-do-luiz-1' }, prov); assert.equal(s1.status, 200);
    const luiz = s1.headers.get('set-cookie').split(';')[0];
    assert.equal((await get('/api/inbox', luiz)).status, 200);
    assert.equal((await get('/api/status', prov)).status, 401); // a sessão provisória morre quando a senha é definida
    assert.ok(db.getUserHash('Luiz').startsWith('scrypt$')); // guardado como hash, com o nome cadastrado
    // 2) entra com a senha própria; nome sem diferenciar maiúsculas; senha errada barra
    const r2 = await post('/api/login', { usuario: 'LUIZ', senha: 'senha-do-luiz-1' });
    assert.equal(r2.status, 200); assert.equal((await r2.json()).trocarSenha, false);
    assert.equal((await post('/api/login', { usuario: 'Luiz', senha: 'senha-do-luiz-2' })).status, 401);
    assert.equal((await post('/api/login', { usuario: '<b>x</b>', senha: 'senha-teste' })).status, 401); // nome inválido
    // 3) pessoa nova entra com a chave-mestra e vira membro; a senha do Luiz não vale para ela
    const ana0 = await post('/api/login', { usuario: 'Ana', senha: 'senha-teste' });
    const ana = (await post('/api/senha', { nova: 'senha-da-ana-123' }, ana0.headers.get('set-cookie').split(';')[0])).headers.get('set-cookie').split(';')[0];
    assert.deepEqual((await get('/api/equipe', luiz).then((r) => r.json())).nomes, ['Luiz', 'Ana']);
    assert.equal((await post('/api/login', { usuario: 'Ana', senha: 'senha-do-luiz-1' })).status, 401);
    // 4) trocar a senha exige a atual e derruba as outras sessões da pessoa
    assert.equal((await post('/api/senha', { atual: 'errada', nova: 'senha-do-luiz-2' }, luiz)).status, 401);
    const s2 = await post('/api/senha', { atual: 'senha-do-luiz-1', nova: 'senha-do-luiz-2' }, luiz); assert.equal(s2.status, 200);
    assert.equal((await get('/api/inbox', luiz)).status, 401);
    const luiz2 = s2.headers.get('set-cookie').split(';')[0];
    assert.equal((await get('/api/inbox', luiz2)).status, 200);
    // 5) cada um aparece com o próprio nome; sair da equipe derruba o acesso
    const chat = '5511911112222@s.whatsapp.net'; db.saveMessage({ id: 'm1', chatId: chat, ts: db.now(), text: 'oi' });
    await post(`/api/inbox/${encodeURIComponent(chat)}/enviar`, { texto: 'Bom dia', assinar: true }, ana);
    assert.equal(db.getMessages(chat).at(-1).sender_name, 'Ana');
    const put = (nomes) => fetch(`${base}/api/equipe`, { method: 'PUT', headers: { ...H, cookie: luiz2 }, body: JSON.stringify({ nomes }) });
    assert.equal((await put(['Luiz'])).status, 200);
    assert.equal((await get('/api/inbox', ana)).status, 401);
    // 6) a auditoria guarda quem fez o quê (sem senhas)
    const aud = (await get('/api/auditoria', luiz2).then((r) => r.json())).map((x) => x.acao);
    for (const a of ['login_chave_mestra', 'senha_definida', 'senha_trocada', 'pessoa_cadastrada', 'login', 'login_falhou', 'equipe_alterada']) assert.ok(aud.includes(a), `auditoria sem ${a}`);
    assert.ok(!JSON.stringify(db.recentAudit(200)).includes('senha-do-luiz'));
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
  const env = { CEREBRO_PROVEDOR: '', CEREBRO_MODELO: '', CEREBRO_API_KEY: 'sk-ant-usr-exemplo', GROQ_API_KEY: 'gsk_exemplo', CEREBRO_SO_GRATIS: '0' };
  assert.deepEqual(buildChain(env)[0], { provider: 'anthropic', model: 'claude-opus-5-5', apiKey: 'sk-ant-usr-exemplo' });
  assert.equal(buildChain({ CEREBRO_API_KEY: 'gsk_x', CEREBRO_MODELO: 'm' })[0].provider, 'groq');
});

test('cérebro: por padrão NUNCA usa Claude/Vercel, mesmo com a chave sk-ant no ambiente (caso real da Kiza)', () => {
  const env = {
    CEREBRO_PROVEDOR: 'anthropic', CEREBRO_MODELO: 'claude-opus-5-5', CEREBRO_API_KEY: 'sk-ant-usr-exemplo',
    GROQ_API_KEY: 'gsk_g', GOOGLE_API_KEY: 'AIza_g', NVIDIA_API_KEY: 'nvapi-n', OPENROUTER_API_KEY: 'sk-or-o', VERCEL_AI_GATEWAY_KEY: 'vck_v', ANTHROPIC_API_KEY: 'sk-ant-outra',
  };
  const ids = buildChain(env).map((x) => x.provider + ':' + x.model);
  assert.deepEqual(ids, ['google:gemini-3.1-flash-lite', 'nvidia:nvidia/nemotron-3-ultra-550b-a55b', 'groq:openai/gpt-oss-120b', 'openrouter:nvidia/nemotron-3-ultra-550b-a55b:free']);
  assert.ok(!JSON.stringify(buildChain(env)).includes('sk-ant'));
});

test('cérebro: chave de outro provedor em CEREBRO_API_KEY não é usada no principal; modelo claude em provedor gratuito é ignorado', () => {
  const env = { CEREBRO_PROVEDOR: 'groq', CEREBRO_MODELO: 'claude-opus-5-5', CEREBRO_API_KEY: 'sk-ant-usr-exemplo', GROQ_API_KEY: 'gsk_certa' };
  assert.deepEqual(buildChain(env), [{ provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'gsk_certa' }]);
  assert.deepEqual(buildChain({ CEREBRO_PROVEDOR: 'groq', CEREBRO_API_KEY: 'sk-ant-usr-exemplo' }), []);
});

test('cérebro: fallbacks só com o nome do provedor, escolha da tela e modelo descoberto', () => {
  const env = { CEREBRO_PROVEDOR: 'groq', CEREBRO_MODELO: 'm1', GROQ_API_KEY: 'gsk_a', GOOGLE_API_KEY: 'AIza_b', CEREBRO_FALLBACKS: 'google' };
  assert.deepEqual(buildChain(env).map((x) => x.provider + ':' + x.model), ['groq:m1', 'google:gemini-3.1-flash-lite']);
  const o = buildChain(env, { override: { provider: 'google', model: 'gemini-x' }, auto: {} });
  assert.equal(o[0].provider + ':' + o[0].model, 'google:gemini-x');
  assert.equal(buildChain({ GROQ_API_KEY: 'gsk_a' }, { auto: { groq: 'achado-1' } })[0].model, 'achado-1');
});

test('cérebro: escolha dos modelos (preferido da Kiza, filtros) e listagem', async () => {
  assert.equal(pickModel('groq', [{ id: 'openai/gpt-oss-120b', free: true, tools: true }, { id: 'llama-3.3-70b-versatile', free: true, tools: true }]), 'openai/gpt-oss-120b');
  assert.equal(pickModel('groq', [{ id: 'llama-3.3-70b-versatile', free: true, tools: true }, { id: 'x', free: true, tools: true }]), 'llama-3.3-70b-versatile');
  assert.equal(pickModel('openrouter', [{ id: 'pago/modelo', free: false, tools: true }]), null);
  const fake = async () => ({ ok: true, json: async () => ({ data: [
    { id: 'whisper-large-v3' }, { id: 'meta/llama-guard' }, { id: 'a/b:free', pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'] },
    { id: 'c/d', pricing: { prompt: '0.1', completion: '0.1' }, supported_parameters: ['tools'] }, { id: 'e/f:free', supported_parameters: ['temperature'] },
  ] }) });
  const list = await listModels({ provider: 'openrouter', apiKey: 'sk-or-x', fetchImpl: fake });
  assert.deepEqual(list.map((m) => [m.id, m.free, m.tools]), [['a/b:free', true, true], ['c/d', false, true], ['e/f:free', true, false]]);
  assert.equal(pickModel('openrouter', list), 'a/b:free');
});

test('cérebro: brain guarda a escolha no banco e recusa provedor pago, sem chave ou nome inválido', () => {
  const db = openDb(':memory:');
  const brain = createBrain({ db, env: { GROQ_API_KEY: 'gsk_a', ANTHROPIC_API_KEY: 'sk-ant-x' } });
  brain.choose('groq', 'openai/gpt-oss-20b');
  assert.equal(brain.getChain()[0].model, 'openai/gpt-oss-20b');
  assert.throws(() => brain.choose('anthropic', 'claude-opus-5-5'), /gratuitos/);
  assert.throws(() => brain.choose('google', 'x'), /sem chave/);
  assert.throws(() => brain.choose('groq', 'nome inválido!'), /inválido/);
  brain.clearChoice();
  assert.equal(brain.getChain()[0].model, 'openai/gpt-oss-120b');
  assert.ok(!brain.providers().some((p) => p.id === 'anthropic' || p.id === 'vercel'));
  db.raw.close();
});

test('rastreio (n8n): chama o webhook com UM identificador e a ferramenta só existe se configurada', async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'Entregue' }), json: async () => ({ status: 'Entregue' }) }; };
  const r = createRastreio({ url: 'https://n8n.exemplo/webhook/rastreio', token: 'tok', header: 'x-api-key', fetchImpl });
  assert.equal(r.configured, true);
  await r.consultar({ nota_fiscal: '12345' });
  assert.equal(seen.url, 'https://n8n.exemplo/webhook/rastreio');
  assert.equal(seen.init.headers['x-api-key'], 'tok');
  assert.deepEqual(JSON.parse(seen.init.body), { nota_fiscal: '12345' });
  await r.consultar({ coleta: 'GRU 054200' });
  assert.deepEqual(JSON.parse(seen.init.body), { coleta: 'GRU 054200' });
  await assert.rejects(() => r.consultar({}));
  assert.equal(createRastreio({ url: '' }).configured, false);
  const db = openDb(':memory:');
  assert.ok(!createTools({ db, ssw: { configured: false }, rastreio: { configured: false } }).defs.some((d) => d.name === 'consultar_rastreio'));
  assert.ok(createTools({ db, ssw: { configured: false }, rastreio: r }).defs.some((d) => d.name === 'consultar_rastreio'));
  db.raw.close();
});

test('canal da dona: números, 9º dígito e lista vazia', () => {
  assert.deepEqual(parseNumbers('11 94259-9240, +55 21 99999-0000; lixo'), ['5511942599240', '5521999990000']);
  assert.ok(sameNumber('5511942599240', '551142599240'));
  assert.ok(sameNumber('5511942599240', '+55 (11) 94259-9240'));
  assert.ok(!sameNumber('5511942599240', '5511942599241'));
  assert.ok(!sameNumber('5511942599240', '5521942599240'));
});

test('canal da dona: só responde ao número da lista (clientes, grupos, próprias mensagens, repetidas e antigas ficam sem resposta)', async () => {
  const db = openDb(':memory:');
  const enviados = [];
  const wa = { send: async (chatId, text) => { enviados.push([chatId, text]); } };
  db.setKv('dona_como_cliente', '0'); // canal pessoal ligado (o padrão é tratar o número da dona como cliente)
  const ch = createOwnerChannel({
    db, numbers: ['5511942599240'], getChain: () => [{ provider: 'groq', model: 'm', apiKey: 'k' }], tools: { defs: [], execute: async () => '' },
    getWa: () => wa, chatFn: async ({ userText }) => '**Ok**: ' + userText,
  });
  const base = { kind: 'text', isGroup: false, fromMe: false, ts: db.now() };
  assert.equal(ch.handle({ ...base, id: '1', chatId: '5511942599240@s.whatsapp.net', phone: '5511942599240', text: 'oi' }), true);
  assert.equal(ch.handle({ ...base, id: '1', chatId: '5511942599240@s.whatsapp.net', phone: '5511942599240', text: 'oi' }), false); // repetida
  assert.equal(ch.handle({ ...base, id: '2', chatId: '5511988887777@s.whatsapp.net', phone: '5511988887777', text: 'cliente' }), false); // outro número
  assert.equal(ch.handle({ ...base, id: '3', chatId: '5511942599240@s.whatsapp.net', phone: '5511942599240', fromMe: true, text: 'resposta' }), false); // própria conta
  assert.equal(ch.handle({ ...base, id: '4', chatId: '120363@g.us', isGroup: true, phone: null, text: 'grupo' }), false);
  assert.equal(ch.handle({ ...base, id: '5', ts: db.now() - 3600, chatId: '5511942599240@s.whatsapp.net', phone: '5511942599240', text: 'velha' }), false);
  assert.equal(ch.handle({ ...base, id: '6', chatId: '551142599240@s.whatsapp.net', phone: '551142599240', kind: 'audio', text: '[áudio]' }), true); // 9º dígito + mídia
  await ch.idle();
  assert.deepEqual(enviados, [['5511942599240@s.whatsapp.net', '*Ok*: oi'], ['551142599240@s.whatsapp.net', 'Por enquanto só entendo mensagens de texto.']]);
  // lista vazia = ninguém
  const vazio = createOwnerChannel({ db, numbers: [], getChain: () => [], tools: {}, getWa: () => wa });
  assert.equal(vazio.handle({ ...base, id: '9', chatId: '5511942599240@s.whatsapp.net', phone: '5511942599240', text: 'oi' }), false);
  db.raw.close();
});

test('dona como cliente (padrão): número dela não é canal pessoal, Kiza não responde sozinha; interruptor exige login e fica no log', async () => {
  const db = openDb(':memory:');
  const enviados = [];
  const wa = { send: async (c, t) => { enviados.push([c, t]); } };
  const owner = createOwnerChannel({ db, numbers: ['5511942599240'], getChain: () => [{ provider: 'groq', model: 'm', apiKey: 'k' }], tools: { defs: [], execute: async () => '' }, getWa: () => wa, chatFn: async () => 'oi' });
  const m = { id: 'x1', kind: 'text', isGroup: false, fromMe: false, ts: db.now(), chatId: '5511942599240@s.whatsapp.net', phone: '5511942599240', text: 'oi' };
  assert.equal(owner.comoCliente(), true);
  assert.equal(owner.isOwner(m), false);
  assert.equal(owner.handle(m), false);
  await owner.idle();
  assert.deepEqual(enviados, []);
  await withServer(async ({ base, db: sdb }) => {
    assert.equal((await fetch(`${base}/api/whatsapp/dona`, { method: 'POST', headers: H, body: JSON.stringify({ comoCliente: false }) })).status, 401);
    const cookie = await login(base);
    const h = { ...H, cookie };
    let st = await (await fetch(`${base}/api/status`, { headers: h })).json();
    assert.equal(st.donaComoCliente, true);
    assert.deepEqual(st.responderSomente, []);
    assert.equal(st.donaNumeros.length, 1);
    assert.equal((await fetch(`${base}/api/whatsapp/dona`, { method: 'POST', headers: h, body: JSON.stringify({ comoCliente: 'sim' }) })).status, 400);
    assert.equal((await fetch(`${base}/api/whatsapp/dona`, { method: 'POST', headers: h, body: JSON.stringify({ comoCliente: false }) })).status, 200);
    st = await (await fetch(`${base}/api/status`, { headers: h })).json();
    assert.equal(st.donaComoCliente, false);
    assert.equal(st.responderSomente.length, 1);
    assert.equal(sdb.getKv('dona_como_cliente'), '0');
    assert.ok(sdb.recentAudit(10).some((a) => a.acao === 'dona_como_cliente' && a.detalhe === 'desligado'));
  }, { owner });
  db.raw.close();
});

test('uazapi: mensagem da dona vai para o canal e não é guardada; cliente é guardado e não recebe resposta', async () => {
  const db = openDb(':memory:');
  const tratadas = [];
  const hooks = { owner: { isOwner: (m) => m.phone === '5511942599240', handle: (m) => tratadas.push(m.text) } };
  const drv = createUazapiDriver({ db, config: { uazapi: { url: 'https://x.exemplo', token: 't', webhookSecret: 'seg' } }, hooks });
  const post = (chatid, text, id) => drv.handleWebhook({ query: { secret: 'seg' }, headers: {}, body: { EventType: 'messages', message: { chatid, text, messageid: id, fromMe: false, isGroup: false, messageTimestamp: Date.now() } } });
  assert.equal(post('5511942599240@s.whatsapp.net', 'quero a coleta GRU 054200', 'a1').status, 200);
  assert.equal(post('5511911112222@s.whatsapp.net', 'bom dia, coleta?', 'b1').status, 200);
  assert.deepEqual(tratadas, ['quero a coleta GRU 054200']);
  assert.equal(db.stats().mensagens, 1); // só a do cliente
  await assert.rejects(() => drv.disconnect(), /painel da Uazapi/);
  db.raw.close();
});

test('prompt da Kiza: leva o playbook do atendimento, sem dado de cliente, e fica enxuto', () => {
  const db = openDb(':memory:');
  const sys = buildSystem(db, 'whatsapp');
  assert.match(sys, /Como o atendimento trabalha/);
  assert.match(sys, /RKM 009278/);
  assert.match(sys, /nunca invente número de coleta/i);
  assert.match(sys, /telefone do remetente e o arquivo da NF[^.]*opcionais|Opcionais[^.]*telefone do remetente/i); // opcionais (regra da equipe)
  assert.match(sys, /ROLO[^.]*comprimento x diâmetro/);
  assert.match(sys, /CONFIRME o endereço de coleta/);
  assert.ok(!/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/.test(sys), 'sem CNPJ no prompt');
  assert.ok(sys.length < 8000, 'prompt base enxuto: ' + sys.length);
  db.raw.close();
});

test('rascunhos automáticos: só prepara (nunca envia), ignora interno/grupo/já respondido e substitui o pendente', async () => {
  const db = openDb(':memory:');
  const t = db.now();
  const cli = (id, text, extra = {}) => db.saveMessage({ id, chatId: '5511911112222@s.whatsapp.net', fromMe: false, ts: t, kind: 'text', text, phone: '5511911112222', isGroup: false, ...extra });
  cli('m1', 'Bom dia, quero pedir uma coleta');
  const vistas = [];
  const runFn = async ({ system, history, tools, executeTool }) => {
    vistas.push({ system, prompt: history[0].content, nomes: tools.map((d) => d.name) });
    await assert.rejects(() => executeTool('propor_envio', {}), /não permitida/);
    return vistas.length === 3 ? 'SEM_RASCUNHO' : '**Olá, Bom dia!** Qual o endereço?';
  };
  const tools = { defs: [{ name: 'propor_envio' }, { name: 'consultar_rastreio' }, { name: 'salvar_ensinamento' }], execute: async () => '{}' };
  const dr = createDrafter({ db, getChain: () => [{ provider: 'groq', model: 'm', apiKey: 'k' }], tools, enabled: true, ignorar: ['Qualidade'], runFn });

  const id1 = await dr.now('5511911112222@s.whatsapp.net');
  assert.ok(id1);
  assert.deepEqual(vistas[0].nomes, ['consultar_rastreio']); // só leitura
  assert.match(vistas[0].system, /RASCUNHOS de resposta/);
  assert.match(vistas[0].prompt, /Cliente: Bom dia, quero pedir uma coleta/);
  const pend = db.listOutbox('pending');
  assert.equal(pend.length, 1);
  assert.equal(pend[0].text, '*Olá, Bom dia!* Qual o endereço?');
  assert.equal(db.stats().mensagens, 1); // nada foi enviado/guardado como saída

  cli('m2', 'Rua X, 10', { ts: t + 1 });
  const id2 = await dr.now('5511911112222@s.whatsapp.net');
  assert.notEqual(id2, id1);
  assert.equal(db.listOutbox('pending').length, 1); // o novo substituiu o antigo
  assert.equal(db.getOutbox(id1).status, 'rejected');

  cli('m3', 'obrigado', { ts: t + 2 });
  assert.equal(await dr.now('5511911112222@s.whatsapp.net'), null); // SEM_RASCUNHO
  db.saveMessage({ id: 'm4', chatId: '5511911112222@s.whatsapp.net', fromMe: true, ts: t + 3, kind: 'text', text: 'Campinense agradece!' });
  assert.equal(await dr.now('5511911112222@s.whatsapp.net'), null); // já respondida
  assert.equal(vistas.length, 3); // não chamou a IA nos casos acima

  db.saveMessage({ id: 'q1', chatId: '5511933334444@s.whatsapp.net', fromMe: false, ts: t, kind: 'text', text: 'oi', chatName: 'Tamara Qualidade', phone: '5511933334444' });
  assert.equal(await dr.now('5511933334444@s.whatsapp.net'), null); // interno
  assert.equal(dr.notify({ chatId: '5511933334444@s.whatsapp.net', chatName: 'Tamara Qualidade', ts: t }), false);
  assert.equal(dr.notify({ chatId: '1@g.us', isGroup: true, ts: t }), false);
  assert.equal(dr.notify({ chatId: '5511911112222@s.whatsapp.net', fromMe: true, ts: t }), false);
  assert.equal(dr.notify({ chatId: '5511911112222@s.whatsapp.net', ts: t - 3600, phone: '5511911112222' }), false); // antiga
  assert.equal(dr.notify({ chatId: '5511911112222@s.whatsapp.net', ts: t, phone: '5511911112222' }), true);
  dr.stop();

  const off = createDrafter({ db, getChain: () => [], tools, enabled: false, runFn });
  assert.equal(off.notify({ chatId: '5511911112222@s.whatsapp.net', ts: t }), false); // desligado por padrão
  db.raw.close();
});

test('caixa de entrada: não lidas, marcar lida/não lida, favorita, responsável e busca', () => {
  const db = mem();
  const t = db.now();
  db.saveMessage({ id: 'a1', chatId: '5511911112222@s.whatsapp.net', ts: t - 20, text: 'quero coleta', chatName: 'Cliente A', phone: '5511911112222' });
  db.saveMessage({ id: 'a2', chatId: '5511911112222@s.whatsapp.net', ts: t - 10, text: 'NF 123' });
  db.saveMessage({ id: 'b1', chatId: '5511933334444@s.whatsapp.net', ts: t - 5, text: 'bom dia', chatName: 'Cliente B', phone: '5511933334444' });
  db.saveMessage({ id: 'g1', chatId: '120@g.us', ts: t, text: 'grupo', isGroup: true });
  assert.equal(db.inbox({ filtro: 'nao_lidos' }).length, 2); // grupo fica de fora
  assert.equal(db.inbox({ filtro: 'nao_lidos' }).find((c) => c.name === 'Cliente A').unread, 2);
  assert.equal(db.inboxCounts().nao_lidos, 2);
  db.markRead('5511911112222@s.whatsapp.net');
  assert.equal(db.inboxCounts().nao_lidos, 1);
  db.saveMessage({ id: 'a3', chatId: '5511911112222@s.whatsapp.net', ts: t + 1, text: 'e aí?' });
  assert.equal(db.inbox({ filtro: 'nao_lidos' }).find((c) => c.name === 'Cliente A').unread, 1); // só a nova
  db.saveMessage({ id: 'a4', chatId: '5511911112222@s.whatsapp.net', fromMe: true, ts: t + 2, text: 'já vi' });
  db.markRead('5511911112222@s.whatsapp.net');
  db.markUnread('5511911112222@s.whatsapp.net');
  assert.equal(db.inbox({ filtro: 'nao_lidos' }).find((c) => c.name === 'Cliente A').unread, 1); // "não lida" manual
  db.setStarred('5511933334444@s.whatsapp.net', true); db.setAssigned('5511933334444@s.whatsapp.net', 'Luiz');
  const m = db.inbox({ filtro: 'marcados' });
  assert.equal(m.length, 1); assert.equal(m[0].assigned_to, 'Luiz');
  assert.equal(db.inbox({ q: 'coleta' }).length, 1);
  assert.equal(db.inbox({ q: '%' }).length, 0); // curinga é escapado
  assert.equal(db.inbox({ filtro: 'todos' })[0].last_text, 'já vi'); // mais recente primeiro
  db.raw.close();
});

test('banco antigo ganha as colunas novas e o que já existia conta como lido', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiza-mig-'));
  try {
    const f = path.join(dir, 'velho.db');
    const old = new DatabaseSync(f);
    old.exec("CREATE TABLE chats (id TEXT PRIMARY KEY, name TEXT, phone TEXT, is_group INTEGER NOT NULL DEFAULT 0, last_ts INTEGER NOT NULL DEFAULT 0); INSERT INTO chats (id, name, last_ts) VALUES ('x@s.whatsapp.net', 'Velho', 100);");
    old.close();
    const db = openDb(f);
    assert.equal(db.inbox({ filtro: 'todos' })[0].unread, 0);
    assert.equal(db.getChat('x@s.whatsapp.net').assigned_to, null);
    db.raw.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('http: equipe, enviar pela caixa de entrada (assina, guarda e marca lida), responsável fora da equipe e kiza sem IA', async () => {
  await withServer(async ({ base, db, sent }) => {
    const chat = '5511911112222@s.whatsapp.net';
    db.saveMessage({ id: 'm1', chatId: chat, ts: db.now(), text: 'oi, coleta?', chatName: 'Cliente A', phone: '5511911112222' });
    const h = { ...H, cookie: await login(base) };
    const j = (r) => r.json();
    assert.deepEqual((await fetch(`${base}/api/equipe`, { headers: h }).then(j)).nomes, ['Luiz']); // quem entrou com a chave-mestra já consta
    assert.equal((await fetch(`${base}/api/equipe`, { method: 'PUT', headers: h, body: JSON.stringify({ nomes: ['Ana'] }) })).status, 400); // ninguém se remove sozinho
    await fetch(`${base}/api/equipe`, { method: 'PUT', headers: h, body: JSON.stringify({ nomes: ['Luiz', ' Ana ', 'Luiz'] }) });
    assert.deepEqual((await fetch(`${base}/api/equipe`, { headers: h }).then(j)).nomes, ['Luiz', 'Ana']);

    const lista = await fetch(`${base}/api/inbox?filtro=nao_lidos`, { headers: h }).then(j);
    assert.equal(lista.itens.length, 1); assert.equal(lista.contagem.nao_lidos, 1);

    const e = `${base}/api/inbox/${encodeURIComponent(chat)}`;
    assert.equal((await fetch(`${e}/enviar`, { method: 'POST', headers: h, body: JSON.stringify({ texto: '  ' }) })).status, 400);
    const ok = await fetch(`${e}/enviar`, { method: 'POST', headers: h, body: JSON.stringify({ texto: 'Olá, Bom dia!', autor: 'Intruso', assinar: true }) }); // o autor vem do login, não da tela
    assert.equal(ok.status, 200);
    assert.deepEqual(sent, [[chat, '*Luiz:*\n\nOlá, Bom dia!']]);
    const det = await fetch(e, { headers: h }).then(j);
    assert.equal(det.mensagens.at(-1).from_me, 1); assert.equal(det.mensagens.at(-1).text, '*Luiz:*\n\nOlá, Bom dia!');
    assert.equal((await fetch(`${base}/api/inbox?filtro=nao_lidos`, { headers: h }).then(j)).itens.length, 0); // enviar marca como lida

    assert.equal((await fetch(`${e}/marcar`, { method: 'POST', headers: h, body: JSON.stringify({ responsavel: 'Intruso' }) })).status, 400);
    const r = await fetch(`${e}/marcar`, { method: 'POST', headers: h, body: JSON.stringify({ responsavel: 'Ana', favorita: true }) }).then(j);
    assert.equal(r.conversa.assigned_to, 'Ana'); assert.equal(r.conversa.starred, 1);
    assert.equal((await fetch(`${base}/api/inbox/${encodeURIComponent('120@g.us')}`, { headers: h })).status, 404);
    assert.equal((await fetch(`${e}/kiza`, { method: 'POST', headers: h, body: '{}' })).status, 502); // IA não configurada
    assert.equal((await fetch(`${base}/api/inbox`)).status, 401); // exige login
  });
});

test('Kiza ao lado da equipe: analisa a conversa (JSON), só lê, guarda em cache e tolera resposta fora do formato', async () => {
  const db = mem();
  const chat = '5511911112222@s.whatsapp.net';
  db.saveMessage({ id: 'm1', chatId: chat, ts: db.now(), text: 'Bom dia, preciso de coleta. NF 5566', chatName: 'Cliente A' });
  let chamadas = 0; let nomes;
  const runFn = async ({ system, history, tools, executeTool }) => {
    chamadas++; nomes = tools.map((d) => d.name);
    await assert.rejects(() => executeTool('salvar_ensinamento', {}), /não permitida/);
    assert.match(system, /RASCUNHOS de resposta/); assert.match(history[0].content, /Cliente: Bom dia/);
    return '```json\n{"intencao":"pedir_coleta","rotulo":"Pedir coleta","resumo":"Cliente quer coleta","dados":{"NF":"5566","Vazio":""},"faltando":["Endereço com CEP"],"sugestao":"**Olá, Bom dia!** Qual o endereço?","precisa_pessoa":false}\n```';
  };
  const tools = { defs: [{ name: 'salvar_ensinamento' }, { name: 'consultar_rastreio' }], execute: async () => '{}' };
  const chain = [{ provider: 'groq', model: 'm', apiKey: 'k' }];
  const a = await analyzeChat({ db, chatId: chat, chain, tools, runFn });
  assert.deepEqual(nomes, ['consultar_rastreio']);
  assert.equal(a.rotulo, 'Pedir coleta'); assert.deepEqual(a.dados, { NF: '5566' }); assert.deepEqual(a.faltando, ['Endereço com CEP']);
  assert.equal(a.sugestao, '*Olá, Bom dia!* Qual o endereço?');
  const b = await analyzeChat({ db, chatId: chat, chain, tools, runFn });
  assert.equal(b.cache, true); assert.equal(chamadas, 1); // sem mensagem nova: usa o cache
  db.saveMessage({ id: 'm2', chatId: chat, ts: db.now() + 1, text: 'Rua X, 10' });
  await analyzeChat({ db, chatId: chat, chain, tools, runFn });
  assert.equal(chamadas, 2);
  const c = await analyzeChat({ db, chatId: chat, chain, tools, force: true, runFn: async () => 'só texto, sem json' });
  assert.equal(c.rotulo, 'Não identificado'); assert.equal(c.sugestao, 'só texto, sem json');
  await assert.rejects(() => analyzeChat({ db, chatId: chat, chain: [], tools, runFn, force: true }), /não está configurada/);
  assert.equal(parseJsonLoose('lixo {"a":1} lixo').a, 1); assert.equal(parseJsonLoose('sem json'), null);
  db.raw.close();
});

test('Kiza-Learn: gera perguntas de conversas já respondidas, aceita certo/corrigido e vira exemplo no prompt', async () => {
  const db = mem(); const t = db.now();
  const chat = '5511911112222@s.whatsapp.net';
  db.saveMessage({ id: 'c1', chatId: chat, ts: t, text: 'Gostaria de solicitar coleta', chatName: 'Cliente A' });
  db.saveMessage({ id: 'r1', chatId: chat, fromMe: true, ts: t + 5, text: 'Olá, Bom dia! Como está embalado?' });
  db.saveMessage({ id: 'i1', chatId: '5511900000000@s.whatsapp.net', ts: t, text: 'mensagem interna', chatName: 'Mateus Ti' });
  db.saveMessage({ id: 'i2', chatId: '5511900000000@s.whatsapp.net', fromMe: true, ts: t + 1, text: 'ok' });
  const runFn = async ({ history }) => { assert.match(history[0].content, /Cliente: Gostaria de solicitar coleta/); assert.ok(!/Atendimento: Olá/.test(history[0].content), 'não vê a resposta real'); return '{"entendi":"Quer pedir coleta","resposta":"Olá! Qual o endereço?"}'; };
  const tools = { defs: [], execute: async () => '' };
  const chain = [{ provider: 'groq', model: 'm', apiKey: 'k' }];
  const n = await generateLearnCards({ db, chain, tools, n: 3, ignorar: ['Mateus'], runFn });
  assert.equal(n, 1); // a conversa interna ficou de fora
  assert.equal(await generateLearnCards({ db, chain, tools, n: 3, ignorar: ['Mateus'], runFn }), 0); // não repete
  const [card] = db.listLearnCards('pending');
  assert.equal(card.entendi, 'Quer pedir coleta'); assert.equal(card.real_reply, 'Olá, Bom dia! Como está embalado?');
  assert.ok(db.decideLearnCard(card.id, 'corrigido', { correcao: 'Olá, Bom dia! Qual o endereço e a medida da caixa?', por: 'Luiz' }));
  assert.equal(db.decideLearnCard(card.id, 'certo'), false); // já decidida
  assert.deepEqual(db.learnStats(), { pending: 0, certo: 0, corrigido: 1, pulado: 0 });
  const sys = buildSystem(db, 'rascunho');
  assert.match(sys, /Exemplos validados pela equipe/);
  assert.match(sys, /Gostaria de solicitar coleta/); assert.match(sys, /Qual o endereço e a medida da caixa/);
  db.raw.close();
});

test('http: Kiza-Learn responde (certo, pular, corrigir exige texto)', async () => {
  await withServer(async ({ base, db }) => {
    const chat = '5511911112222@s.whatsapp.net';
    db.saveMessage({ id: 'c1', chatId: chat, ts: 1, text: 'oi', chatName: 'Cliente A' });
    const ids = [1, 2, 3].map((i) => db.addLearnCard({ chatId: chat, msgId: `m${i}`, contexto: '[01/01 10:00] Cliente: oi', entendi: 'x', resposta: 'y', realReply: 'z' }));
    const h = { ...H, cookie: await login(base) };
    const post = (id, body) => fetch(`${base}/api/kizalearn/${id}/responder`, { method: 'POST', headers: h, body: JSON.stringify(body) });
    const lista = await fetch(`${base}/api/kizalearn`, { headers: h }).then((r) => r.json());
    assert.equal(lista.cartas.length, 3); assert.equal(lista.cartas[0].conversa, 'Cliente A');
    assert.equal((await post(ids[0], { resultado: 'certo', autor: 'Ana' })).status, 200);
    assert.equal((await post(ids[1], { resultado: 'pular' })).status, 200);
    assert.equal((await post(ids[2], { resultado: 'corrigir', correcao: ' ' })).status, 400);
    assert.equal((await post(ids[2], { resultado: 'corrigir', correcao: 'Resposta certa' })).status, 200);
    assert.equal((await post(999, { resultado: 'certo' })).status, 404);
    assert.deepEqual((await fetch(`${base}/api/kizalearn`, { headers: h }).then((r) => r.json())).stats, { pending: 0, certo: 1, corrigido: 1, pulado: 1 });
  });
});

test('uazapi: importa conversas antigas (sem grupo nem a dona), em ordem, sem duplicar e sem encher a caixa de não lidas', async () => {
  const db = openDb(':memory:');
  const chamadas = [];
  const msg = (id, chat, ts, text, fromMe = false, extra = {}) => ({ messageid: id, chatid: chat, messageTimestamp: ts * 1000, text, fromMe, isGroup: false, messageType: 'Conversation', senderName: fromMe ? '' : 'Cliente X', ...extra });
  const resp = (b) => ({ ok: true, text: async () => JSON.stringify(b) });
  const fetchImpl = async (url, opt) => {
    const body = opt.body ? JSON.parse(opt.body) : null;
    chamadas.push([url.replace('https://u.exemplo', ''), body]);
    if (url.endsWith('/chat/find')) {
      return resp({
        chats: [
          { wa_chatid: '5511911112222@s.whatsapp.net', wa_isGroup: false, wa_contactName: 'Cliente Salvo', wa_unreadCount: 0 },
          { wa_chatid: '120363@g.us', wa_isGroup: true },
          { wa_chatid: '5511942599240@s.whatsapp.net', wa_isGroup: false, wa_name: 'Dona' },
          { wa_chatid: '5511933334444@s.whatsapp.net', wa_isGroup: false, wa_name: 'Sem Salvar', wa_unreadCount: 2 },
        ],
        pagination: { hasMore: false, nextOffset: 4 },
      });
    }
    if (body.chatid.startsWith('5511911112222')) return resp({ messages: [msg('m3', body.chatid, 300, 'quantos dias?'), msg('m2', body.chatid, 200, 'Coleta GRU 054518', true), msg('m1', body.chatid, 100, 'bom dia'), msg('au', body.chatid, 150, '', false, { messageType: 'AudioMessage' })] });
    return resp({ messages: [msg('n1', body.chatid, 50, 'oi')] });
  };
  const hooks = { owner: { isOwner: (m) => m.phone === '5511942599240' } };
  const drv = createUazapiDriver({ db, config: { uazapi: { url: 'https://u.exemplo', token: 't', webhookSecret: 's' } }, hooks, fetchImpl });

  const r = await drv.importHistory({ conversas: 10, porConversa: 60 });
  assert.deepEqual(r, { conversas: 2, mensagens: 5, novas: 5 }); // grupo e dona ficaram de fora; o áudio entra como "[áudio]"
  assert.ok(!chamadas.some(([, b]) => b?.chatid?.startsWith('5511942599240')), 'não lê a conversa da dona');
  const msgs = db.getMessages('5511911112222@s.whatsapp.net', 10);
  assert.deepEqual(msgs.map((m) => m.text), ['bom dia', '[áudio]', 'Coleta GRU 054518', 'quantos dias?']); // cronológica
  assert.equal(msgs[2].from_me, 1);
  assert.equal(db.getChat('5511911112222@s.whatsapp.net').name, 'Cliente Salvo');
  const nao = db.inbox({ filtro: 'nao_lidos' });
  assert.equal(nao.length, 1); assert.equal(nao[0].phone, '5511933334444'); // só a que a Uazapi marcou como não lida
  const again = await drv.importHistory({ conversas: 10 });
  assert.equal(again.novas, 0); // repetir não duplica
  assert.equal(db.stats().mensagens, 5);
  db.raw.close();
});

test('foto de perfil: a importação guarda o endereço e contato novo no webhook busca a foto sozinho', async () => {
  const db = openDb(':memory:');
  const resp = (b) => ({ ok: true, text: async () => JSON.stringify(b) });
  const filtros = [];
  const fetchImpl = async (url, opt) => {
    const body = opt.body ? JSON.parse(opt.body) : {};
    if (url.endsWith('/chat/find')) {
      if (body.wa_chatid) { filtros.push(body.wa_chatid); return resp({ chats: [{ wa_chatid: body.wa_chatid, imagePreview: 'https://pps.whatsapp.net/v/novo.jpg' }] }); }
      return resp({ chats: [{ wa_chatid: '5511911112222@s.whatsapp.net', wa_isGroup: false, imagePreview: 'https://pps.whatsapp.net/v/a.jpg' }, { wa_chatid: '5511933334444@s.whatsapp.net', wa_isGroup: false, imagePreview: '' }], pagination: { hasMore: false } });
    }
    return resp({ messages: [{ messageid: 'm' + body.chatid.slice(-4), chatid: body.chatid, text: 'oi', fromMe: false, isGroup: false, messageTimestamp: 1700000000000 }] });
  };
  const drv = createUazapiDriver({ db, config: { uazapi: { url: 'https://u.exemplo', token: 't', webhookSecret: 's' } }, fetchImpl });
  await drv.importHistory({ conversas: 5 });
  assert.equal(db.getChatImage('5511911112222@s.whatsapp.net').image, 'https://pps.whatsapp.net/v/a.jpg');
  assert.equal(db.inbox({ filtro: 'todos' }).find((c) => c.phone === '5511911112222').has_photo, 1);
  assert.equal(db.inbox({ filtro: 'todos' }).find((c) => c.phone === '5511933334444').has_photo, 0); // sem foto: só iniciais

  // contato novo escreve pelo webhook -> busca a foto dele (sem esperar)
  const r = drv.handleWebhook({ query: { secret: 's' }, headers: {}, body: { EventType: 'messages', message: { chatid: '5511955556666@s.whatsapp.net', text: 'bom dia', messageid: 'w1', fromMe: false, isGroup: false, messageTimestamp: Date.now() } } });
  assert.equal(r.status, 200);
  await new Promise((ok) => setTimeout(ok, 20));
  assert.deepEqual(filtros, ['5511955556666@s.whatsapp.net']);
  assert.equal(db.getChatImage('5511955556666@s.whatsapp.net').image, 'https://pps.whatsapp.net/v/novo.jpg');
  db.raw.close();
});

test('http: /api/foto só busca de hosts do WhatsApp, não segue redirecionamento, renova endereço vencido e exige login', async () => {
  const pedidos = [];
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  let vencida = true;
  const fetchImpl = async (url, opt) => {
    pedidos.push([String(url), opt.redirect]);
    if (String(url).includes('velha') && vencida) return { ok: false, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, headers: new Headers({ 'content-type': 'image/jpeg' }), arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.length) };
  };
  const wa = { refreshPhoto: async (id) => { if (!id.includes('5555')) return false; vencida = false; db0.setChatImage(id, 'https://pps.whatsapp.net/v/nova.jpg'); return true; } };
  let db0;
  await withServer(async ({ base, db }) => {
    db0 = db;
    const ok = '5511911112222@s.whatsapp.net'; const ruim = '5511933334444@s.whatsapp.net'; const velha = '5511955556666@s.whatsapp.net';
    for (const c of [ok, ruim, velha]) db.saveMessage({ id: 'x' + c.slice(-8, -5), chatId: c, ts: db.now(), text: 'oi' });
    db.setChatImage(ok, 'https://pps.whatsapp.net/v/a.jpg');
    db.setChatImage(ruim, 'https://evil.exemplo/foto.jpg');
    db.setChatImage(velha, 'https://pps.whatsapp.net/v/velha.jpg');
    assert.equal((await fetch(`${base}/api/foto/${encodeURIComponent(ok)}`)).status, 401);
    const h = { ...H, cookie: await login(base) };
    const a = await fetch(`${base}/api/foto/${encodeURIComponent(ok)}`, { headers: h });
    assert.equal(a.status, 200); assert.equal(a.headers.get('content-type'), 'image/jpeg'); assert.match(a.headers.get('cache-control'), /private/);
    assert.equal(Buffer.from(await a.arrayBuffer()).length, 8);
    assert.equal(pedidos[0][1], 'manual'); // não segue redirecionamento
    const n = pedidos.length;
    assert.equal((await fetch(`${base}/api/foto/${encodeURIComponent(ruim)}`, { headers: h })).status, 404); // host fora da lista
    assert.equal(pedidos.length, n, 'nem chegou a buscar no host estranho');
    assert.equal((await fetch(`${base}/api/foto/${encodeURIComponent(velha)}`, { headers: h })).status, 200); // vencida -> renova -> ok
    assert.ok(pedidos.some(([u]) => u.endsWith('nova.jpg')));
    assert.equal((await fetch(`${base}/api/foto/${encodeURIComponent('120@g.us')}`, { headers: h })).status, 404);
    assert.equal(db.inbox({ filtro: 'todos' }).find((c) => c.id === ok).has_photo, 1);
  }, { fetchImpl, wa });
});
