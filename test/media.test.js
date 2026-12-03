import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { createApp } from '../server.js';
import { createMedia, safeType } from '../src/media.js';
import { createUazapiDriver } from '../src/whatsapp/uazapi.js';

const H = { 'content-type': 'application/json', 'x-requested-with': 'kiza' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kiza-media-'));

test('tipos: só o que o navegador pode mostrar vai "inline"; HTML/SVG/desconhecido vira download seguro', () => {
  assert.deepEqual(safeType('image/jpeg'), { base: 'image/jpeg', header: 'image/jpeg', inline: true });
  assert.equal(safeType('audio/ogg; codecs=opus').header, 'audio/ogg; codecs=opus');
  assert.equal(safeType('application/pdf').inline, true);
  for (const t of ['text/html', 'image/svg+xml', 'application/javascript', '', undefined, 'audio/ogg; codecs=<script>']) {
    const r = safeType(t);
    if (t === 'audio/ogg; codecs=<script>') { assert.equal(r.header, 'audio/ogg'); continue; }
    assert.equal(r.inline, false); assert.equal(r.header, 'application/octet-stream');
  }
});

test('createMedia: baixa uma vez (mesmo com pedidos juntos), guarda no disco, lembra falha por 5 min, limpa o antigo', async () => {
  const dir = tmp(); let chamadas = 0;
  const wa = { fetchMedia: async (id) => { chamadas++; await new Promise((r) => setTimeout(r, 20)); if (id === 'ruim') throw new Error('HTTP 404'); return { data: Buffer.from('conteudo-' + id), mimetype: 'image/png' }; } };
  const media = createMedia({ dir, wa, maxBytes: 1000, keepDays: 90 });
  const [a, b] = await Promise.all([media.get('m1'), media.get('m1')]);
  assert.equal(chamadas, 1); assert.deepEqual(a, b); assert.equal(a.tipo.base, 'image/png');
  assert.equal(fs.readFileSync(path.join(a.root, a.file), 'utf8'), 'conteudo-m1');
  await media.get('m1'); assert.equal(chamadas, 1); // do disco
  await assert.rejects(() => media.get('ruim'), (e) => e.status === 502 && /2 dias/.test(e.message));
  await assert.rejects(() => media.get('ruim'), (e) => e.status === 502);
  assert.equal(chamadas, 2); // a 2ª falha não foi à Uazapi
  const grande = createMedia({ dir: tmp(), wa: { fetchMedia: async () => ({ data: Buffer.alloc(2000), mimetype: 'image/png' }) }, maxBytes: 1000 });
  await assert.rejects(() => grande.get('g'), /maior que/);
  await assert.rejects(() => createMedia({ dir: tmp(), wa: {} }).get('x'), (e) => e.status === 501);
  // limpeza: arquivo "não aberto há 100 dias" some, o recente fica
  const velho = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.bin')));
  const dias100 = new Date(Date.now() - 100 * 86400_000); fs.utimesSync(velho, dias100, dias100);
  await media.get('m2');
  assert.equal(media.prune(), 1);
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.bin')).length, 1);
});

test('uazapi fetchMedia: pede o arquivo, baixa só de https público, limita tamanho e não vaza o link no erro', async () => {
  const db = openDb(':memory:');
  const pedidos = [];
  const mk = (resp, down) => createUazapiDriver({ db, config: { uazapi: { url: 'https://x.exemplo', token: 'TOK', webhookSecret: 's' } }, hooks: {},
    fetchImpl: async (url, opt) => { pedidos.push([String(url), opt?.method || 'GET']); return String(url).includes('/message/download') ? { ok: true, text: async () => JSON.stringify(resp) } : down(url); } });
  const ok = mk({ fileURL: 'https://cdn.exemplo/a.png?k=SEGREDO', mimetype: 'image/png' }, async () => ({ ok: true, headers: { get: () => '3' }, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }));
  const r = await ok.fetchMedia('ABC');
  assert.equal(r.data.length, 3); assert.equal(r.mimetype, 'image/png');
  assert.deepEqual(pedidos[0], ['https://x.exemplo/message/download', 'POST']);
  for (const url of ['http://cdn.exemplo/a.png', 'https://127.0.0.1/a.png', 'https://localhost/a.png', 'https://10.0.0.5/a.png']) {
    await assert.rejects(() => mk({ fileURL: url }, async () => { throw new Error('não devia baixar'); }).fetchMedia('X'));
  }
  await assert.rejects(() => mk({}, async () => ({})).fetchMedia('X'), /não devolveu/);
  const falha = mk({ fileURL: 'https://cdn.exemplo/a.png?k=SEGREDO' }, async () => { throw new Error('boom https://cdn.exemplo/a.png?k=SEGREDO'); });
  await assert.rejects(() => falha.fetchMedia('X'), (e) => !/SEGREDO/.test(e.message));
  await assert.rejects(() => mk({ fileURL: 'https://cdn.exemplo/a' }, async () => ({ ok: true, headers: { get: () => '999999999' }, arrayBuffer: async () => new ArrayBuffer(0) })).fetchMedia('X'), /grande/);
  db.raw.close();
});

test('http: arquivo da mensagem exige login, serve só tipos seguros, 404 para texto/outra conversa, erro claro quando falha', async () => {
  const db = openDb(':memory:');
  const cid = '5511911112222@s.whatsapp.net';
  const ts = db.now();
  db.saveMessage({ id: 'IMG1', chatId: cid, fromMe: false, ts, kind: 'image', text: '[imagem]', meta: { mimetype: 'image/jpeg' }, chatName: 'Cliente', phone: '5511911112222', isGroup: false });
  db.saveMessage({ id: 'DOC1', chatId: cid, fromMe: false, ts: ts + 1, kind: 'document', text: '[documento]', meta: { fileName: 'nota<1>.pdf', mimetype: 'application/pdf' }, isGroup: false });
  db.saveMessage({ id: 'HTM1', chatId: cid, fromMe: false, ts: ts + 2, kind: 'document', text: '[documento]', meta: { fileName: 'x.html' }, isGroup: false });
  db.saveMessage({ id: 'OFF1', chatId: cid, fromMe: false, ts: ts + 3, kind: 'image', text: '[imagem]', isGroup: false });
  db.saveMessage({ id: 'TXT1', chatId: cid, fromMe: false, ts: ts + 4, kind: 'text', text: 'oi', isGroup: false });
  const arquivos = { IMG1: ['image/jpeg', 'JPEGDATA'], DOC1: ['application/pdf', '%PDF-1.4 x'], HTM1: ['text/html', '<script>alert(1)</script>'] };
  const wa = { name: 'fake', status: async () => ({ state: 'connected' }), send: async () => 'x', handleWebhook: () => null,
    fetchMedia: async (id) => { if (!arquivos[id]) throw new Error('HTTP 410'); return { data: Buffer.from(arquivos[id][1]), mimetype: arquivos[id][0] }; } };
  const media = createMedia({ dir: tmp(), wa });
  const app = createApp({ config: { appPassword: 'senha-teste', sessionSecret: 'seg', sessionHours: 1, learn: { includeGroups: false } }, db, wa, ssw: { configured: false }, getChain: () => [], media });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const u = (mid, c = cid) => `${base}/api/inbox/${encodeURIComponent(c)}/midia/${mid}`;
    assert.equal((await fetch(u('IMG1'))).status, 401);
    const l = await fetch(`${base}/api/login`, { method: 'POST', headers: H, body: JSON.stringify({ usuario: 'Luiz', senha: 'senha-teste' }) });
    const prov = l.headers.get('set-cookie').split(';')[0];
    const s = await fetch(`${base}/api/senha`, { method: 'POST', headers: { ...H, cookie: prov }, body: JSON.stringify({ nova: 'senha-pessoal-luiz' }) });
    const cookie = s.headers.get('set-cookie').split(';')[0];
    const get = (mid, c) => fetch(u(mid, c), { headers: { cookie } });
    const img = await get('IMG1');
    assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/jpeg');
    assert.match(img.headers.get('content-disposition'), /^inline/); assert.equal(await img.text(), 'JPEGDATA');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    const pdf = await get('DOC1');
    assert.match(pdf.headers.get('content-disposition'), /^inline; filename\*=UTF-8''nota_1_\.pdf$/);
    const baixar = await fetch(u('DOC1') + '?baixar=1', { headers: { cookie } });
    assert.match(baixar.headers.get('content-disposition'), /^attachment/);
    const html = await get('HTM1'); // tipo perigoso: nunca "inline"
    assert.equal(html.headers.get('content-type'), 'application/octet-stream'); assert.match(html.headers.get('content-disposition'), /^attachment/);
    const off = await get('OFF1'); assert.equal(off.status, 502); assert.match((await off.json()).erro, /2 dias/);
    assert.equal((await get('TXT1')).status, 404); // mensagem de texto não tem arquivo
    assert.equal((await get('NAO_EXISTE')).status, 404);
    assert.equal((await get('IMG1', '5511999999999@s.whatsapp.net')).status, 404); // outra conversa
    // a lista de mensagens traz kind e meta para a tela desenhar o arquivo
    const conv = await (await fetch(`${base}/api/inbox/${encodeURIComponent(cid)}`, { headers: { cookie } })).json();
    assert.equal(conv.mensagens.find((m) => m.id === 'DOC1').meta.fileName, 'nota<1>.pdf');
    assert.equal(conv.mensagens.find((m) => m.id === 'IMG1').kind, 'image');
  } finally { await new Promise((r) => server.close(r)); db.raw.close(); }
});
