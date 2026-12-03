import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';

const SKIP_KINDS = new Set(['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'pollUpdateMessage', 'editedMessage']);

const toNum = (v) => (v == null ? 0 : typeof v === 'number' ? v : typeof v.toNumber === 'function' ? v.toNumber() : Number(v));

/** Texto legível de uma mensagem (mídia vira um marcador + legenda). Retorna null para eventos que não são mensagens. */
export function describeMessage(m) {
  if (!m) return null;
  const kind = Object.keys(m).find((k) => k !== 'messageContextInfo') || '';
  if (SKIP_KINDS.has(kind)) return null;
  const cap = (x) => (x ? ` ${x}` : '');
  switch (kind) {
    case 'conversation': return { kind: 'text', text: m.conversation };
    case 'extendedTextMessage': return { kind: 'text', text: m.extendedTextMessage?.text || '' };
    case 'imageMessage': return { kind: 'image', text: `[imagem]${cap(m.imageMessage?.caption)}` };
    case 'videoMessage': return { kind: 'video', text: `[vídeo]${cap(m.videoMessage?.caption)}` };
    case 'audioMessage': return { kind: 'audio', text: '[áudio]' };
    case 'documentMessage': return { kind: 'document', text: `[documento: ${m.documentMessage?.fileName || 'arquivo'}]${cap(m.documentMessage?.caption)}` };
    case 'documentWithCaptionMessage': return describeMessage(m.documentWithCaptionMessage?.message);
    case 'locationMessage': return { kind: 'location', text: `[localização${m.locationMessage?.name ? ': ' + m.locationMessage.name : ''}]` };
    case 'contactMessage': return { kind: 'contact', text: '[contato]' };
    case 'stickerMessage': return { kind: 'sticker', text: '' };
    case 'buttonsResponseMessage': return { kind: 'text', text: m.buttonsResponseMessage?.selectedDisplayText || '' };
    case 'listResponseMessage': return { kind: 'text', text: m.listResponseMessage?.title || '' };
    default: return { kind: 'other', text: '' };
  }
}

export function createBaileysDriver({ db, config, log = () => {}, hooks = {} }) {
  const authDir = path.join(config.dataDir, 'wa-auth');
  let sock = null;
  let state = 'disconnected'; // disconnected | connecting | qr | connected
  let qr = null;
  let me = null;
  let error = null;
  let starting = false;
  let wantOn = false;
  let retry = 0;
  let timer = null;
  let lib = null;

  async function loadLib() {
    if (!lib) lib = await import('@whiskeysockets/baileys');
    return lib;
  }

  function store(msg, { live }) {
    const key = msg.key || {};
    const chatId = key.remoteJid;
    if (!chatId || chatId === 'status@broadcast' || chatId.endsWith('@broadcast') || chatId.endsWith('@newsletter')) return;
    const content = msg.message ? lib.normalizeMessageContent(msg.message) : null;
    const d = describeMessage(content);
    if (!d || !d.text) return;
    const isGroup = chatId.endsWith('@g.us');
    const alt = key.remoteJidAlt || '';
    const phoneJid = chatId.endsWith('@s.whatsapp.net') ? chatId : alt.endsWith('@s.whatsapp.net') ? alt : '';
    const rec = {
      id: key.id, chatId, fromMe: Boolean(key.fromMe),
      senderName: key.fromMe ? 'Atendimento' : msg.pushName || null,
      ts: toNum(msg.messageTimestamp) || db.now(),
      kind: d.kind, text: d.text,
      chatName: !isGroup && !key.fromMe ? msg.pushName || null : null,
      phone: phoneJid ? phoneJid.split('@')[0] : null,
      isGroup,
    };
    if (hooks.owner?.isOwner(rec)) { if (live) hooks.owner.handle(rec); return; } // conversa com a Kiza: não é atendimento
    const novo = db.saveMessage(rec);
    if (live) { log(`mensagem recebida (${isGroup ? 'grupo' : 'conversa'})`); if (novo) hooks.drafter?.notify(rec); }
  }

  async function start() {
    if (sock || starting) return;
    starting = true;
    try {
      const b = await loadLib();
      fs.mkdirSync(authDir, { recursive: true });
      const { state: auth, saveCreds } = await b.useMultiFileAuthState(authDir);
      const versionInfo = await b.fetchLatestBaileysVersion().catch(() => null);
      state = 'connecting';
      error = null;
      sock = b.makeWASocket({
        ...(versionInfo?.version ? { version: versionInfo.version } : {}),
        auth,
        logger: pino({ level: 'silent' }),
        browser: b.Browsers.appropriate('Kiza'),
        markOnlineOnConnect: false, // o celular continua recebendo as notificações
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
      });
      const mine = sock;
      mine.ev.on('creds.update', saveCreds);

      mine.ev.on('connection.update', async (u) => {
        if (mine !== sock) return;
        if (u.qr) {
          try { qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 }); state = 'qr'; } catch { /* ignora */ }
        }
        if (u.connection === 'open') {
          state = 'connected'; qr = null; error = null; retry = 0;
          me = (mine.user?.id || '').split(/[:@]/)[0] || null;
          log('WhatsApp conectado');
        }
        if (u.connection === 'close') {
          const code = u.lastDisconnect?.error?.output?.statusCode;
          const registered = Boolean(mine.authState?.creds?.registered);
          sock = null; qr = null;
          if (code === b.DisconnectReason.loggedOut) {
            fs.rmSync(authDir, { recursive: true, force: true });
            state = 'disconnected'; me = null; wantOn = false;
            error = 'Sessão encerrada pelo celular. Gere um novo QR.';
            return;
          }
          if (!wantOn) { state = 'disconnected'; return; }
          if (!registered) {
            // QR nunca foi lido: não fica gerando QR sozinho para sempre.
            state = 'disconnected'; wantOn = false; error = 'O QR expirou. Clique em "Gerar QR" de novo.';
            return;
          }
          state = 'connecting';
          const wait = code === b.DisconnectReason.restartRequired ? 500 : Math.min(30_000, 2000 * 2 ** retry++);
          log(`conexão fechada (código ${code ?? '?'}), tentando de novo em ${Math.round(wait / 1000)}s`);
          clearTimeout(timer);
          timer = setTimeout(() => start().catch((e) => { error = e.message; }), wait);
        }
      });

      mine.ev.on('messages.upsert', ({ messages, type }) => {
        for (const m of messages || []) { try { store(m, { live: type === 'notify' }); } catch (e) { log(`erro ao guardar mensagem: ${e.message}`); } }
      });
      mine.ev.on('messaging-history.set', ({ messages }) => {
        let n = 0;
        for (const m of messages || []) { try { store(m, { live: false }); n++; } catch { /* ignora */ } }
        if (n) log(`histórico inicial recebido: ${n} mensagens`);
      });
      const names = (list) => { for (const c of list || []) if (c?.id && c?.name && !c.id.endsWith('@g.us')) db.setChatName(c.id, c.name); };
      mine.ev.on('contacts.upsert', (list) => { for (const c of list || []) if (c?.id && (c.name || c.notify)) db.setChatName(c.id, c.name || c.notify); });
      mine.ev.on('chats.upsert', names);
      mine.ev.on('chats.update', names);
    } catch (e) {
      sock = null; state = 'disconnected'; error = e.message;
      log(`falha ao iniciar WhatsApp: ${e.message}`);
    } finally {
      starting = false;
    }
  }

  return {
    name: 'baileys',
    /** Reconecta sozinho no boot se já existe sessão salva. */
    async init() {
      if (fs.existsSync(path.join(authDir, 'creds.json'))) { wantOn = true; await start(); }
    },
    status() {
      return { driver: 'baileys', state, qr, me, error };
    },
    async connect() {
      wantOn = true; error = null; retry = 0;
      await start();
      return this.status();
    },
    async disconnect() {
      wantOn = false; clearTimeout(timer);
      const s = sock; sock = null;
      try { await s?.logout(); } catch { /* já caiu */ }
      fs.rmSync(authDir, { recursive: true, force: true });
      state = 'disconnected'; qr = null; me = null; error = null;
    },
    async send(chatId, text) {
      if (!sock || state !== 'connected') throw new Error('WhatsApp não está conectado');
      const r = await sock.sendMessage(chatId, { text });
      return r?.key?.id || null;
    },
    handleWebhook() { return null; },
  };
}
