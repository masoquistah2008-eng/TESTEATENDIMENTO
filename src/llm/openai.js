import { OPENAI_COMPAT } from './providers.js';

// alguns modelos (Gemma etc.) devolvem o "pensamento" dentro do texto
const RE_PENSAMENTO = /<(thought|thinking|think|reasoning)>[\s\S]*?(<\/\1>|$)\s*/gi;

/**
 * Conversa com ferramentas no formato "chat/completions" usado por Groq, Google (Gemini), NVIDIA,
 * OpenRouter e Vercel AI Gateway (todos expõem esse formato como API própria).
 */
export async function runOpenAICompat({ provider, apiKey, model, system, history, tools = [], executeTool, maxSteps = 8, fetchImpl = fetch }) {
  const base = OPENAI_COMPAT[provider];
  if (!base) throw new Error(`Provedor sem endpoint: ${provider}`);
  const toolDefs = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  const messages = [{ role: 'system', content: system }, ...history.map((m) => ({ role: m.role, content: m.content }))];

  for (let step = 0; step < maxSteps; step++) {
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages, ...(toolDefs.length ? { tools: toolDefs, tool_choice: 'auto' } : {}) }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`${provider} HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    const msg = data?.choices?.[0]?.message;
    if (!msg) throw new Error(`${provider}: resposta sem mensagem`);

    const calls = msg.tool_calls || [];
    if (!calls.length) return String(msg.content || '').replace(RE_PENSAMENTO, '').trim();

    messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: calls });
    for (const c of calls) {
      let out;
      try {
        let args = {};
        try { args = c.function?.arguments ? JSON.parse(c.function.arguments) : {}; } catch { throw new Error('argumentos inválidos (JSON)'); }
        const r = await executeTool(c.function?.name, args);
        out = typeof r === 'string' ? r : JSON.stringify(r);
      } catch (e) {
        out = `Erro: ${e.message}`;
      }
      messages.push({ role: 'tool', tool_call_id: c.id, content: out });
    }
  }
  throw new Error('Limite de passos de ferramenta atingido');
}
