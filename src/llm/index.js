import { buildChain, describeChain } from './providers.js';
import { runAnthropic } from './anthropic.js';
import { runOpenAICompat } from './openai.js';

export { buildChain, describeChain };

/**
 * Roda a conversa no provedor principal e, se falhar, nos fallbacks (CEREBRO_FALLBACKS), em ordem.
 * `chain` vem de buildChain(); `log` recebe avisos (nunca chaves).
 */
const blocked = new Map(); // "provedor:modelo" -> até quando (ms)
const coolDown = (msg) => (/HTTP 429/.test(msg) ? 60_000 : /HTTP 40[13]/.test(msg) ? 600_000 : 20_000);
export function resetCooldowns() { blocked.clear(); }

export async function run({ chain, system, history, tools, executeTool, log = () => {} }) {
  if (!chain.length) {
    throw new Error('IA não configurada: defina CEREBRO_PROVEDOR, CEREBRO_MODELO e CEREBRO_API_KEY (ou a chave do provedor).');
  }
  const errors = [];
  // pula quem falhou há pouco; se todos estiverem de molho, tenta todos mesmo assim
  const ready = chain.filter((e) => (blocked.get(`${e.provider}:${e.model}`) || 0) <= Date.now());
  for (const entry of ready.length ? ready : chain) {
    try {
      const args = { apiKey: entry.apiKey, model: entry.model, system, history, tools, executeTool };
      const out = entry.provider === 'anthropic'
        ? await runAnthropic(args)
        : await runOpenAICompat({ ...args, provider: entry.provider });
      blocked.delete(`${entry.provider}:${entry.model}`);
      return out;
    } catch (e) {
      blocked.set(`${entry.provider}:${entry.model}`, Date.now() + coolDown(String(e.message)));
      const msg = `${entry.provider}:${entry.model} falhou: ${String(e.message).slice(0, 300)}`;
      log(msg);
      errors.push(msg);
    }
  }
  throw new Error(errors.join(' | '));
}

/** Pergunta simples, sem ferramentas (usado no aprendizado). */
export function complete({ chain, system, prompt, log }) {
  return run({ chain, system, history: [{ role: 'user', content: prompt }], tools: [], executeTool: async () => '', log });
}
