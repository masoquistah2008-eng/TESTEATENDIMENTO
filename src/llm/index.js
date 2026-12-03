import { buildChain, describeChain } from './providers.js';
import { runAnthropic } from './anthropic.js';
import { runOpenAICompat } from './openai.js';

export { buildChain, describeChain };

/**
 * Roda a conversa no provedor principal e, se falhar, nos fallbacks (CEREBRO_FALLBACKS), em ordem.
 * `chain` vem de buildChain(); `log` recebe avisos (nunca chaves).
 */
export async function run({ chain, system, history, tools, executeTool, log = () => {} }) {
  if (!chain.length) {
    throw new Error('IA não configurada: defina CEREBRO_PROVEDOR, CEREBRO_MODELO e CEREBRO_API_KEY (ou a chave do provedor).');
  }
  const errors = [];
  for (const entry of chain) {
    try {
      const args = { apiKey: entry.apiKey, model: entry.model, system, history, tools, executeTool };
      return entry.provider === 'anthropic'
        ? await runAnthropic(args)
        : await runOpenAICompat({ ...args, provider: entry.provider });
    } catch (e) {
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
