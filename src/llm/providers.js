// Configuração do "cérebro", compatível com as variáveis que a Kiza já usa:
//   CEREBRO_PROVEDOR  anthropic | groq | google | nvidia | openrouter | vercel
//   CEREBRO_MODELO    nome do modelo (vazio = descobre sozinho nos provedores gratuitos)
//   CEREBRO_API_KEY   chave do provedor principal (ignorada se o formato indicar OUTRO provedor)
//   CEREBRO_FALLBACKS lista "provedor:modelo" ou só "provedor" (modelo descoberto sozinho), tentada se o principal falhar
//   CEREBRO_SO_GRATIS  padrão ligado: só usa provedores gratuitos (groq, google, nvidia, openrouter). Use 0 para liberar anthropic/vercel.
// Chaves próprias: ANTHROPIC_API_KEY, GROQ_API_KEY, GOOGLE_API_KEY, NVIDIA_API_KEY, OPENROUTER_API_KEY, VERCEL_AI_GATEWAY_KEY.

export const OPENAI_COMPAT = {
  groq: 'https://api.groq.com/openai/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  vercel: 'https://ai-gateway.vercel.sh/v1',
};

/** Provedores com camada gratuita: só nestes o modelo é descoberto sozinho. */
export const FREE_PROVIDERS = ['groq', 'google', 'nvidia', 'openrouter'];

/** Modelos que a Kiza do servidor já usa com estas mesmas chaves (cerebro/provedores.py do BotMine). */
export const DEFAULT_MODELS = {
  google: 'gemini-3.1-flash-lite',
  nvidia: 'nvidia/nemotron-3-ultra-550b-a55b',
  groq: 'openai/gpt-oss-120b',
  openrouter: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  anthropic: 'claude-opus-5-5',
};
/** Ordem padrão: gratuitos primeiro (a mesma da Kiza; o Groq fica depois por ter limite de tokens/min apertado). */
const ORDER = ['google', 'nvidia', 'groq', 'openrouter', 'vercel', 'anthropic'];

const KEY_ENV = {
  anthropic: 'ANTHROPIC_API_KEY',
  groq: 'GROQ_API_KEY',
  google: 'GOOGLE_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  vercel: 'VERCEL_AI_GATEWAY_KEY',
};

const ALIAS = {
  claude: 'anthropic', anthropic: 'anthropic',
  gemini: 'google', google: 'google',
  groq: 'groq', nvidia: 'nvidia', nim: 'nvidia',
  openrouter: 'openrouter',
  vercel: 'vercel', 'ai-gateway': 'vercel', 'vercel-ai-gateway': 'vercel',
};


export function normalizeProvider(name) {
  return ALIAS[String(name || '').trim().toLowerCase()] || null;
}

const KEY_PREFIX = [
  [/^sk-ant-/, 'anthropic'], [/^gsk_/, 'groq'], [/^nvapi-/, 'nvidia'],
  [/^sk-or-/, 'openrouter'], [/^vck_/, 'vercel'], [/^(AIza|AQ\.)/, 'google'],
];
/** Descobre o provedor pelo formato da chave. */
export function guessProvider(key) {
  const k = String(key || '').trim();
  return KEY_PREFIX.find(([re]) => re.test(k))?.[1] || null;
}

/** Chave de cada provedor (CEREBRO_API_KEY só vale para o provedor a que ela pertence). */
export function makeKeyResolver(env = process.env) {
  const ck = String(env.CEREBRO_API_KEY || '').trim();
  const ckProv = guessProvider(ck);
  const mainEnv = normalizeProvider(env.CEREBRO_PROVEDOR) || ckProv;
  const keyOf = (p) => String(env[KEY_ENV[p]] || '').trim();
  return (p) => (ck && (ckProv ? ckProv === p : p === mainEnv) ? ck : keyOf(p));
}

/** Só provedores gratuitos? (padrão: sim) */
export function onlyFree(env = process.env) {
  return !['0', 'false', 'nao', 'não', 'no'].includes(String(env.CEREBRO_SO_GRATIS ?? '1').trim().toLowerCase());
}

export function providersWithKey(env = process.env) {
  const keyFor = makeKeyResolver(env);
  return Object.keys(KEY_ENV).filter((p) => keyFor(p));
}

function resolveMain(env, override, keyFor) {
  const mainEnv = normalizeProvider(env.CEREBRO_PROVEDOR) || guessProvider(env.CEREBRO_API_KEY);
  const ov = normalizeProvider(override?.provider);
  if (ov && keyFor(ov)) return { provider: ov, model: String(override.model || '').trim(), fromOverride: true };
  const provider = mainEnv || Object.keys(KEY_ENV).find((p) => keyFor(p)) || null;
  let model = provider && provider === mainEnv ? String(env.CEREBRO_MODELO || '').trim() : '';
  if (provider !== 'anthropic' && /^claude/i.test(model)) model = ''; // modelo de outro provedor: descobre sozinho
  return { provider, model, fromOverride: false };
}

/** Lista de entradas desejadas { provider, model } ("" = descobrir). Principal primeiro. */
function desired(env, override) {
  const keyFor = makeKeyResolver(env);
  const out = [];
  const main = resolveMain(env, override, keyFor);
  if (main.provider) out.push({ provider: main.provider, model: main.model });

  for (const raw of String(env.CEREBRO_FALLBACKS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const direct = normalizeProvider(raw);
    if (direct) { out.push({ provider: direct, model: '' }); continue; } // só o nome do provedor
    const i = raw.indexOf(':');
    const prefix = i > 0 ? raw.slice(0, i) : '';
    const first = prefix ? normalizeProvider(prefix) : null;
    // "xyz:modelo" com xyz parecendo nome de provedor mas desconhecido = erro de digitação: ignora
    if (prefix && !first && /^[a-z0-9-]+$/i.test(prefix)) continue;
    const provider = first || main.provider;
    const model = first ? raw.slice(i + 1).trim() : raw;
    if (provider) out.push({ provider, model });
  }
  // Só gratuitos: Claude e Vercel (pagos) nunca entram. O que sobrar com chave entra no fim, na ordem padrão (como na Kiza).
  const free = onlyFree(env);
  const list = free ? out.filter((e) => FREE_PROVIDERS.includes(e.provider)) : out;
  const have = new Set(list.map((e) => e.provider));
  for (const p of ORDER) {
    if (!have.has(p) && (!free || FREE_PROVIDERS.includes(p)) && keyFor(p)) list.push({ provider: p, model: '' });
  }
  return { list, keyFor };
}

/** Provedores que precisam de modelo descoberto (modelo vazio e camada gratuita). */
export function wantedAuto(env = process.env, override = null) {
  const { list, keyFor } = desired(env, override);
  return [...new Set(list.filter((e) => !e.model && FREE_PROVIDERS.includes(e.provider) && keyFor(e.provider)).map((e) => e.provider))];
}

/**
 * Monta a cadeia [principal, ...fallbacks]. `override` = { provider, model } escolhido na tela;
 * `auto` = { provedor: modelo } descoberto automaticamente. Entradas sem chave ou sem modelo são ignoradas.
 */
export function buildChain(env = process.env, { override = null, auto = {} } = {}) {
  const { list, keyFor } = desired(env, override);
  const chain = [];
  const seen = new Set();
  for (const e of list) {
    const apiKey = keyFor(e.provider);
    const model = e.model || auto[e.provider] || DEFAULT_MODELS[e.provider];
    if (!apiKey || !model) continue;
    const id = `${e.provider}:${model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    chain.push({ provider: e.provider, model, apiKey });
  }
  return chain;
}

/** Resumo seguro para a tela (nunca inclui chaves). */
export function describeChain(chain, env = process.env, { override = null, auto = {} } = {}) {
  const pending = wantedAuto(env, override).filter((p) => !auto[p]);
  let aviso = null;
  if (!chain.length) {
    aviso = pending.length
      ? `Procurando um modelo gratuito em ${pending.join(', ')}… (veja a aba Cérebro)`
      : 'Nenhuma IA configurada. Defina CEREBRO_PROVEDOR (ex.: groq) e a chave do provedor, ou escolha na aba Cérebro.';
  }
  return {
    configurado: chain.length > 0,
    principal: chain[0] ? `${chain[0].provider}:${chain[0].model}` : null,
    fallbacks: chain.slice(1).map((c) => `${c.provider}:${c.model}`),
    aviso,
  };
}
