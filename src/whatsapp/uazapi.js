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
  const text = String(rawText || '').trim() || (/image/.test(type) ? '[imagem]' : /audio|ptt/.test(type) ? '[áudio]' : /video/.test(type) ? '[vídeo]' : /document/.test(type) ? '[documento]' : '');
  if (!text) return null;
  let ts = Number(m.messageTimestamp ?? m.timestamp ?? 0);
  if (ts > 1e12) ts = Math.floor(ts / 1000);
  const isGroup = Boolean(m.isGroup ?? chatId.endsWith('@g.us'));
  const fromMe = Boolean(m.fromMe ?? m.fromme);
  return {
    id, chatId, fromMe, ts: ts || nowFn(), isGroup,
    senderName: fromMe ? 'Atendimento' : str(m.senderName) || str(m.pushName),
    kind: /image|audio|video|document/.test(type) ? type.replace(/message$/, '') : 'text',
    text,
    chatName: !isGroup && !fromMe ? str(m.senderName) || str(m.pushName) : null,
    phone: chatId.endsWith('@s.whatsapp.net') ? chatId.split('@')[0] : null,
  };
}

export function createUazapiDriver({ db, config, log = () => {}, fetchImpl = fetch, hooks = {} }) {
  const { url, token, webhookSecret } = config.uazapi;
  const base = url.replace(/\/+$/, '');
  let lastWebhookAt = null;
  let ignored = 0;
  let cache = { at: 0, value: null };

  async function call(method, p, body) {
    if (!base || !token) throw new Error('UAZAPI_URL e UAZAPI_TOKEN não configurados');
    let res;
    try {
      res = await fetchImpl(`${base}${p}`, {
        method,
        headers: { accept: 'application/json', token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error(`UAZAPI ${method} ${p}: sem resposta`); // sem detalhes: a mensagem de rede pode trazer a URL
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`UAZAPI ${method} ${p}: HTTP ${res.status}`);
    if (!text) return null;
    try { return JSON.parse(text); } catch { throw new Error(`UAZAPI ${method} ${p}: resposta ilegível`); }
  }

  return {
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
    /** Recebe o POST da Uazapi. Retorna { status, body } para o servidor responder. */
    handleWebhook(req) {
      if (!webhookSecret) return { status: 404, body: { erro: 'webhook desativado' } };
      const given = String(req.query?.secret || req.headers['x-webhook-secret'] || '');
      if (!given || !safeEqual(given, webhookSecret)) return { status: 401, body: { erro: 'segredo inválido' } };
      lastWebhookAt = db.now();
      const msg = parseWebhook(req.body, db.now);
      if (!msg) { ignored++; return { status: 200, body: { ok: true, ignorado: true } }; }
      if (hooks.owner?.isOwner(msg)) { hooks.owner.handle(msg); return { status: 200, body: { ok: true } }; } // conversa com a Kiza: não é atendimento
      const novo = db.saveMessage(msg);
      if (novo) { log(`mensagem recebida via Uazapi (${msg.isGroup ? 'grupo' : 'conversa'})`); hooks.drafter?.notify(msg); }
      return { status: 200, body: { ok: true } };
    },
  };
}
