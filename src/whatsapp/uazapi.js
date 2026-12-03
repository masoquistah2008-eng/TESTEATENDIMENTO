import { safeEqual } from '../auth.js';

// Driver da UAZAPI (a instância que a empresa já usa). O formato de status/connect/disconnect é o
// mesmo validado no dashboard-campinense (supabase/functions/whatsapp-instancia/uazapi.ts).
// ATENÇÃO: o webhook de entrada e o envio (/send/text) seguem o padrão da UAZAPI v2 mas AINDA NÃO foram
// validados com uma instância real: confira com 1 mensagem de teste (ver README).

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const digits = (v) => {
  const raw = isObj(v) ? str(v.user) : str(v);
  const d = raw?.split(/[:@]/)[0]?.replace(/\D/g, '');
  return d && d.length >= 10 && d.length <= 15 ? d : null;
};

function qrDataUrl(v) {
  const raw = str(v);
  if (!raw || raw.length > 200_000) return null;
  const url = raw.startsWith('data:') ? raw : `data:image/png;base64,${raw}`;
  return /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(url) ? url : null;
}

/** Lista branca: nunca repassa o corpo cru (traz o token da instância). */
export function parseStatus(body) {
  const root = isObj(body) ? body : {};
  const instance = isObj(root.instance) ? root.instance : root;
  const st = isObj(root.status) ? root.status : {};
  const label = (str(instance.status) ?? str(root.status) ?? '').toLowerCase();
  const connected = label === 'connected' || (st.connected === true && st.loggedIn !== false);
  const connecting = label === 'connecting';
  const disconnected = label === 'disconnected' || st.connected === false;
  if (!connected && !connecting && !disconnected) throw new Error('UAZAPI: resposta de status em formato inesperado');
  return {
    state: connected ? 'connected' : connecting ? 'qr' : 'disconnected',
    qr: connected ? null : qrDataUrl(instance.qrcode),
    me: connected ? digits(instance.owner) ?? digits(st.jid) ?? digits(instance.jid) : null,
  };
}

/** Extrai uma mensagem do webhook (formato tolerante). Retorna o objeto para db.saveMessage ou null. */
export function parseWebhook(body, nowFn = () => Math.floor(Date.now() / 1000)) {
  const ev = str(body?.EventType) || str(body?.event) || str(body?.type) || '';
  if (ev && !/messages?/i.test(ev)) return null;
  const m = isObj(body?.message) ? body.message : isObj(body?.data?.message) ? body.data.message : isObj(body?.data) ? body.data : null;
  if (!m) return null;
  const chatId = str(m.chatid) || str(m.chatId) || str(m.remoteJid) || str(body?.chat?.wa_chatid) || str(body?.chat?.id);
  const id = str(m.messageid) || str(m.id) || str(m.messageId);
  if (!chatId || !id || chatId.endsWith('@broadcast') || chatId.endsWith('@newsletter')) return null;
  const rawText = typeof m.text === 'string' ? m.text : typeof m.content === 'string' ? m.content : m.content?.text || m.caption || '';
  const type = (str(m.messageType) || str(m.type) || 'text').toLowerCase();
  if (/reaction/.test(type)) return null; // reação (👍) não é mensagem: não vira balão nem conta como não lida
  const c = isObj(m.content) ? m.content : {};
  const kind = /sticker/.test(type) ? 'sticker' : /image/.test(type) ? 'image' : /audio|ptt/.test(type) ? 'audio' : /video|ptv/.test(type) ? 'video' : /document/.test(type) ? 'document' : /^call/.test(type) ? 'call' : /contact/.test(type) ? 'contact' : 'text';
  const rotulo = { image: '[imagem]', audio: '[áudio]', video: '[vídeo]', document: '[documento]', sticker: '[figurinha]', call: c.isVideo ? '[chamada de vídeo]' : '[chamada de voz]' }[kind] || '';
  const text = String(rawText || '').trim() || rotulo;
  if (!text) return null;
  // metadados do arquivo (o arquivo em si só vem por /message/download, sob demanda)
  const meta = kind === 'text' || kind === 'call' || kind === 'contact' ? null : {
    mimetype: str(c.mimetype), fileName: str(c.fileName) || str(c.title), fileLength: Number(c.fileLength) || null, seconds: Number(c.seconds) || null,
    ptt: kind === 'audio' ? Boolean(c.PTT ?? c.ptt) : null, pageCount: Number(c.pageCount) || null, width: Number(c.width) || null, height: Number(c.height) || null,
    gif: kind === 'video' ? Boolean(c.gifPlayback) : kind === 'sticker' ? Boolean(c.isAnimated) : null,
  };
  let ts = Number(m.messageTimestamp ?? m.timestamp ?? 0);
  if (ts > 1e12) ts = Math.floor(ts / 1000);
  const isGroup = Boolean(m.isGroup ?? chatId.endsWith('@g.us'));
  const fromMe = Boolean(m.fromMe ?? m.fromme);
  return {
    id, chatId, fromMe, ts: ts || nowFn(), isGroup,
    senderName: fromMe ? 'Atendimento' : str(m.senderName) || str(m.pushName),
    kind, meta, status: fromMe ? str(m.status) : null,
    text,
    chatName: !isGroup && !fromMe ? str(m.senderName) || str(m.pushName) : null,
    phone: chatId.endsWith('@s.whatsapp.net') ? chatId.split('@')[0] : null,
  };
}

/** Evento `messages_update` (recibo de entrega/leitura): { chatId, ids, state } ou null. Formato tolerante; recibos de grupo são ignorados. */
export function parseReceipt(body) {
  if (!/messages_update/i.test(str(body?.EventType) || str(body?.event) || '')) return null;
  const ev = isObj(body?.event) ? body.event : {};
  const ids = (Array.isArray(ev.MessageIDs) ? ev.MessageIDs : Array.isArray(body?.MessageIDs) ? body.MessageIDs : []).map(str).filter(Boolean);
  const state = (str(body?.state) || str(ev.state) || str(ev.Type) || '').toLowerCase();
  const type = str(body?.type) || str(ev.type);
  if (/group/i.test(type) || !ids.length) return { chatId: null, ids: [], state: '' };
  const chat = str(ev.Chat) || str(ev.chat) || '';
  return { chatId: chat.endsWith('@s.whatsapp.net') ? chat : null, ids, state };
}

export function createUazapiDriver({ db, config, log = () => {}, fetchImpl = fetch, hooks = {} }) {
  const { url, token, webhookSecret } = config.uazapi;
  const base = url.replace(/\/+$/, '');
  let lastWebhookAt = null;
  let ignored = 0;
  let importing = false;
  const photoTry = new Map(); // chat -> última tentativa (não insiste a cada mensagem)
  const photoOf = (c) => str(c?.imagePreview) || str(c?.image);
  let cache = { at: 0, value: null };

  async function call(method, p, body, timeoutMs = 15_000) {
    if (!base || !token) throw new Error('UAZAPI_URL e UAZAPI_TOKEN não configurados');
    let res;
    try {
      res = await fetchImpl(`${base}${p}`, {
        method,
        headers: { accept: 'application/json', token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new Error(`UAZAPI ${method} ${p}: sem resposta`); // sem detalhes: a mensagem de rede pode trazer a URL
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`UAZAPI ${method} ${p}: HTTP ${res.status}`);
    if (!text) return null;
    try { return JSON.parse(text); } catch { throw new Error(`UAZAPI ${method} ${p}: resposta ilegível`); }
  }

  const driver = {
    name: 'uazapi',
    async init() {},
    async status() {
      if (Date.now() - cache.at < 2500 && cache.value) return cache.value;
      let value;
      try {
        value = { driver: 'uazapi', error: null, webhook: { ultimo: lastWebhookAt, ignorados: ignored }, ...parseStatus(await call('GET', '/instance/status')) };
      } catch (e) {
        value = { driver: 'uazapi', state: 'disconnected', qr: null, me: null, error: e.message, webhook: { ultimo: lastWebhookAt, ignorados: ignored } };
      }
      cache = { at: Date.now(), value };
      return value;
    },
    async connect() {
      cache = { at: 0, value: null };
      // a instância é a linha real do atendimento: se já está conectada, não mexe em nada
      const atual = parseStatus(await call('GET', '/instance/status'));
      if (atual.state === 'connected') return { driver: 'uazapi', error: null, ...atual };
      const s = parseStatus(await call('POST', '/instance/connect', {}));
      return { driver: 'uazapi', error: null, ...s };
    },
    async disconnect() {
      throw new Error('Para desconectar a linha do atendimento use o painel da Uazapi (aqui está bloqueado de propósito).');
    },
    async send(chatId, text) {
      const number = chatId.endsWith('@g.us') ? chatId : chatId.split('@')[0];
      const r = await call('POST', '/send/text', { number, text });
      return String(r?.messageid || r?.messageId || r?.id || r?.key?.id || '') || null;
    },
    /** Baixa o arquivo de UMA mensagem de mídia (a Uazapi decifra e devolve um link válido por ~2 dias). { data: Buffer, mimetype } */
    async fetchMedia(messageId, maxBytes = 25 * 1024 * 1024) {
      const r = await call('POST', '/message/download', { id: String(messageId), return_link: true, return_base64: false }, 45_000);
      const url = str(r?.fileURL) || str(r?.fileUrl) || str(r?.url);
      if (!url) throw new Error('a Uazapi não devolveu o arquivo');
      let u; try { u = new URL(url); } catch { throw new Error('link do arquivo inválido'); }
      if (u.protocol !== 'https:') throw new Error('link do arquivo não é https');
      if (/^(localhost$|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[)/i.test(u.hostname) || /\.(internal|local)$/i.test(u.hostname)) throw new Error('link do arquivo aponta para rede interna');
      let res;
      try { res = await fetchImpl(url, { signal: AbortSignal.timeout(60_000), redirect: 'follow' }); } catch { throw new Error('sem resposta ao baixar o arquivo'); } // sem detalhes: o link pode ter credencial
      if (!res.ok) throw new Error(`HTTP ${res.status} ao baixar o arquivo`);
      if (Number(res.headers.get('content-length') || 0) > maxBytes) throw new Error('arquivo grande demais');
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length > maxBytes) throw new Error('arquivo grande demais');
      return { data, mimetype: str(r?.mimetype) || str(res.headers.get('content-type')) || '' };
    },
    /** Atualiza a foto de perfil de UMA conversa (chat/find filtrado). `force` ignora a pausa entre tentativas. */
    async refreshPhoto(chatId, { force = false } = {}) {
      const last = photoTry.get(chatId) || 0;
      if (!force && Date.now() - last < 6 * 3600_000) return false;
      photoTry.set(chatId, Date.now());
      const r = await call('POST', '/chat/find', { operator: 'AND', wa_chatid: chatId, limit: 1 });
      const c = (Array.isArray(r?.chats) ? r.chats : []).find((x) => x.wa_chatid === chatId);
      const url = photoOf(c);
      if (url && db.getChat(chatId)) { db.setChatImage(chatId, url); return true; }
      return false;
    },
    /**
     * Importa conversas antigas da instância (a Uazapi só avisa mensagens NOVAS por webhook).
     * Pega as `conversas` mais recentes (sem grupos nem o número da dona) e as últimas `porConversa` mensagens de cada.
     * Conversas que ainda não existiam entram como já lidas (exceto as que a Uazapi marca como não lidas).
     */
    async importHistory({ conversas = 40, porConversa = 60, desdeDias = 0 } = {}) {
      if (importing) throw new Error('Já estou importando');
      importing = true;
      try {
        // desdeDias: traz TUDO que for mais novo que N dias (várias páginas por conversa), em vez de um número fixo de mensagens
        const corte = Number(desdeDias) > 0 ? Date.now() - Number(desdeDias) * 86_400_000 : 0;
        const msOf = (v) => { const n = Number(v) || 0; return n > 1e12 ? n : n * 1000; };
        const maxChats = Math.min(Math.max(Math.trunc(conversas) || 40, 1), corte ? 400 : 200);
        const per = Math.min(Math.max(Math.trunc(porConversa) || 60, 5), corte ? 600 : 200);
        let fim = false;
        const lista = [];
        let offset = 0;
        while (lista.length < maxChats && !fim) {
          const r = await call('POST', '/chat/find', { operator: 'AND', sort: '-wa_lastMsgTimestamp', limit: 50, offset });
          const rows = Array.isArray(r?.chats) ? r.chats : [];
          for (const c of rows) {
            if (corte && msOf(c.wa_lastMsgTimestamp) < corte) { fim = true; break; } // as conversas vêm da mais recente para a mais antiga
            const id = str(c.wa_chatid);
            if (!id || c.wa_isGroup || !id.endsWith('@s.whatsapp.net')) continue;
            if (hooks.owner?.isOwner({ chatId: id, phone: id.split('@')[0], isGroup: false })) continue;
            lista.push(c);
            if (lista.length >= maxChats) break;
          }
          if (!r?.pagination?.hasMore || !rows.length) break;
          offset = Number(r.pagination.nextOffset) || offset + rows.length;
        }
        let conversasOk = 0; let lidas = 0; let novas = 0;
        for (const c of lista) {
          const id = c.wa_chatid;
          const achadas = [];
          try {
            for (let off = 0, p = 0; p < 12; p++) { // a Uazapi devolve da mais nova para a mais antiga, em páginas
              const pg = await call('POST', '/message/find', off ? { chatid: id, limit: Math.min(100, per - achadas.length), offset: off } : { chatid: id, limit: corte ? Math.min(100, per) : per });
              const pagina = Array.isArray(pg?.messages) ? pg.messages : [];
              achadas.push(...pagina);
              const maisAntiga = pagina.length ? Math.min(...pagina.map((m) => msOf(m.messageTimestamp ?? m.timestamp))) : 0;
              if (!corte || !pg?.pagination?.hasMore || !pagina.length || maisAntiga < corte || achadas.length >= per) break;
              off = Number(pg.pagination.nextOffset) || off + pagina.length;
            }
          } catch (e) { log(`importação: ${String(e.message).slice(0, 120)}`); continue; }
          const existia = Boolean(db.getChat(id));
          const msgs = achadas.slice().reverse(); // da mais antiga para a mais nova
          for (const m of msgs) {
            const msg = parseWebhook({ EventType: 'messages', message: m }, db.now);
            if (!msg || msg.isGroup) continue;
            lidas++;
            if (db.saveMessage(msg)) novas++;
          }
          // nome salvo na agenda vale mais que o apelido (pushName) que o cliente escolheu
          const agenda = str(c.wa_contactName);
          const outro = str(c.name) || str(c.wa_name);
          const foto = photoOf(c);
          if (foto && db.getChat(id)) db.setChatImage(id, foto);
          if (agenda) db.setChatName(id, agenda);
          else if (outro && !db.getChat(id)?.name) db.setChatName(id, outro);
          if (!existia && db.getChat(id)) { db.markRead(id); if (Number(c.wa_unreadCount) > 0) db.markUnread(id); }
          conversasOk++;
        }
        return { conversas: conversasOk, mensagens: lidas, novas };
      } finally { importing = false; }
    },
    /** Recebe o POST da Uazapi. Retorna { status, body } para o servidor responder. */
    handleWebhook(req) {
      if (!webhookSecret) return { status: 404, body: { erro: 'webhook desativado' } };
      const given = String(req.query?.secret || req.headers['x-webhook-secret'] || '');
      if (!given || !safeEqual(given, webhookSecret)) return { status: 401, body: { erro: 'segredo inválido' } };
      lastWebhookAt = db.now();
      const rc = parseReceipt(req.body);
      if (rc) { // recibo de entrega/leitura: só atualiza o estado das mensagens que NÓS enviamos
        if (rc.state && rc.ids.length) db.setMessageStatus(rc.chatId, rc.ids, rc.state);
        return { status: 200, body: { ok: true } };
      }
      const msg = parseWebhook(req.body, db.now);
      if (!msg) { ignored++; return { status: 200, body: { ok: true, ignorado: true } }; }
      if (hooks.owner?.isOwner(msg)) { hooks.owner.handle(msg); return { status: 200, body: { ok: true } }; } // conversa com a Kiza: não é atendimento
      const novo = db.saveMessage(msg);
      if (novo) {
        log(`mensagem recebida via Uazapi (${msg.isGroup ? 'grupo' : 'conversa'})`); hooks.drafter?.notify(msg);
        // contato novo (ou foto com mais de 3 dias): busca a foto sem atrasar a resposta do webhook
        if (!msg.isGroup && !msg.fromMe) {
          const im = db.getChatImage(msg.chatId);
          if (!im?.image || db.now() - im.image_at > 3 * 86400) driver.refreshPhoto(msg.chatId).catch(() => {});
        }
      }
      return { status: 200, body: { ok: true } };
    },
  };
  return driver;
}
