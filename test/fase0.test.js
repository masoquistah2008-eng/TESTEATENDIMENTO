import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createUazapiDriver, parseWebhook, parseReceipt } from '../src/whatsapp/uazapi.js';

// Fase 0 da reforma: correções de base (aprovações, mídia, recibos, canais, caixa de entrada).
const mem = () => openDb(':memory:');

test('webhook: reação é ignorada; figurinha, ligação e arquivos guardam o tipo e os metadados (sem o arquivo)', () => {
  const base = { chatid: '5511911112222@s.whatsapp.net', messageTimestamp: 1700000000000, fromMe: false, isGroup: false };
  const p = (m) => parseWebhook({ EventType: 'messages', message: { ...base, ...m } }, () => 1);
  assert.equal(p({ messageid: 'r1', messageType: 'ReactionMessage', text: '👍', content: { text: '👍' } }), null);
  const img = p({ messageid: 'i1', messageType: 'ImageMessage', text: '', content: { mimetype: 'image/jpeg', fileLength: 5000, height: 800, width: 600, mediaKey: 'segredo', URL: 'https://mmg.whatsapp.net/x' } });
  assert.equal(img.kind, 'image'); assert.equal(img.text, '[imagem]'); assert.equal(img.meta.mimetype, 'image/jpeg'); assert.equal(img.meta.width, 600);
  assert.ok(!('mediaKey' in img.meta) && !('URL' in img.meta), 'só metadados úteis; nunca chaves ou URLs do WhatsApp');
  const aud = p({ messageid: 'a1', messageType: 'AudioMessage', text: '', content: { PTT: true, seconds: 12, mimetype: 'audio/ogg; codecs=opus' } });
  assert.equal(aud.kind, 'audio'); assert.equal(aud.meta.seconds, 12); assert.equal(aud.meta.ptt, true);
  const doc = p({ messageid: 'd1', messageType: 'DocumentMessage', text: '', content: { fileName: 'nota.pdf', mimetype: 'application/pdf', pageCount: 2, fileLength: 90000 } });
  assert.equal(doc.kind, 'document'); assert.equal(doc.meta.fileName, 'nota.pdf'); assert.equal(doc.meta.pageCount, 2);
  const fig = p({ messageid: 's1', messageType: 'StickerMessage', text: '', content: { mimetype: 'image/webp' } });
  assert.equal(fig.kind, 'sticker'); assert.equal(fig.text, '[figurinha]'); // antes sumia
  const vid = p({ messageid: 'v1', messageType: 'VideoMessage', text: 'olha', content: { mimetype: 'video/mp4', seconds: 5, gifPlayback: true } });
  assert.equal(vid.kind, 'video'); assert.equal(vid.text, 'olha'); assert.equal(vid.meta.gif, true);
  const call = p({ messageid: 'c1', messageType: 'call', text: '', content: { isVideo: false, type: 'call' } });
  assert.equal(call.kind, 'call'); assert.match(call.text, /chamada de voz/);
  assert.equal(p({ messageid: 't1', messageType: 'Conversation', text: 'oi' }).meta, null);
});

test('banco: metadados de mídia voltam como objeto (só campos permitidos); texto não tem meta', () => {
  const db = mem(); const c = 'c@s.whatsapp.net';
  db.saveMessage({ id: '1', chatId: c, ts: 10, kind: 'document', text: '[documento]', meta: { fileName: 'nf.pdf', mimetype: 'application/pdf', pageCount: 1, lixo: 'x', mediaKey: 'segredo' } });
  db.saveMessage({ id: '2', chatId: c, ts: 11, text: 'oi' });
  const [a, b] = db.getMessages(c);
  assert.deepEqual(a.meta, { mimetype: 'application/pdf', fileName: 'nf.pdf', pageCount: 1 });
  assert.equal(b.meta, null);
  db.raw.close();
});

test('recibos de entrega: o estado só avança, falha não vence entregue; grupo e desconhecidos são ignorados', () => {
  const db = mem(); const c = '5511911112222@s.whatsapp.net';
  db.saveMessage({ id: 'abc', chatId: c, fromMe: true, ts: 10, text: 'oi', status: 'Sent' });
  db.saveMessage({ id: 'cli', chatId: c, fromMe: false, ts: 11, text: 'oi' });
  assert.equal(db.getMessages(c)[0].status, 'sent');
  assert.equal(db.setMessageStatus(c, ['abc'], 'Read'), 1);
  assert.equal(db.setMessageStatus(c, ['abc'], 'Delivered'), 0); // não volta de lida para entregue
  assert.equal(db.setMessageStatus(c, ['abc'], 'Failed'), 0);    // já entregue: falha não vale
  assert.equal(db.getMessages(c)[0].status, 'read');
  assert.equal(db.setMessageStatus(c, ['cli'], 'Read'), 0);      // só mensagens que NÓS enviamos
  assert.equal(db.getMessages(c)[1].status, null);
  const rc = parseReceipt({ EventType: 'messages_update', type: 'ReadReceipt', state: 'Read', event: { MessageIDs: ['abc'], Chat: c } });
  assert.deepEqual(rc, { chatId: c, ids: ['abc'], state: 'read' });
  assert.deepEqual(parseReceipt({ EventType: 'messages_update', type: 'GroupReceipts', event: { MessageIDs: ['x'] } }).ids, []);
  assert.equal(parseReceipt({ EventType: 'messages', message: {} }), null);
  // pelo webhook (com o segredo certo)
  db.saveMessage({ id: 'novo', chatId: c, fromMe: true, ts: 12, text: 'segue', status: 'sent' });
  const drv = createUazapiDriver({ db, config: { uazapi: { url: 'https://u.exemplo', token: 't', webhookSecret: 's' } }, fetchImpl: async () => { throw new Error('sem rede'); } });
  const r = drv.handleWebhook({ query: { secret: 's' }, headers: {}, body: { EventType: 'messages_update', type: 'ReadReceipt', state: 'Delivered', event: { MessageIDs: ['novo'], Chat: c } } });
  assert.equal(r.status, 200);
  assert.equal(db.getMessages(c).find((m) => m.id === 'novo').status, 'delivered');
  db.raw.close();
});

test('rascunho pendente fica obsoleto quando uma pessoa responde depois dele (e não quando a resposta é antiga)', () => {
  const db = mem(); const c = 'c@s.whatsapp.net'; const o = 'o@s.whatsapp.net';
  const t = db.now();
  db.saveMessage({ id: '1', chatId: c, ts: t - 100, text: 'oi' });
  db.saveMessage({ id: '2', chatId: o, ts: t - 100, text: 'oi' });
  const a = db.addOutbox(c, 'rascunho', 'x');
  const b = db.addOutbox(o, 'outro', 'x');
  db.saveMessage({ id: 'velha', chatId: c, fromMe: true, ts: t - 5000, text: 'resposta de antes do rascunho (importada)' });
  assert.equal(db.getOutbox(a).status, 'pending'); // histórico antigo não cancela
  db.saveMessage({ id: '3', chatId: c, fromMe: true, ts: t + 5, text: 'respondi pelo celular' });
  assert.equal(db.getOutbox(a).status, 'obsolete');
  assert.match(db.getOutbox(a).error, /respondida por uma pessoa/);
  assert.equal(db.getOutbox(b).status, 'pending'); // outra conversa não é afetada
  assert.equal(db.decideOutbox(a, 'sending'), false); // não dá mais para aprovar
  db.raw.close();
});

test('histórico da Kiza: conversa da equipe (site) e conversa pessoal da dona (WhatsApp) não se misturam', () => {
  const db = mem();
  db.addChatLog('user', 'pergunta da equipe'); db.addChatLog('assistant', 'resposta à equipe');
  db.addChatLog('user', 'assunto pessoal da dona', 'whatsapp'); db.addChatLog('assistant', 'resposta pessoal', 'whatsapp');
  assert.deepEqual(db.recentChatLog(10).map((m) => m.content), ['pergunta da equipe', 'resposta à equipe']);
  assert.deepEqual(db.recentChatLog(10, 'whatsapp').map((m) => m.content), ['assunto pessoal da dona', 'resposta pessoal']);
  db.clearChatLog(); // limpar o da equipe não apaga o da dona
  assert.equal(db.recentChatLog(10).length, 0);
  assert.equal(db.recentChatLog(10, 'whatsapp').length, 2);
  db.raw.close();
});

test('caixa: filtros valem antes do limite (conversa antiga não lida aparece), paginação e filtro por responsável', () => {
  const db = mem(); const t = db.now();
  for (let i = 0; i < 12; i++) { const c = `55119000000${String(i).padStart(2, '0')}@s.whatsapp.net`; db.saveMessage({ id: 'm' + i, chatId: c, ts: t - 1000 + i, text: 'msg ' + i, chatName: 'Cliente ' + i }); db.markRead(c); }
  const antiga = '5511900000000@s.whatsapp.net';
  db.markUnread(antiga); db.setStarred(antiga, true); db.setAssigned(antiga, 'Ana');
  assert.deepEqual(db.inbox({ filtro: 'nao_lidos', limit: 3 }).map((c) => c.id), [antiga]); // antes dependia de estar entre as mais recentes
  assert.deepEqual(db.inbox({ filtro: 'marcados', limit: 3 }).map((c) => c.id), [antiga]);
  assert.deepEqual(db.inbox({ resp: 'Ana' }).map((c) => c.id), [antiga]);
  assert.equal(db.inbox({ resp: 'ninguem' }).length, 11);
  const p1 = db.inbox({ limit: 5 }); const p2 = db.inbox({ limit: 5, offset: 5 }); const p3 = db.inbox({ limit: 5, offset: 10 });
  assert.equal(p1.length, 5); assert.equal(p2.length, 5); assert.equal(p3.length, 2);
  assert.equal(new Set([...p1, ...p2, ...p3].map((c) => c.id)).size, 12);
  db.raw.close();
});

test('banco da versão anterior ganha as colunas e tabelas da Fase 0 sem perder dados', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiza-mig0-'));
  try {
    const f = path.join(dir, 'v1.db');
    const old = new DatabaseSync(f);
    old.exec(`CREATE TABLE messages (rowid_ INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, chat_id TEXT NOT NULL, from_me INTEGER NOT NULL DEFAULT 0, sender_name TEXT, ts INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'text', text TEXT NOT NULL DEFAULT '', UNIQUE(chat_id, id));
      CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, text TEXT NOT NULL, reason TEXT, status TEXT NOT NULL DEFAULT 'pending', error TEXT, created_at INTEGER NOT NULL, decided_at INTEGER);
      CREATE TABLE chat_log (id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO messages (id, chat_id, from_me, ts, text) VALUES ('a', 'x@s.whatsapp.net', 0, 5, 'antiga');
      INSERT INTO outbox (chat_id, text, status, created_at) VALUES ('x@s.whatsapp.net', 'rasc', 'sent', 5);
      INSERT INTO chat_log (role, content, created_at) VALUES ('user', 'oi velho', 5);`);
    old.close();
    const db = openDb(f);
    assert.equal(db.getMessages('x@s.whatsapp.net')[0].text, 'antiga');
    assert.equal(db.getMessages('x@s.whatsapp.net')[0].meta, null);
    assert.equal(db.listOutbox('historico')[0].kind, 'resposta');
    assert.equal(db.recentChatLog(5)[0].content, 'oi velho'); // o que já existia continua visível no site
    db.audit('Luiz', 'teste'); assert.equal(db.recentAudit(1)[0].acao, 'teste');
    db.raw.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
