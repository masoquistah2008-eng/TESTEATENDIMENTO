import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { config as defaultConfig } from './src/config.js';
import { openDb } from './src/db.js';
import { createAuth, cleanName } from './src/auth.js';
import { createWhatsapp } from './src/whatsapp/index.js';
import { createSsw } from './src/ssw.js';
import { createRastreio } from './src/rastreio.js';
import { createOwnerChannel, parseNumbers, maskNumber, DONA_KV } from './src/owner.js';
import { createMedia, MEDIA_KINDS } from './src/media.js';
import { createTranscriber } from './src/transcribe.js';
import { makeKeyResolver } from './src/llm/providers.js';
import { createTools } from './src/tools.js';
import { createDrafter } from './src/drafter.js';
import * as llm from './src/llm/index.js';
import { createBrain } from './src/llm/brain.js';
import { chat } from './src/kiza.js';
import { learnNow, startAutoLearn } from './src/learn.js';
import { analyzeChat, generateLearnCards } from './src/assist.js';
import { startBackups } from './src/backup.js';
import { createSync } from './src/sync.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Monta o app Express. Tudo que toca o mundo externo (WhatsApp, IA, SSW) entra por parâmetro, para poder testar. */
export function createApp({ config, db, wa, ssw, rastreio = { configured: false }, getChain: getChainOpt, brain = null, owner = null, drafter = null, sync = null, media = null, transcriber = null, fetchImpl = fetch, log = () => {} }) {
  const getChain = brain ? brain.getChain : getChainOpt;
  const auth = createAuth({ password: config.appPassword, secret: config.sessionSecret, hours: config.sessionHours, db });
  const tools = createTools({ db, ssw, rastreio });
  const app = express();
  app.set('trust proxy', 1); // Railway termina o HTTPS na frente
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: { directives: { 'upgrade-insecure-requests': null } } }));
  app.use(express.json({ limit: '200kb' }));

  app.get('/health', (_req, res) => res.json({ ok: true }));

  // Webhook da Uazapi: sem cookie, protegido por segredo próprio.
  app.post('/api/webhooks/uazapi', (req, res) => {
    const r = wa.handleWebhook(req);
    if (!r) return res.status(404).json({ erro: 'não disponível neste modo' });
    res.status(r.status).json(r.body);
  });

  app.post('/api/login', auth.login);
  app.post('/api/logout', auth.logout);
  app.get('/api/sessao', (req, res) => { const s = auth.session(req); res.json({ autenticado: Boolean(s), usuario: s?.usuario || null, trocarSenha: Boolean(s?.trocarSenha) }); });

  // Tudo abaixo exige login. Mutações exigem também o cabeçalho X-Requested-With (barra CSRF de outros sites).
  const api = express.Router();
  api.use(auth.middleware);
  api.use((req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.get('x-requested-with') !== 'kiza') {
      return res.status(403).json({ erro: 'Requisição recusada' });
    }
    next();
  });

  api.post('/senha', auth.setPassword);
  api.get('/auditoria', (_req, res) => res.json(db.recentAudit(50)));

  const donaComoCliente = () => db.getKv(DONA_KV) !== '0';
  // Interruptor "meu número como cliente" (teste): ligado, o número da dona entra na caixa/aprendizado e a Kiza não responde sozinha a ele.
  api.post('/whatsapp/dona', (req, res) => {
    if (!owner || !owner.numbers.length) return res.status(400).json({ erro: 'Nenhum número da dona configurado (WA_RESPONDER_SOMENTE).' });
    if (typeof req.body?.comoCliente !== 'boolean') return res.status(400).json({ erro: 'Informe comoCliente: true ou false' });
    db.setKv(DONA_KV, req.body.comoCliente ? '1' : '0');
    db.audit(req.user, 'dona_como_cliente', req.body.comoCliente ? 'ligado' : 'desligado');
    res.json({ comoCliente: donaComoCliente() });
  });

  api.get('/status', wrap(async (_req, res) => {
    const chain = getChain();
    res.json({ whatsapp: await wa.status(), ia: brain ? brain.describe() : llm.describeChain(chain), ssw: ssw.configured, rastreio: Boolean(rastreio.configured), responderSomente: owner && !donaComoCliente() ? owner.numbers.map(maskNumber) : [], donaNumeros: owner ? owner.numbers.map(maskNumber) : [], donaComoCliente: donaComoCliente(), rascunhosAuto: Boolean(drafter?.enabled), stats: db.stats(), transcricao: transcriber ? transcriber.disponiveis() : [], sync: sync ? sync.info() : null, armazenamento: config.armazenamento || null });
  }));

  api.post('/whatsapp/conectar', wrap(async (_req, res) => res.json(await wa.connect())));
  api.post('/whatsapp/desconectar', wrap(async (req, res) => {
    if (req.body?.confirmar !== true) return res.status(400).json({ erro: 'Confirmação necessária' });
    try { await wa.disconnect(); } catch (e) { return res.status(400).json({ erro: e.message }); }
    res.json({ ok: true });
  }));

  // Chamado quando alguém abre o site: confere o histórico em segundo plano (no máx. a cada poucos minutos). Não bloqueia.
  api.post('/whatsapp/sincronizar', (_req, res) => res.json({ iniciada: sync ? sync.maybe() : false }));
  api.post('/whatsapp/importar', wrap(async (req, res) => {
    if (typeof wa.importHistory !== 'function') return res.status(400).json({ erro: 'Só existe no modo Uazapi (no modo QR o WhatsApp já envia o histórico sozinho).' });
    try { res.json(await wa.importHistory({ conversas: Number(req.body?.conversas) || 40, porConversa: Number(req.body?.porConversa) || 60 })); }
    catch (e) { res.status(502).json({ erro: e.message }); }
  }));

  // Cérebro (IA): escolher provedor/modelo gratuito, procurar modelo e testar
  const needBrain = (_req, res, next) => (brain ? next() : res.status(404).json({ erro: 'Indisponível' }));
  api.get('/cerebro', needBrain, (_req, res) => {
    res.json({ ia: brain.describe(), provedores: brain.providers(), escolha: brain.override() });
  });
  api.get('/cerebro/modelos', needBrain, wrap(async (req, res) => {
    try { res.json(await brain.models(String(req.query.provedor || ''))); } catch (e) { res.status(400).json({ erro: e.message }); }
  }));
  api.post('/cerebro/escolher', needBrain, (req, res) => {
    try { brain.choose(req.body?.provedor, req.body?.modelo); res.json({ ia: brain.describe() }); } catch (e) { res.status(400).json({ erro: e.message }); }
  });
  api.post('/cerebro/automatico', needBrain, (_req, res) => { brain.clearChoice(); res.json({ ia: brain.describe() }); });
  api.post('/cerebro/procurar', needBrain, wrap(async (_req, res) => { await brain.refresh(); res.json({ ia: brain.describe() }); }));
  api.post('/cerebro/testar', needBrain, wrap(async (_req, res) => res.json(await brain.test())));

  api.get('/conversas', (req, res) => {
    res.json(db.listChats({ limit: 100, includeGroups: req.query.grupos === '1' }));
  });
  api.get('/conversas/:id/mensagens', (req, res) => {
    const chat = db.getChat(req.params.id);
    if (!chat) return res.status(404).json({ erro: 'Conversa não encontrada' });
    res.json({ conversa: chat, mensagens: db.getMessages(chat.id, 100) });
  });

  // ---------- Caixa de entrada da equipe (3 pessoas) ----------
  const equipe = () => { try { const v = JSON.parse(db.getKv('equipe') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
  api.get('/equipe', (_req, res) => res.json({ nomes: equipe() }));
  api.put('/equipe', (req, res) => {
    const nomes = [...new Set((Array.isArray(req.body?.nomes) ? req.body.nomes : []).map(cleanName).filter(Boolean))].slice(0, 10);
    if (!nomes.some((n) => n.toLowerCase() === req.user.toLowerCase())) return res.status(400).json({ erro: 'Você não pode se remover da equipe' });
    // manter a grafia exata de quem está logado (a sessão guarda o nome como está cadastrado)
    const certos = nomes.map((n) => (n.toLowerCase() === req.user.toLowerCase() ? req.user : n));
    db.setKv('equipe', JSON.stringify(certos));
    db.audit(req.user, 'equipe_alterada', certos.join(', '));
    return res.json({ nomes: certos });
  });
  const needChat = (req, res, next) => {
    const chat = db.getChat(req.params.id);
    if (!chat || chat.is_group) return res.status(404).json({ erro: 'Conversa não encontrada' });
    req.chat = chat;
    next();
  };
  api.get('/inbox', (req, res) => {
    const filtro = ['todos', 'nao_lidos', 'recentes', 'marcados'].includes(req.query.filtro) ? req.query.filtro : 'todos';
    const limit = Math.min(Math.max(Number(req.query.limit) || 80, 1), 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    res.json({ itens: db.inbox({ filtro, q: String(req.query.q || ''), limit, offset, resp: String(req.query.resp || '').slice(0, 40) }), contagem: db.inboxCounts() });
  });
  api.get('/inbox/:id', needChat, (req, res) => {
    res.json({ conversa: req.chat, mensagens: db.getMessages(req.chat.id, 150) });
  });
  // Arquivo de uma mensagem (imagem, áudio, vídeo, figurinha, documento): baixado na 1ª abertura e guardado no disco. Só para quem está logado.
  api.get('/inbox/:id/midia/:mid', needChat, wrap(async (req, res) => {
    const m = db.getMessage(req.chat.id, req.params.mid);
    if (!m || !MEDIA_KINDS.has(m.kind)) return res.status(404).json({ erro: 'Arquivo não encontrado' });
    if (!media) return res.status(501).json({ erro: 'Arquivos indisponíveis' });
    let r;
    try { r = await media.get(m.id); } catch (e) { return res.status(e.status || 502).json({ erro: e.message }); }
    const nome = String(m.meta?.fileName || '').replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 100);
    res.setHeader('Content-Type', r.tipo.header);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Disposition', `${r.tipo.inline && req.query.baixar !== '1' ? 'inline' : 'attachment'}${nome ? `; filename*=UTF-8''${encodeURIComponent(nome)}` : ''}`);
    res.sendFile(r.file, { root: r.root, dotfiles: 'allow' });
  }));
  // Transcrição de UM áudio, só quando alguém clica (o áudio daquela mensagem vai ao provedor gratuito; nada mais). Fica guardada.
  const transcrevendo = new Map();
  const transcricoesHora = [];
  api.post('/inbox/:id/transcrever/:mid', needChat, wrap(async (req, res) => {
    const m = db.getMessage(req.chat.id, req.params.mid);
    if (!m || m.kind !== 'audio') return res.status(404).json({ erro: 'Áudio não encontrado' });
    if (!media || !transcriber) return res.status(501).json({ erro: 'Transcrição indisponível' });
    const refazer = req.body?.refazer === true;
    const motor = ['google', 'groq'].includes(req.body?.motor) ? req.body.motor : null;
    const antiga = db.getTranscricao(req.chat.id, m.id);
    if (antiga && !refazer) return res.json({ ...antiga, cache: true });
    if (transcrevendo.has(m.id)) return res.status(409).json({ erro: 'Já estou transcrevendo este áudio' });
    const agora = Date.now();
    while (transcricoesHora.length && agora - transcricoesHora[0] > 3_600_000) transcricoesHora.shift();
    if (transcricoesHora.length >= 40) return res.status(429).json({ erro: 'Muitas transcrições nesta hora (limite para proteger a cota gratuita). Tente mais tarde.' });
    transcrevendo.set(m.id, true);
    try {
      let arq;
      try { arq = await media.get(m.id); } catch (e) { return res.status(e.status || 502).json({ erro: e.message }); }
      const data = fs.readFileSync(path.join(arq.root, arq.file));
      transcricoesHora.push(agora);
      let r;
      try { r = await transcriber.transcribe({ data, mimetype: m.meta?.mimetype, segundos: m.meta?.seconds || null, motor }); } catch (e) { return res.status(502).json({ erro: e.message }); }
      const texto = r.semFala ? '[sem fala]' : r.texto;
      db.saveTranscricao(req.chat.id, m.id, { texto, provedor: r.provedor, modelo: r.modelo, suspeito: r.suspeito, aviso: r.aviso, por: req.user });
      db.audit(req.user, 'transcreveu_audio', `${r.provedor} · ${req.chat.id.split('@')[0].slice(-4)} · #${m.id.slice(-6)}`);
      res.json({ texto, provedor: r.provedor, modelo: r.modelo, suspeito: r.suspeito, aviso: r.aviso || null });
    } finally { transcrevendo.delete(m.id); }
  }));
  // Foto de perfil: o servidor busca a imagem (só de hosts do WhatsApp/Uazapi, sem seguir redirecionamentos) e entrega à tela logada.
  const hostUazapi = (() => { try { return new URL(config.uazapi?.url || '').hostname; } catch { return ''; } })();
  const fotoPermitida = (u) => {
    try {
      const x = new URL(u);
      return x.protocol === 'https:' && (x.hostname === 'whatsapp.net' || x.hostname.endsWith('.whatsapp.net') || (hostUazapi && x.hostname === hostUazapi));
    } catch { return false; }
  };
  async function baixarFoto(url) {
    if (!fotoPermitida(url)) return null;
    const r = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    if (!r.ok || !/^image\//i.test(r.headers.get('content-type') || '')) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length && buf.length <= 1_000_000 ? { buf, tipo: r.headers.get('content-type').split(';')[0] } : null;
  }
  api.get('/foto/:id', needChat, wrap(async (req, res) => {
    let foto = null;
    try {
      const url = db.getChatImage(req.chat.id)?.image;
      if (!url) return res.status(404).end();
      foto = await baixarFoto(url).catch(() => null);
      if (!foto && typeof wa.refreshPhoto === 'function') { // endereço vencido: pede um novo e tenta de novo
        await wa.refreshPhoto(req.chat.id, { force: true }).catch(() => {});
        const novo = db.getChatImage(req.chat.id)?.image;
        if (novo && novo !== url) foto = await baixarFoto(novo).catch(() => null);
      }
    } catch { foto = null; }
    if (!foto) return res.status(404).end();
    res.set({ 'content-type': foto.tipo, 'cache-control': 'private, max-age=21600', 'x-content-type-options': 'nosniff' });
    res.send(foto.buf);
  }));
  api.post('/inbox/:id/marcar', needChat, (req, res) => {
    const b = req.body || {};
    if (b.lida === true) db.markRead(req.chat.id);
    if (b.lida === false) db.markUnread(req.chat.id);
    if (typeof b.favorita === 'boolean') db.setStarred(req.chat.id, b.favorita);
    if ('responsavel' in b) {
      const nome = b.responsavel ? String(b.responsavel).trim() : '';
      if (nome && equipe().length && !equipe().includes(nome)) return res.status(400).json({ erro: 'Responsável fora da equipe' });
      db.setAssigned(req.chat.id, nome || null);
    }
    res.json({ conversa: db.getChat(req.chat.id) });
  });
  api.post('/inbox/:id/enviar', needChat, wrap(async (req, res) => {
    const texto = String(req.body?.texto || '').trim();
    if (!texto) return res.status(400).json({ erro: 'Escreva a mensagem' });
    if (texto.length > 4000) return res.status(400).json({ erro: 'Mensagem muito longa (máx. 4000 caracteres)' });
    const autor = req.user; // quem está logado (não vem mais da tela)
    const final = req.body?.assinar && autor ? `*${autor}:*\n\n${texto}` : texto;
    let id;
    try { id = await wa.send(req.chat.id, final); }
    catch (e) { return res.status(502).json({ erro: `Não foi possível enviar: ${e.message}` }); }
    db.saveMessage({ id: id || `web-${crypto.randomUUID()}`, chatId: req.chat.id, fromMe: true, senderName: autor || 'Atendimento', ts: db.now(), kind: 'text', text: final });
    db.markRead(req.chat.id);
    res.json({ ok: true });
  }));
  const analisando = new Map();
  api.post('/inbox/:id/kiza', needChat, wrap(async (req, res) => {
    const id = req.chat.id;
    try {
      if (!analisando.has(id)) analisando.set(id, analyzeChat({ db, chatId: id, chain: getChain(), tools, log, force: req.body?.forcar === true }).finally(() => analisando.delete(id)));
      res.json(await analisando.get(id));
    } catch (e) {
      res.status(502).json({ erro: e.message });
    }
  }));

  // ---------- Kiza-Learn ----------
  const cartaView = (c) => ({ ...c, conversa: (() => { const ch = db.getChat(c.chat_id); return ch ? (ch.name || (ch.phone ? `+${ch.phone}` : ch.id)) : ''; })() });
  let gerando = false;
  api.get('/kizalearn', (_req, res) => res.json({ cartas: db.listLearnCards('pending', 5).map(cartaView), stats: db.learnStats() }));
  api.post('/kizalearn/gerar', wrap(async (_req, res) => {
    if (gerando) return res.status(409).json({ erro: 'Já estou preparando perguntas' });
    gerando = true;
    try {
      const criados = await generateLearnCards({ db, chain: getChain(), tools, n: 3, ignorar: config.rascunhos?.ignorar || [], log });
      res.json({ criados });
    } catch (e) {
      res.status(502).json({ erro: e.message });
    } finally { gerando = false; }
  }));
  api.post('/kizalearn/:id/responder', (req, res) => {
    const id = Number(req.params.id);
    const card = db.getLearnCard(id);
    if (!card) return res.status(404).json({ erro: 'Pergunta não encontrada' });
    const r = req.body?.resultado;
    const por = req.user;
    let ok;
    if (r === 'certo') ok = db.decideLearnCard(id, 'certo', { por });
    else if (r === 'pular') ok = db.decideLearnCard(id, 'pulado', { por });
    else if (r === 'corrigir') {
      const correcao = String(req.body?.correcao || '').trim();
      if (!correcao) return res.status(400).json({ erro: 'Escreva como seria a resposta certa' });
      ok = db.decideLearnCard(id, 'corrigido', { correcao, por });
    } else return res.status(400).json({ erro: 'Resultado inválido' });
    res.json({ ok, stats: db.learnStats() });
  });

  api.get('/conhecimento', (_req, res) => {
    res.json({ manual: db.latestKnowledge(), notas: db.listNotes(), stats: db.stats() });
  });
  api.post('/conhecimento/aprender', wrap(async (_req, res) => {
    const chain = getChain();
    if (!chain.length) return res.status(400).json({ erro: 'IA não configurada' });
    try {
      res.json(await learnNow({ db, chain, includeGroups: config.learn.includeGroups, log }));
    } catch (e) {
      res.status(502).json({ erro: e.message });
    }
  }));
  api.post('/notas', (req, res) => {
    const titulo = String(req.body?.titulo || '').trim();
    const conteudo = String(req.body?.conteudo || '').trim();
    if (!titulo || !conteudo) return res.status(400).json({ erro: 'Título e conteúdo são obrigatórios' });
    db.saveNote(titulo, conteudo);
    res.json({ ok: true });
  });
  api.delete('/notas/:id', (req, res) => {
    res.json({ ok: db.deleteNote(Number(req.params.id)) });
  });

  api.post('/chat', wrap(async (req, res) => {
    const chain = getChain();
    if (!chain.length) return res.status(400).json({ erro: 'IA não configurada (veja CEREBRO_* no README)' });
    try {
      res.json({ resposta: await chat({ db, chain, tools, userText: req.body?.mensagem, log }) });
    } catch (e) {
      res.status(502).json({ erro: e.message });
    }
  }));
  api.get('/chat/historico', (_req, res) => res.json(db.recentChatLog(50)));
  api.delete('/chat/historico', (_req, res) => { db.clearChatLog(); res.json({ ok: true }); });

  api.get('/aprovacoes', (req, res) => {
    const status = ['pending', 'sent', 'rejected', 'error', 'obsolete', 'historico', 'all'].includes(req.query.status) ? req.query.status : 'pending';
    res.json(db.listOutbox(status));
  });
  api.post('/aprovacoes/:id/aprovar', wrap(async (req, res) => {
    const id = Number(req.params.id);
    const item = db.getOutbox(id);
    if (!item) return res.status(404).json({ erro: 'Rascunho não encontrado' });
    const edited = typeof req.body?.texto === 'string' ? req.body.texto.trim() : '';
    if (edited) db.setOutboxText(id, edited);
    if (!db.decideOutbox(id, 'sending', null, req.user)) return res.status(409).json({ erro: 'Este rascunho já foi tratado' });
    const texto = edited || item.text;
    let msgId;
    try {
      msgId = await wa.send(item.chat_id, texto);
    } catch (e) {
      db.finishOutbox(id, 'error', String(e.message).slice(0, 300));
      return res.status(502).json({ erro: `Não foi possível enviar: ${e.message}` });
    }
    // Já saiu. Daqui em diante um problema de registro NÃO pode virar "erro de envio" (a mensagem foi entregue ao WhatsApp).
    const sentId = msgId || `web-${crypto.randomUUID()}`;
    try {
      // a mensagem aprovada passa a constar na conversa, com o nome de quem aprovou
      db.saveMessage({ id: sentId, chatId: item.chat_id, fromMe: true, senderName: req.user, ts: db.now(), kind: 'text', text: texto, status: 'sent' });
      db.audit(req.user, 'aprovou_envio', `#${id}`);
    } catch (e) { log(`aprovação #${id}: enviada, mas o registro local falhou (${String(e.message).slice(0, 120)})`); }
    db.finishOutbox(id, 'sent', null, sentId);
    res.json({ ok: true });
  }));
  api.post('/aprovacoes/:id/recusar', (req, res) => {
    const ok = db.decideOutbox(Number(req.params.id), 'rejected', null, req.user);
    if (ok) db.audit(req.user, 'recusou_envio', `#${req.params.id}`);
    res.json({ ok });
  });

  app.use('/api', api);
  app.use('/api', (_req, res) => res.status(404).json({ erro: 'Não encontrado' }));
  app.use(express.static(path.join(here, 'public'), { index: 'index.html', maxAge: 0 }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    log(`erro: ${err.message}`);
    res.status(500).json({ erro: 'Erro interno' });
  });
  return app;
}

async function main() {
  const config = defaultConfig;
  const log = (m) => console.log(`[kiza] ${m}`);
  if (!config.appPassword) log('AVISO: APP_PASSWORD não definida. Ninguém conseguirá entrar até você configurá-la.');
  if (!config.sessionSecretFromEnv) log('AVISO: SESSION_SECRET não definida; os logins caem a cada reinício.');

  const db = openDb(path.join(config.dataDir, 'kiza-atendimento.db'));
  const hooks = {};
  const wa = createWhatsapp({ db, config, log, hooks });
  const ssw = createSsw(config.ssw);
  const rastreio = createRastreio(config.rastreio);
  const brain = createBrain({ db, log });
  const numbers = parseNumbers(config.responderSomente);
  const tools = createTools({ db, ssw, rastreio });
  const owner = createOwnerChannel({ db, numbers, getChain: brain.getChain, tools, getWa: () => wa, log });
  hooks.owner = owner;
  const drafter = createDrafter({ db, getChain: brain.getChain, tools, enabled: config.rascunhos.auto, ignorar: config.rascunhos.ignorar, debounceMs: config.rascunhos.esperaSeg * 1000, maxPerHour: config.rascunhos.maxPorHora, log });
  hooks.drafter = drafter;
  log(drafter.enabled ? 'Rascunhos automáticos ligados (a Kiza só prepara; você aprova na aba Aprovações)' : 'Rascunhos automáticos desligados (RASCUNHOS_AUTO=1 liga)');
  log(numbers.length ? (owner.comoCliente() ? `Número da dona (${numbers.map(maskNumber).join(', ')}) tratado como CLIENTE: entra na caixa e a Kiza não responde sozinha` : `Kiza responde sozinha no WhatsApp só para ${numbers.map(maskNumber).join(', ')}`) :'Kiza não responde sozinha a ninguém no WhatsApp (defina WA_RESPONDER_SOMENTE)');
  const sync = createSync({ wa, db, log, dias: config.sync.dias, cadaMin: config.sync.cadaMin });
  const media = createMedia({ dir: path.join(config.dataDir, 'media'), wa, log });
  const keyFor = makeKeyResolver(process.env);
  const transcriber = createTranscriber({ keyFor, modeloFixo: process.env.TRANSCRICAO_MODELO || '', modelosGoogle: () => brain.getChain().filter((c) => c.provider === 'google').map((c) => c.model), motores: (process.env.TRANSCRICAO_MOTORES || 'google,groq').split(',').map((x) => x.trim()).filter((x) => ['google', 'groq'].includes(x)), log });
  media.start();
  const app = createApp({ config, db, wa, ssw, rastreio, brain, owner, drafter, sync, media, transcriber, log });

  const server = app.listen(config.port, '0.0.0.0', () => log(`no ar na porta ${config.port} (WhatsApp: ${wa.name})`));
  await wa.init().catch((e) => log(`WhatsApp não iniciou: ${e.message}`));
  brain.refresh().catch((e) => log(`cérebro: ${e.message}`));
  const brainTimer = setInterval(() => brain.refresh().catch(() => {}), 6 * 3600_000);
  brainTimer.unref();
  const stopLearn = startAutoLearn({ db, getChain: brain.getChain, config, log });
  const stopBackup = startBackups({ db, dataDir: config.dataDir, keep: config.backupRetencao, log });
  const stopSync = sync.start();
  if (!config.armazenamento.persistente) log('ATENÇÃO: sem Volume na Railway (DATA_DIR fora do volume): o banco é apagado a cada deploy. A sincronização refaz os últimos dias, mas o resto se perde.');

  const shutdown = () => {
    stopLearn(); stopBackup(); stopSync(); clearInterval(brainTimer);
    server.close(() => { try { db.raw.close(); } catch { /* já fechado */ } process.exit(0); });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
