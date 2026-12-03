import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createUazapiDriver } from '../src/whatsapp/uazapi.js';
import { createSync } from '../src/sync.js';

const DIA = 86_400_000;
const resp = (b) => ({ ok: true, text: async () => JSON.stringify(b) });

test('importação por período: pega tudo até N dias (várias páginas), para na primeira conversa mais velha e não duplica', async () => {
  const db = openDb(':memory:');
  const agora = Date.now();
  const A = '5511900000001@s.whatsapp.net'; const B = '5511900000002@s.whatsapp.net'; const C = '5511900000003@s.whatsapp.net';
  const chats = [
    { wa_chatid: A, wa_isGroup: false, wa_lastMsgTimestamp: agora - 1 * DIA },
    { wa_chatid: B, wa_isGroup: false, wa_lastMsgTimestamp: agora - 3 * DIA },
    { wa_chatid: C, wa_isGroup: false, wa_lastMsgTimestamp: agora - 30 * DIA }, // fora do período: nem é consultada
  ];
  // B tem 3 páginas (da mais nova para a mais antiga): 2-3 dias, 6-7 dias e 20 dias atrás
  const pagB = [
    Array.from({ length: 3 }, (_, k) => ({ messageid: `b1-${k}`, chatid: B, text: 'recente ' + k, fromMe: false, messageTimestamp: agora - (2 + k * 0.1) * DIA })),
    Array.from({ length: 3 }, (_, k) => ({ messageid: `b2-${k}`, chatid: B, text: 'semana ' + k, fromMe: true, messageTimestamp: agora - (6 + k * 0.1) * DIA })),
    Array.from({ length: 3 }, (_, k) => ({ messageid: `b3-${k}`, chatid: B, text: 'antiga ' + k, fromMe: false, messageTimestamp: agora - (20 + k) * DIA })),
  ];
  const chamadas = { msgA: 0, msgB: 0, msgC: 0, chatFind: 0 };
  const fetchImpl = async (url, opt) => {
    const body = opt.body ? JSON.parse(opt.body) : {};
    if (url.endsWith('/chat/find')) { chamadas.chatFind++; return resp({ chats, pagination: { hasMore: false } }); }
    if (body.chatid === A) { chamadas.msgA++; return resp({ messages: [{ messageid: 'a1', chatid: A, text: 'oi', fromMe: false, messageTimestamp: agora - 1 * DIA }], pagination: { hasMore: false } }); }
    if (body.chatid === C) { chamadas.msgC++; return resp({ messages: [], pagination: { hasMore: false } }); }
    chamadas.msgB++;
    const p = Math.floor((body.offset || 0) / 3);
    return resp({ messages: pagB[p] || [], pagination: { hasMore: p < 2, nextOffset: (p + 1) * 3 } });
  };
  const drv = createUazapiDriver({ db, config: { uazapi: { url: 'https://u.exemplo', token: 't', webhookSecret: 's' } }, fetchImpl });
  const r = await drv.importHistory({ conversas: 400, porConversa: 600, desdeDias: 7 });
  assert.equal(chamadas.msgA, 1); assert.equal(chamadas.msgC, 0, 'conversa de 30 dias atrás não é consultada');
  assert.equal(chamadas.msgB, 3, 'continua paginando enquanto a página ainda tem mensagens dentro do período e para na que passa dele');
  assert.equal(r.conversas, 2);
  assert.equal(db.getMessages(B, 50).length, 9); // as 6 do período + as 3 antigas da última página (inofensivas)
  assert.ok(db.getMessages(B, 50).some((m) => m.text === 'semana 2'), 'trouxe as mensagens de ~6 dias atrás');
  // repetir não duplica
  const r2 = await drv.importHistory({ conversas: 400, porConversa: 600, desdeDias: 7 });
  assert.equal(r2.novas, 0);
  assert.equal(db.getMessages(B, 50).length, 9);
  db.raw.close();
});

test('sincronização automática: roda ao abrir o site com intervalo mínimo, registra o resultado e o erro, e só existe no modo Uazapi', async () => {
  const db = openDb(':memory:');
  const chamadas = [];
  let falha = false;
  const wa = { importHistory: async (o) => { chamadas.push(o); if (falha) throw new Error('Uazapi fora do ar'); return { conversas: 3, mensagens: 20, novas: 5 }; } };
  const sync = createSync({ wa, db, dias: 7, minGapSeg: 300 });
  assert.equal(sync.info().ultima, null);
  assert.equal(sync.maybe(), true);                       // ninguém sincronizou ainda: roda
  await sync.run(1, 'espera');                            // (a corrida em andamento é reaproveitada)
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(chamadas[0], { conversas: 400, porConversa: 600, desdeDias: 1 });
  const i = sync.info();
  assert.equal(i.novas, 5); assert.equal(i.conversas, 3); assert.ok(i.ultima > 0); assert.equal(i.rodando, false); assert.equal(i.erro, null);
  assert.equal(sync.maybe(), false);                      // acabou de rodar: não repete a cada abertura
  // o início do servidor pede pelo menos a janela configurada (7 dias)
  await sync.run(7, 'início');
  assert.equal(chamadas.at(-1).desdeDias, 7);
  // falha fica registrada e não derruba nada
  falha = true; db.setKv('sync_at', '0');
  assert.equal(sync.maybe(), true); await new Promise((r) => setTimeout(r, 10));
  assert.match(sync.info().erro, /fora do ar/);
  // sem importHistory (modo QR) não faz nada
  const qr = createSync({ wa: {}, db });
  assert.equal(qr.maybe(), false); assert.equal(qr.info().suporta, false); assert.equal(typeof qr.start(), 'function');
  db.raw.close();
});
