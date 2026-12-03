import { buildChain, describeChain, wantedAuto, makeKeyResolver, providersWithKey, normalizeProvider, onlyFree, FREE_PROVIDERS } from './providers.js';
import { listModels, pickModel } from './models.js';
import * as llm from './index.js';

const MODEL_RE = /^[\w.\-:/@+]{1,200}$/;

/** Estado do cérebro em execução: escolha feita na tela (salva no banco) + modelos descobertos sozinhos. */
export function createBrain({ db, env = process.env, fetchImpl = fetch, log = () => {} }) {
  const readJson = (key, d) => { try { return JSON.parse(db.getKv(key) || '') ?? d; } catch { return d; } };
  let auto = readJson('auto_models', {});
  const override = () => readJson('cerebro_override', null);

  const brain = {
    getChain: () => buildChain(env, { override: override(), auto }),
    describe() { return describeChain(brain.getChain(), env, { override: override(), auto }); },
    override,

    providers() {
      const has = new Set(providersWithKey(env));
      const free = onlyFree(env);
      return ['groq', 'google', 'openrouter', 'nvidia', 'anthropic', 'vercel']
        .filter((id) => !free || FREE_PROVIDERS.includes(id))
        .map((id) => ({ id, temChave: has.has(id), gratis: FREE_PROVIDERS.includes(id) }));
    },

    /** Procura um modelo gratuito válido para cada provedor que está sem modelo. */
    async refresh() {
      for (const provider of wantedAuto(env, override())) {
        try {
          const apiKey = makeKeyResolver(env)(provider);
          const picked = pickModel(provider, await listModels({ provider, apiKey, fetchImpl }));
          if (picked) { auto = { ...auto, [provider]: picked }; log(`modelo gratuito escolhido para ${provider}: ${picked}`); }
          else log(`nenhum modelo gratuito encontrado em ${provider}`);
        } catch (e) {
          log(`não consegui listar modelos de ${provider}: ${String(e.message).slice(0, 200)}`);
        }
      }
      db.setKv('auto_models', JSON.stringify(auto));
    },

    async models(provider) {
      const p = normalizeProvider(provider);
      const apiKey = p && makeKeyResolver(env)(p);
      if (!p || !apiKey) throw new Error('Provedor sem chave configurada');
      const list = await listModels({ provider: p, apiKey, fetchImpl });
      return list.filter((m) => m.free || !FREE_PROVIDERS.includes(p)).map((m) => ({ id: m.id, tools: m.tools }));
    },

    choose(provider, model) {
      const p = normalizeProvider(provider);
      if (!p || !makeKeyResolver(env)(p)) throw new Error('Provedor sem chave configurada');
      if (onlyFree(env) && !FREE_PROVIDERS.includes(p)) throw new Error('Somente provedores gratuitos (CEREBRO_SO_GRATIS)');
      if (!MODEL_RE.test(String(model || ''))) throw new Error('Nome de modelo inválido');
      db.setKv('cerebro_override', JSON.stringify({ provider: p, model }));
    },
    clearChoice() { db.setKv('cerebro_override', 'null'); },

    /** Testa cada entrada da cadeia separadamente (mostra quem responde e quem falha). */
    async test() {
      const chain = brain.getChain();
      const out = [];
      for (const entry of chain) {
        const t0 = Date.now();
        try {
          const r = await llm.complete({ chain: [entry], system: 'Responda em uma palavra.', prompt: 'Diga apenas: ok' });
          out.push({ provedor: entry.provider, modelo: entry.model, ok: true, ms: Date.now() - t0, resposta: String(r).slice(0, 80) });
        } catch (e) {
          out.push({ provedor: entry.provider, modelo: entry.model, ok: false, ms: Date.now() - t0, erro: String(e.message).slice(0, 300) });
        }
      }
      return out;
    },
  };
  return brain;
}
