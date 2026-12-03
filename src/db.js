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
  `);

  const now = () => Math.floor(Date.now() / 1000);
  const like = (s) => `%${String(s).replace(/[\\%_]/g, (c) => '\\' + c)}%`;

  const q = {
    upsertChat: db.prepare(`
      INSERT INTO chats (id, name, phone, is_group, last_ts) VALUES (@id, @name, @phone, @is_group, @ts)
      ON CONFLICT(id) DO UPDATE SET
        name = COALESCE(@name, chats.name),
        phone = COALESCE(@phone, chats.phone),
        last_ts = MAX(chats.last_ts, @ts)`),
    insertMessage: db.prepare(`
      INSERT OR IGNORE INTO messages (id, chat_id, from_me, sender_name, ts, kind, text)
      VALUES (@id, @chat_id, @from_me, @sender_name, @ts, @kind, @text)`),
    setChatName: db.prepare(`UPDATE chats SET name = @name WHERE id = @id`),
  };

  const api = {
    raw: db,
    now,

    /** Guarda uma mensagem. Retorna true se era nova. */
    saveMessage({ id, chatId, fromMe, senderName, ts, kind, text, chatName, phone, isGroup }) {
      if (!id || !chatId) return false;
      const t = ts || now();
      q.upsertChat.run({ id: chatId, name: chatName || null, phone: phone || null, is_group: isGroup ? 1 : 0, ts: t });
      const r = q.insertMessage.run({
        id: String(id), chat_id: chatId, from_me: fromMe ? 1 : 0,
        sender_name: senderName || null, ts: t, kind: kind || 'text', text: String(text || '').slice(0, 8000),
      });
      return r.changes > 0;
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
      return db.prepare(`SELECT id, name, phone, is_group, last_ts FROM chats WHERE id = ?`).get(id);
    },
    getMessages(chatId, limit = 30) {
      const rows = db.prepare(`
        SELECT id, from_me, sender_name, ts, kind, text FROM messages
        WHERE chat_id = ? ORDER BY ts DESC, rowid_ DESC LIMIT ?`).all(chatId, Math.min(Math.max(limit, 1), 300));
      return rows.reverse();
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
        SELECT o.id, o.chat_id, o.text, o.reason, o.status, o.error, o.created_at, o.decided_at, c.name, c.phone
        FROM outbox o LEFT JOIN chats c ON c.id = o.chat_id
        WHERE (? = 'all' OR o.status = ?) ORDER BY o.id DESC LIMIT 100`).all(status, status);
    },
    getOutbox(id) {
      return db.prepare(`SELECT * FROM outbox WHERE id = ?`).get(id);
    },
    /** Só muda se ainda estiver pendente (evita enviar duas vezes). */
    decideOutbox(id, status, error = null) {
      return db.prepare(`UPDATE outbox SET status = ?, error = ?, decided_at = ? WHERE id = ? AND status = 'pending'`)
        .run(status, error, now(), id).changes > 0;
    },
    /** Fecha um envio que estava "sending". */
    finishOutbox(id, status, error = null) {
      return db.prepare(`UPDATE outbox SET status = ?, error = ?, decided_at = ? WHERE id = ? AND status = 'sending'`)
        .run(status, error, now(), id).changes > 0;
    },
    setOutboxText(id, text) {
      db.prepare(`UPDATE outbox SET text = ? WHERE id = ? AND status = 'pending'`).run(String(text).slice(0, 4000), id);
    },

    // histórico da conversa com a Kiza
    addChatLog(role, content) {
      db.prepare(`INSERT INTO chat_log (role, content, created_at) VALUES (?, ?, ?)`).run(role, content, now());
    },
    recentChatLog(limit = 20) {
      return db.prepare(`SELECT role, content, created_at FROM chat_log ORDER BY id DESC LIMIT ?`).all(limit).reverse();
    },
    clearChatLog() {
      db.prepare(`DELETE FROM chat_log`).run();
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
