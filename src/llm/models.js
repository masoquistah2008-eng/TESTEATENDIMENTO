import { OPENAI_COMPAT, FREE_PROVIDERS, DEFAULT_MODELS } from './providers.js';

// Modelos que não servem para conversar (áudio, moderação, embeddings…).
const NOT_CHAT = /whisper|guard|tts|playai|orpheus|embed|rerank|moderation|safety|vision-preview|image|stable-diffusion|parakeet|riva|nv-embed|clip/i;

// Ordem de preferência por provedor (o primeiro que existir na lista vence). Pensado para conversa com ferramentas.
const PREFER = {
  groq: [/llama-3\.3-70b/i, /gpt-oss-120b/i, /llama-4-scout/i, /gpt-oss-20b/i, /qwen/i, /llama-3\.1-70b/i, /llama-3\.1-8b/i],
  google: [/^gemini-2\.5-flash$/i, /^gemini-flash-latest$/i, /^gemini-2\.5-flash-lite$/i, /^gemini-2\.0-flash$/i, /flash/i],
  nvidia: [/llama-3\.3-70b-instruct/i, /llama-3\.1-70b-instruct/i, /nemotron.*70b/i, /llama-3\.1-8b-instruct/i, /instruct/i],
  openrouter: [/llama-3\.3-70b/i, /gpt-oss-120b/i, /qwen.*(72b|235b|32b)/i, /gemini.*flash/i, /deepseek/i],
};

/** GET /models no formato OpenAI. Devolve [{ id, free, tools }] já filtrado para modelos de conversa. */
export async function listModels({ provider, apiKey, fetchImpl = fetch }) {
  const base = OPENAI_COMPAT[provider];
  if (!base) throw new Error(`Listagem não disponível para ${provider}`);
  const res = await fetchImpl(`${base}/models`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${provider} HTTP ${res.status} ao listar modelos`);
  const data = await res.json();
  const items = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  const out = [];
  for (const m of items) {
    let id = String(m?.id || m?.name || '').trim();
    if (!id) continue;
    if (provider === 'google') id = id.replace(/^models\//, '');
    if (NOT_CHAT.test(id) || m?.active === false) continue;
    const price = m?.pricing;
    const free = provider === 'openrouter' ? /:free$/.test(id) || (Number(price?.prompt) === 0 && Number(price?.completion) === 0) : FREE_PROVIDERS.includes(provider);
    const tools = Array.isArray(m?.supported_parameters) ? m.supported_parameters.includes('tools') : true;
    out.push({ id, free, tools });
  }
  return out;
}

/** Escolhe o melhor modelo da lista (só gratuitos; no OpenRouter, só os com suporte a ferramentas). */
export function pickModel(provider, models) {
  const def = DEFAULT_MODELS[provider];
  if (def && models.some((m) => m.id === def)) return def; // o modelo que a Kiza já usa, se existir na conta
  let pool = models.filter((m) => m.free && m.tools);
  if (!pool.length) pool = models.filter((m) => m.free);
  if (!pool.length) return null;
  for (const re of PREFER[provider] || []) {
    const hit = pool.find((m) => re.test(m.id));
    if (hit) return hit.id;
  }
  return pool[0].id;
}
