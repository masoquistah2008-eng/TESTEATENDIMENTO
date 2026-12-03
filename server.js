import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { config as defaultConfig } from './src/config.js';
import { openDb } from './src/db.js';
import { createAuth } from './src/auth.js';
import { createWhatsapp } from './src/whatsapp/index.js';
import { createSsw } from './src/ssw.js';
import { createRastreio } from './src/rastreio.js';
import { createOwnerChannel, parseNumbers, maskNumber } from './src/owner.js';
import { createTools } from './src/tools.js';
import { createDrafter } from './src/drafter.js';
import * as llm from './src/llm/index.js';
import { createBrain } from './src/llm/brain.js';
import { chat } from './src/kiza.js';
import { learnNow, startAutoLearn } from './src/learn.js';
import { startBackups } from './src/backup.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Monta o app Express. Tudo que toca o mundo externo (WhatsApp, IA, SSW) entra por parâmetro, para poder testar. */
export function createApp({ config, db, wa, ssw, rastreio = { configured: false }, getChain: getChainOpt, brain = null, owner = null, drafter = null, log = () => {} }) {
  const getChain = brain ? brain.getChain : getChainOpt;
  const auth = createAuth({ password: config.appPassword, secret: config.sessionSecret, hours: config.sessionHours });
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
  app.get('/api/sessao', (req, res) => res.json({ autenticado: auth.isAuthenticated(req) }));

  // Tudo abaixo exige login. Mutações exigem também o cabeçalho X-Requested-With (barra CSRF de outros sites).
  const api = express.Router();
  api.use(auth.middleware);
  api.use((req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.get('x-requested-with') !== 'kiza') {
      return res.status(403).json({ erro: 'Requisição recusada' });
    }
    next();
  });

  api.get('/status', wrap(async (_req, res) => {
    const chain = getChain();
    res.json({ whatsapp: await wa.status(), ia: brain ? brain.describe() : llm.describeChain(chain), ssw: ssw.configured, rastreio: Boolean(rastreio.configured), responderSomente: owner ? owner.numbers.map(maskNumber) : [], rascunhosAuto: Boolean(drafter?.enabled), stats: db.stats() });
  }));

  api.post('/whatsapp/conectar', wrap(async (_req, res) => res.json(await wa.connect())));
  api.post('/whatsapp/desconectar', wrap(async (req, res) => {
    if (req.body?.confirmar !== true) return res.status(400).json({ erro: 'Confirmação necessária' });
    try { await wa.disconnect(); } catch (e) { return res.status(400).json({ erro: e.message }); }
    res.json({ ok: true });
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
    const status = ['pending', 'sent', 'rejected', 'error', 'all'].includes(req.query.status) ? req.query.status : 'pending';
    res.json(db.listOutbox(status));
  });
  api.post('/aprovacoes/:id/aprovar', wrap(async (req, res) => {
    const id = Number(req.params.id);
    const item = db.getOutbox(id);
    if (!item) return res.status(404).json({ erro: 'Rascunho não encontrado' });
    const edited = typeof req.body?.texto === 'string' ? req.body.texto.trim() : '';
    if (edited) db.setOutboxText(id, edited);
    if (!db.decideOutbox(id, 'sending')) return res.status(409).json({ erro: 'Este rascunho já foi tratado' });
    try {
      await wa.send(item.chat_id, edited || item.text);
      db.finishOutbox(id, 'sent');
      res.json({ ok: true });
    } catch (e) {
      db.finishOutbox(id, 'error', String(e.message).slice(0, 300));
      res.status(502).json({ erro: `Não foi possível enviar: ${e.message}` });
    }
  }));
  api.post('/aprovacoes/:id/recusar', (req, res) => {
    res.json({ ok: db.decideOutbox(Number(req.params.id), 'rejected') });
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
  log(numbers.length ? `Kiza responde sozinha no WhatsApp só para ${numbers.map(maskNumber).join(', ')}` : 'Kiza não responde sozinha a ninguém no WhatsApp (defina WA_RESPONDER_SOMENTE)');
  const app = createApp({ config, db, wa, ssw, rastreio, brain, owner, drafter, log });

  const server = app.listen(config.port, '0.0.0.0', () => log(`no ar na porta ${config.port} (WhatsApp: ${wa.name})`));
  await wa.init().catch((e) => log(`WhatsApp não iniciou: ${e.message}`));
  brain.refresh().catch((e) => log(`cérebro: ${e.message}`));
  const brainTimer = setInterval(() => brain.refresh().catch(() => {}), 6 * 3600_000);
  brainTimer.unref();
  const stopLearn = startAutoLearn({ db, getChain: brain.getChain, config, log });
  const stopBackup = startBackups({ db, dataDir: config.dataDir, keep: config.backupRetencao, log });

  const shutdown = () => {
    stopLearn(); stopBackup(); clearInterval(brainTimer);
    server.close(() => { try { db.raw.close(); } catch { /* já fechado */ } process.exit(0); });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
