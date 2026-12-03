// Configuração do "cérebro", compatível com as variáveis que a Kiza já usa:
//   CEREBRO_PROVEDOR  anthropic | groq | google | nvidia | openrouter | vercel
//   CEREBRO_MODELO    nome do modelo (padrão no anthropic: claude-opus-5-5)
//   CEREBRO_API_KEY   chave do provedor principal (senão usa a chave própria do provedor)
//   CEREBRO_FALLBACKS lista "provedor:modelo,provedor:modelo" tentada se o principal falhar
// Chaves próprias: ANTHROPIC_API_KEY, GROQ_API_KEY, GOOGLE_API_KEY, NVIDIA_API_KEY, OPENROUTER_API_KEY, VERCEL_AI_GATEWAY_KEY.

export const OPENAI_COMPAT = {
  groq: 'https://api.groq.com/openai/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  vercel: 'https://ai-gateway.vercel.sh/v1',
};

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

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

export function normalizeProvider(name) {
  return ALIAS[String(name || '').trim().toLowerCase()] || null;
}

const KEY_PREFIX = [
  [/^sk-ant-/, 'anthropic'], [/^gsk_/, 'groq'], [/^nvapi-/, 'nvidia'],
  [/^sk-or-/, 'openrouter'], [/^vck_/, 'vercel'], [/^(AIza|AQ\.)/, 'google'],
];
/** Descobre o provedor pelo formato da chave (usado quando CEREBRO_PROVEDOR está vazio, como na Kiza). */
export function guessProvider(key) {
  const k = String(key || '').trim();
  return KEY_PREFIX.find(([re]) => re.test(k))?.[1] || null;
}

/** Monta a cadeia [principal, ...fallbacks] a partir do ambiente. Entradas sem chave são ignoradas. */
export function buildChain(env = process.env) {
  const keyOf = (provider) => env[KEY_ENV[provider]] || '';
  let main = normalizeProvider(env.CEREBRO_PROVEDOR) || guessProvider(env.CEREBRO_API_KEY);
  if (!main) main = Object.keys(KEY_ENV).find((p) => keyOf(p)) || null;

  const chain = [];
  if (main) {
    const apiKey = env.CEREBRO_API_KEY || keyOf(main);
    const model = env.CEREBRO_MODELO || (main === 'anthropic' ? DEFAULT_ANTHROPIC_MODEL : '');
    if (apiKey && model) chain.push({ provider: main, model, apiKey });
  }

  for (const raw of String(env.CEREBRO_FALLBACKS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = raw.indexOf(':');
    const prefix = i > 0 ? raw.slice(0, i) : '';
    const first = prefix ? normalizeProvider(prefix) : null;
    // "xyz:modelo" com xyz parecendo um nome de provedor mas desconhecido = erro de digitação: ignora (não vira "modelo")
    if (prefix && !first && /^[a-z0-9-]+$/i.test(prefix)) continue;
    const provider = first || main;
    const model = first ? raw.slice(i + 1).trim() : raw;
    if (!provider || !model) continue;
    const apiKey = keyOf(provider) || (provider === main ? env.CEREBRO_API_KEY || '' : '');
    if (apiKey) chain.push({ provider, model, apiKey });
  }
  return chain;
}

/** Resumo seguro para a tela (nunca inclui chaves). */
export function describeChain(chain, env = process.env) {
  const main = normalizeProvider(env.CEREBRO_PROVEDOR);
  const wantsModel = main && main !== 'anthropic' && !env.CEREBRO_MODELO;
  return {
    configurado: chain.length > 0,
    principal: chain[0] ? `${chain[0].provider}:${chain[0].model}` : null,
    fallbacks: chain.slice(1).map((c) => `${c.provider}:${c.model}`),
    aviso: wantsModel ? `Defina CEREBRO_MODELO para o provedor ${main}.` : chain.length ? null : 'Nenhuma chave de IA configurada (CEREBRO_API_KEY ou a chave do provedor).',
  };
}
