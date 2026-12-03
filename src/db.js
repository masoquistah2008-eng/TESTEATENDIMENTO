import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite'; // SQLite embutido no Node (>= 22.13): sem módulo nativo para compilar

/** Banco próprio do atendimento (nunca reutiliza o DATABASE_PATH da Kiza, para não misturar dados). */
export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      name TEXT,
      phone TEXT,
      is_group INTEGER NOT NULL DEFAULT 0,
      last_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS messages (
      rowid_ INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      from_me INTEGER NOT NULL DEFAULT 0,
      sender_name TEXT,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'text',
      text TEXT NOT NULL DEFAULT '',
      UNIQUE(chat_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_id, ts);
    CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);
    CREATE TABLE IF NOT EXISTS knowledge_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      messages_upto INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL UNIQUE,
      content TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      text TEXT NOT NULL,
      reason TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      error TEXT,
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS chat_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS chat_ai (
      chat_id TEXT PRIMARY KEY,
      upto TEXT NOT NULL,
      data TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS learn_cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      msg_id TEXT NOT NULL,
      contexto TEXT NOT NULL,
      entendi TEXT,
      resposta TEXT,
      real_reply TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      correcao TEXT,
      por TEXT,
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      UNIQUE(chat_id, msg_id)
    );
  `);
  // colunas da caixa de entrada da equipe (bancos antigos ganham as colunas sem perder nada)
  const cols = db.prepare('PRAGMA table_info(chats)').all().map((c) => c.name);
  if (!cols.includes('assigned_to')) db.exec('ALTER TABLE chats ADD COLUMN assigned_to TEXT');
  if (!cols.includes('starred')) db.exec('ALTER TABLE chats ADD COLUMN starred INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('unread_forced')) db.exec('ALTER TABLE chats ADD COLUMN unread_forced INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('image')) db.exec('ALTER TABLE chats ADD COLUMN image TEXT');
  if (!cols.includes('image_at')) db.exec('ALTER TABLE chats ADD COLUMN image_at INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('read_ts')) {
    db.exec('ALTER TABLE chats ADD COLUMN read_ts INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE chats SET read_ts = last_ts'); // o que já existia conta como lido
  }

  // Fase 0 da reforma: só ADICIONA colunas/tabelas (nada é apagado ou reescrito).
  const addCol = (table, col, ddl) => {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  };
  addCol('outbox', 'decided_by', 'TEXT');                       // quem aprovou/recusou
  addCol('outbox', 'sent_msg_id', 'TEXT');                      // id da mensagem enviada (liga a aprovação à conversa)
  addCol('outbox', 'kind', "TEXT NOT NULL DEFAULT 'resposta'"); // tipo de ação (hoje só 'resposta'; coleta etc. no futuro)
  addCol('messages', 'meta', 'TEXT');                           // metadados de mídia (JSON enxuto: tipo, nome, tamanho, duração…)
  addCol('messages', 'status', 'TEXT');                         // entrega das enviadas: sent/delivered/read/failed…
  addCol('chat_log', 'canal', "TEXT NOT NULL DEFAULT 'site'");  // 'site' (equipe) ou 'whatsapp' (conversa pessoal da dona)
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      name TEXT PRIMARY KEY,
      hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS transcricoes (
      chat_id TEXT NOT NULL,
      msg_id TEXT NOT NULL,
      texto TEXT NOT NULL,
      provedor TEXT,
      modelo TEXT,
      suspeito INTEGER NOT NULL DEFAULT 0,
      por TEXT,
      at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, msg_id)
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      usuario TEXT,
      acao TEXT NOT NULL,
      detalhe TEXT
    );
  `);
  addCol('transcricoes', 'aviso', 'TEXT'); // por que o 1º motor não foi usado (ex.: "Gemini sem chave")

  const now = () => Math.floor(Date.now() / 1000);
  const META_KEYS = ['mimetype', 'fileName', 'fileLength', 'seconds', 'ptt', 'pageCount', 'width', 'height', 'gif', 'caption'];
  const cleanMeta = (m) => {
    if (!m || typeof m !== 'object') return null;
    const o = {};
    for (const k of META_KEYS) {
      const v = m[k];
      if (v === undefined || v === null || v === '') continue;
      o[k] = typeof v === 'string' ? v.slice(0, 200) : v;
    }
    return Object.keys(o).length ? JSON.stringify(o) : null;
  };
  const parseMeta = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  const STATUS_RANK = { queued: 0, sent: 1, delivered: 2, read: 3, played: 4 };
  const like =(s) => `%${String(s).replace(/[\\%_]/g, (c) => '\\' + c)}%`;

  const q = {
    upsertChat: db.prepare(`
      INSERT INTO chats (id, name, phone, is_group, last_ts) VALUES (@id, @name, @phone, @is_group, @ts)
      ON CONFLICT(id) DO UPDATE SET
        name = COALESCE(@name, chats.name),
        phone = COALESCE(@phone, chats.phone),
        last_ts = MAX(chats.last_ts, @ts)`),
    insertMessage: db.prepare(`
      INSERT OR IGNORE INTO messages (id, chat_id, from_me, sender_name, ts, kind, text, meta, status)
      VALUES (@id, @chat_id, @from_me, @sender_name, @ts, @kind, @text, @meta, @status)`),
    setChatName: db.prepare(`UPDATE chats SET name = @name WHERE id = @id`),
  };

  const api = {
    raw: db,
    now,

    /** Guarda uma mensagem. Retorna true se era nova. */
    saveMessage({ id, chatId, fromMe, senderName, ts, kind, text, chatName, phone, isGroup, meta, status }) {
      if (!id || !chatId) return false;
      const t = ts || now();
      q.upsertChat.run({ id: chatId, name: chatName || null, phone: phone || null, is_group: isGroup ? 1 : 0, ts: t });
      const r = q.insertMessage.run({
        id: String(id), chat_id: chatId, from_me: fromMe ? 1 : 0,
        sender_name: senderName || null, ts: t, kind: kind || 'text', text: String(text || '').slice(0, 8000),
        meta: cleanMeta(meta), status: fromMe && status ? String(status).toLowerCase().slice(0, 20) : null,
      });
      // Uma pessoa respondeu (pelo site ou pelo celular): rascunho pendente dessa conversa, criado ANTES da resposta, fica obsoleto.
      if (r.changes > 0 && fromMe) {
        db.prepare(`UPDATE outbox SET status = 'obsolete', error = 'a conversa já foi respondida por uma pessoa', decided_at = @n
          WHERE chat_id = @c AND status = 'pending' AND created_at <= @t + 2`).run({ n: now(), c: chatId, t });
      }
      return r.changes > 0;
    },
    /** Estado de entrega de mensagens enviadas (nunca volta de "lida" para "enviada"; falha/expirada só vale se ainda não foi entregue). */
    setMessageStatus(chatId, ids, state) {
      const s = String(state || '').toLowerCase();
      if (!s || !Array.isArray(ids) || !ids.length) return 0;
      let n = 0;
      for (const raw of ids.slice(0, 100)) {
        const id = String(raw);
        const row = db.prepare('SELECT rowid_, status FROM messages WHERE from_me = 1 AND (id = @id OR id LIKE @suf) AND (@c IS NULL OR chat_id = @c) LIMIT 1')
          .get({ id, suf: `%:${id}`, c: chatId || null });
        if (!row) continue;
        const cur = STATUS_RANK[row.status];
        const nxt = STATUS_RANK[s];
        // estados de progresso só avançam; falha/expirada/cancelada só valem se ainda não foi entregue
        const ok = nxt !== undefined ? (cur === undefined || nxt > cur) : (cur === undefined || cur < STATUS_RANK.delivered);
        if (ok && row.status !== s) { db.prepare('UPDATE messages SET status = ? WHERE rowid_ = ?').run(s, row.rowid_); n++; }
      }
      return n;
    },
    setChatName(id, name) {
      if (id && name) q.setChatName.run({ id, name: String(name).slice(0, 120) });
    },

    listChats({ limit = 15, includeGroups = false } = {}) {
      return db.prepare(`
        SELECT c.id, c.name, c.phone, c.is_group, c.last_ts,
          (SELECT text FROM messages m WHERE m.chat_id = c.id ORDER BY ts DESC, rowid_ DESC LIMIT 1) AS last_text,
          (SELECT from_me FROM messages m WHERE m.chat_id = c.id ORDER BY ts DESC, rowid_ DESC LIMIT 1) AS last_from_me
        FROM chats c
        WHERE (@groups = 1 OR c.is_group = 0)
        ORDER BY c.last_ts DESC LIMIT @limit`).all({ groups: includeGroups ? 1 : 0, limit: Math.min(Math.max(limit, 1), 200) });
    },
    getChat(id) {
      return db.prepare(`SELECT id, name, phone, is_group, last_ts, assigned_to, starred, read_ts, (image IS NOT NULL AND image <> '') AS has_photo FROM chats WHERE id = ?`).get(id);
    },
    getMessages(chatId, limit = 30) {
      const rows = db.prepare(`
        SELECT id, from_me, sender_name, ts, kind, text, meta, status FROM messages
        WHERE chat_id = ? ORDER BY ts DESC, rowid_ DESC LIMIT ?`).all(chatId, Math.min(Math.max(limit, 1), 300));
      const tr = rows.some((r) => r.kind === 'audio')
        ? new Map(db.prepare('SELECT msg_id, texto, provedor, modelo, suspeito, aviso FROM transcricoes WHERE chat_id = ?').all(chatId).map((t) => [t.msg_id, t]))
        : new Map();
      return rows.reverse().map((r) => {
        const t = tr.get(r.id);
        return { ...r, meta: parseMeta(r.meta), ...(t ? { transcricao: t.texto, transcricao_info: { provedor: t.provedor, modelo: t.modelo, suspeito: Boolean(t.suspeito), aviso: t.aviso || null } } : {}) };
      });
    },
    getTranscricao(chatId, msgId) {
      const t = db.prepare('SELECT texto, provedor, modelo, suspeito, aviso, por, at FROM transcricoes WHERE chat_id = ? AND msg_id = ?').get(chatId, msgId);
      return t ? { ...t, suspeito: Boolean(t.suspeito) } : null;
    },
    saveTranscricao(chatId, msgId, { texto, provedor, modelo, suspeito = false, aviso = null, por = null }) {
      db.prepare(`INSERT INTO transcricoes (chat_id, msg_id, texto, provedor, modelo, suspeito, aviso, por, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id, msg_id) DO UPDATE SET texto = excluded.texto, provedor = excluded.provedor, modelo = excluded.modelo, suspeito = excluded.suspeito, aviso = excluded.aviso, por = excluded.por, at = excluded.at`)
        .run(chatId, msgId, String(texto).slice(0, 20000), provedor || null, modelo || null, suspeito ? 1 : 0, aviso ? String(aviso).slice(0, 300) : null, por, Math.floor(Date.now() / 1000));
    },
    getMessage(chatId, id) {
      const r = db.prepare('SELECT id, chat_id, from_me, ts, kind, text, meta FROM messages WHERE chat_id = ? AND id = ?').get(chatId, id);
      return r ? { ...r, meta: parseMeta(r.meta) } : null;
    },
    searchMessages(term, limit = 20) {
      const words = String(term).split(/\s+/).filter(Boolean).slice(0, 5);
      if (!words.length) return [];
      const where = words.map(() => `m.text LIKE ? ESCAPE '\\'`).join(' AND ');
      return db.prepare(`
        SELECT m.chat_id, c.name, c.phone, m.from_me, m.ts, m.text FROM messages m
        JOIN chats c ON c.id = m.chat_id WHERE ${where}
        ORDER BY m.ts DESC LIMIT ?`).all(...words.map(like), Math.min(Math.max(limit, 1), 100));
    },
    /** Mensagens ainda não "aprendidas" (rowid > cursor), em ordem. */
    unlearned(cursor, limit, includeGroups) {
      return db.prepare(`
        SELECT m.rowid_ AS rid, m.chat_id, m.from_me, m.ts, m.kind, m.text, c.is_group
        FROM messages m JOIN chats c ON c.id = m.chat_id
        WHERE m.rowid_ > ? AND (? = 1 OR c.is_group = 0) AND m.text <> ''
        ORDER BY m.rowid_ ASC LIMIT ?`).all(cursor, includeGroups ? 1 : 0, limit);
    },
    countUnlearned(cursor, includeGroups) {
      return db.prepare(`
        SELECT COUNT(*) AS n FROM messages m JOIN chats c ON c.id = m.chat_id
        WHERE m.rowid_ > ? AND (? = 1 OR c.is_group = 0) AND m.text <> ''`).get(cursor, includeGroups ? 1 : 0).n;
    },
    maxRowid() {
      return db.prepare(`SELECT COALESCE(MAX(rowid_), 0) AS n FROM messages`).get().n;
    },

    stats() {
      const g = (sql) => db.prepare(sql).get();
      return {
        mensagens: g(`SELECT COUNT(*) AS n FROM messages`).n,
        conversas: g(`SELECT COUNT(*) AS n FROM chats WHERE is_group = 0`).n,
        grupos: g(`SELECT COUNT(*) AS n FROM chats WHERE is_group = 1`).n,
        ultimaMensagem: g(`SELECT MAX(ts) AS t FROM messages`).t || null,
        aprendidoAte: Number(api.getKv('learn_cursor') || 0),
        ultimoAprendizado: Number(api.getKv('learn_at') || 0) || null,
        pendentesAprovacao: g(`SELECT COUNT(*) AS n FROM outbox WHERE status = 'pending'`).n,
      };
    },

    // conhecimento aprendido (manual vivo) + ensinamentos manuais
    latestKnowledge() {
      return db.prepare(`SELECT id, content, messages_upto, created_at FROM knowledge_versions ORDER BY id DESC LIMIT 1`).get() || null;
    },
    saveKnowledge(content, upto) {
      db.prepare(`INSERT INTO knowledge_versions (content, messages_upto, created_at) VALUES (?, ?, ?)`).run(content, upto, now());
      db.prepare(`DELETE FROM knowledge_versions WHERE id NOT IN (SELECT id FROM knowledge_versions ORDER BY id DESC LIMIT 20)`).run();
    },
    saveNote(title, content) {
      db.prepare(`INSERT INTO notes (title, content, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(title) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`)
        .run(String(title).slice(0, 120), String(content).slice(0, 4000), now());
    },
    listNotes() {
      return db.prepare(`SELECT id, title, content, updated_at FROM notes ORDER BY updated_at DESC`).all();
    },
    deleteNote(id) {
      return db.prepare(`DELETE FROM notes WHERE id = ?`).run(id).changes > 0;
    },

    // aprovação de envios (a Kiza só propõe; a dona aprova)
    addOutbox(chatId, text, reason) {
      const r = db.prepare(`INSERT INTO outbox (chat_id, text, reason, created_at) VALUES (?, ?, ?, ?)`)
        .run(chatId, String(text).slice(0, 4000), reason ? String(reason).slice(0, 500) : null, now());
      return Number(r.lastInsertRowid);
    },
    listOutbox(status = 'pending') {
      return db.prepare(`
        SELECT o.id, o.chat_id, o.text, o.reason, o.status, o.error, o.created_at, o.decided_at, o.decided_by, o.kind, c.name, c.phone
        FROM outbox o LEFT JOIN chats c ON c.id = o.chat_id
        WHERE (? = 'all' OR o.status = ? OR (? = 'historico' AND o.status <> 'pending')) ORDER BY o.id DESC LIMIT 100`).all(status, status, status);
    },
    getOutbox(id) {
      return db.prepare(`SELECT * FROM outbox WHERE id = ?`).get(id);
    },
    /** Só muda se ainda estiver pendente (evita enviar duas vezes). `by` = quem decidiu (pessoa logada). */
    decideOutbox(id, status, error = null, by = null) {
      return db.prepare(`UPDATE outbox SET status = ?, error = ?, decided_at = ?, decided_by = COALESCE(?, decided_by) WHERE id = ? AND status = 'pending'`)
        .run(status, error, now(), by, id).changes > 0;
    },
    /** Fecha um envio que estava "sending". */
    finishOutbox(id, status, error = null, sentMsgId = null) {
      return db.prepare(`UPDATE outbox SET status = ?, error = ?, decided_at = ?, sent_msg_id = COALESCE(?, sent_msg_id) WHERE id = ? AND status = 'sending'`)
        .run(status, error, now(), sentMsgId, id).changes > 0;
    },
    setOutboxText(id, text) {
      db.prepare(`UPDATE outbox SET text = ? WHERE id = ? AND status = 'pending'`).run(String(text).slice(0, 4000), id);
    },

    // histórico da conversa com a Kiza
    // `canal` separa a conversa da equipe no site ('site') da conversa pessoal da dona no WhatsApp ('whatsapp'): uma não aparece na outra.
    addChatLog(role, content, canal = 'site') {
      db.prepare(`INSERT INTO chat_log (role, content, created_at, canal) VALUES (?, ?, ?, ?)`).run(role, content, now(), canal === 'whatsapp' ? 'whatsapp' : 'site');
    },
    recentChatLog(limit = 20, canal = 'site') {
      return db.prepare(`SELECT role, content, created_at FROM chat_log WHERE canal = ? ORDER BY id DESC LIMIT ?`).all(canal === 'whatsapp' ? 'whatsapp' : 'site', limit).reverse();
    },
    clearChatLog(canal = 'site') {
      db.prepare(`DELETE FROM chat_log WHERE canal = ?`).run(canal === 'whatsapp' ? 'whatsapp' : 'site');
    },

    // ---------- pessoas (login individual) e trilha de auditoria ----------
    getUserHash(name) {
      return db.prepare('SELECT hash FROM users WHERE name = ?').get(name)?.hash ?? null;
    },
    setUserHash(name, hash) {
      db.prepare('INSERT INTO users (name, hash, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET hash = excluded.hash, updated_at = excluded.updated_at').run(name, hash, now());
    },
    audit(usuario, acao, detalhe = null) {
      db.prepare('INSERT INTO audit_log (ts, usuario, acao, detalhe) VALUES (?, ?, ?, ?)').run(now(), usuario || null, String(acao).slice(0, 60), detalhe ? String(detalhe).slice(0, 300) : null);
    },
    recentAudit(limit = 50) {
      return db.prepare('SELECT ts, usuario, acao, detalhe FROM audit_log ORDER BY id DESC LIMIT ?').all(Math.min(Math.max(limit, 1), 200));
    },

    // ---------- caixa de entrada da equipe ----------
    /** filtro: todos | nao_lidos | recentes | marcados. Cada item traz a última mensagem e o nº de não lidas. */
    /** Caixa de entrada. Os filtros valem ANTES do limite (antes, "Não lidos" podia perder conversas antigas). `resp`: nome da pessoa ou 'ninguem'. */
    inbox({ filtro = 'todos', q = '', limit = 80, offset = 0, resp = '' } = {}) {
      const where = ['c.is_group = 0'];
      const args = {};
      const naoLida = '(c.unread_forced = 1 OR EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.id AND m.from_me = 0 AND m.ts > c.read_ts))';
      if (filtro === 'nao_lidos') where.push(naoLida);
      else if (filtro === 'marcados') where.push('c.starred = 1');
      else if (filtro === 'recentes') { where.push('c.last_ts >= @since'); args.since = now() - 86400; }
      if (resp === 'ninguem') where.push("(c.assigned_to IS NULL OR c.assigned_to = '')");
      else if (resp) { where.push('c.assigned_to = @resp'); args.resp = String(resp).slice(0, 40); }
      const term = String(q || '').trim();
      if (term) {
        where.push("(c.name LIKE @t ESCAPE '\\' OR c.phone LIKE @t ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages x WHERE x.chat_id = c.id AND x.text LIKE @t ESCAPE '\\'))");
        args.t = like(term);
      }
      const rows = db.prepare(`
        SELECT c.id, c.name, c.phone, c.last_ts, c.assigned_to, c.starred, c.read_ts, c.unread_forced, (c.image IS NOT NULL AND c.image <> '') AS has_photo,
          (SELECT text FROM messages m WHERE m.chat_id = c.id ORDER BY ts DESC, rowid_ DESC LIMIT 1) AS last_text,
          (SELECT from_me FROM messages m WHERE m.chat_id = c.id ORDER BY ts DESC, rowid_ DESC LIMIT 1) AS last_from_me,
          (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id AND m.from_me = 0 AND m.ts > c.read_ts) AS unread
        FROM chats c WHERE ${where.join(' AND ')}
        ORDER BY c.last_ts DESC LIMIT @limit OFFSET @offset`).all({ ...args, limit: Math.min(Math.max(limit, 1), 500), offset: Math.max(Number(offset) || 0, 0) });
      return rows.map((r) => ({ ...r, unread: r.unread || (r.unread_forced ? 1 : 0), starred: Boolean(r.starred) }));
    },
    inboxCounts() {
      return {
        nao_lidos: db.prepare(`SELECT COUNT(*) AS n FROM chats c WHERE c.is_group = 0 AND (c.unread_forced = 1 OR EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.id AND m.from_me = 0 AND m.ts > c.read_ts))`).get().n,
      };
    },
    markRead(id) {
      db.prepare('UPDATE chats SET read_ts = MAX(read_ts, last_ts), unread_forced = 0 WHERE id = ?').run(id);
    },
    markUnread(id) {
      db.prepare('UPDATE chats SET unread_forced = 1 WHERE id = ?').run(id);
    },
    /** Foto de perfil: guardamos só o endereço (o servidor busca a imagem quando a tela pede). */
    setChatImage(id, url) {
      db.prepare('UPDATE chats SET image = ?, image_at = ? WHERE id = ?').run(url ? String(url).slice(0, 1000) : null, now(), id);
    },
    getChatImage(id) {
      return db.prepare('SELECT image, image_at FROM chats WHERE id = ?').get(id) || null;
    },
    setAssigned(id, nome) {
      db.prepare('UPDATE chats SET assigned_to = ? WHERE id = ?').run(nome ? String(nome).slice(0, 40) : null, id);
    },
    setStarred(id, on) {
      db.prepare('UPDATE chats SET starred = ? WHERE id = ?').run(on ? 1 : 0, id);
    },
    getChatAi(chatId) {
      const r = db.prepare('SELECT upto, data, created_at FROM chat_ai WHERE chat_id = ?').get(chatId);
      if (!r) return null;
      try { return { upto: r.upto, created_at: r.created_at, data: JSON.parse(r.data) }; } catch { return null; }
    },
    saveChatAi(chatId, upto, data) {
      db.prepare(`INSERT INTO chat_ai (chat_id, upto, data, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET upto = excluded.upto, data = excluded.data, created_at = excluded.created_at`)
        .run(chatId, String(upto), JSON.stringify(data), now());
    },

    // ---------- Kiza-Learn: a Kiza pergunta, a equipe confirma ou corrige ----------
    /** Mensagens de clientes que a equipe já respondeu (resposta real conhecida) e que ainda não viraram pergunta. */
    learnCandidates(limit = 20) {
      return db.prepare(`
        SELECT m.chat_id, m.id AS msg_id, m.ts, c.name, c.phone FROM messages m JOIN chats c ON c.id = m.chat_id
        WHERE c.is_group = 0 AND m.from_me = 0 AND m.kind = 'text' AND length(m.text) >= 8
          AND EXISTS (SELECT 1 FROM messages r WHERE r.chat_id = m.chat_id AND r.from_me = 1 AND r.ts > m.ts)
          AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.chat_id = m.chat_id AND x.from_me = 0 AND x.ts > m.ts
            AND x.ts <= (SELECT MIN(r2.ts) FROM messages r2 WHERE r2.chat_id = m.chat_id AND r2.from_me = 1 AND r2.ts > m.ts))
          AND NOT EXISTS (SELECT 1 FROM learn_cards l WHERE l.chat_id = m.chat_id AND l.msg_id = m.id)
        ORDER BY RANDOM() LIMIT ?`).all(Math.min(Math.max(limit, 1), 100));
    },
    addLearnCard({ chatId, msgId, contexto, entendi, resposta, realReply }) {
      const r = db.prepare('INSERT OR IGNORE INTO learn_cards (chat_id, msg_id, contexto, entendi, resposta, real_reply, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(chatId, String(msgId), String(contexto).slice(0, 9000), entendi ? String(entendi).slice(0, 500) : null, resposta ? String(resposta).slice(0, 1500) : null, realReply ? String(realReply).slice(0, 1500) : null, now());
      return r.changes > 0 ? Number(r.lastInsertRowid) : null;
    },
    listLearnCards(status = 'pending', limit = 10) {
      return db.prepare('SELECT * FROM learn_cards WHERE status = ? ORDER BY id ASC LIMIT ?').all(status, limit);
    },
    getLearnCard(id) {
      return db.prepare('SELECT * FROM learn_cards WHERE id = ?').get(id);
    },
    decideLearnCard(id, status, { correcao = null, por = null } = {}) {
      return db.prepare("UPDATE learn_cards SET status = ?, correcao = ?, por = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
        .run(status, correcao ? String(correcao).slice(0, 1500) : null, por ? String(por).slice(0, 40) : null, now(), id).changes > 0;
    },
    learnStats() {
      const o = { pending: 0, certo: 0, corrigido: 0, pulado: 0 };
      for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM learn_cards GROUP BY status').all()) o[r.status] = r.n;
      return o;
    },
    /** Exemplos validados pela equipe (entram no prompt da Kiza). */
    learnExamples(limit = 5) {
      return db.prepare("SELECT contexto, resposta, correcao, status FROM learn_cards WHERE status IN ('certo', 'corrigido') ORDER BY decided_at DESC, id DESC LIMIT ?").all(limit);
    },

    getKv(key) {
      return db.prepare(`SELECT value FROM kv WHERE key = ?`).get(key)?.value ?? null;
    },
    setKv(key, value) {
      db.prepare(`INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, String(value));
    },
  };
  return api;
}
