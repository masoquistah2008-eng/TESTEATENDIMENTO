import Anthropic from '@anthropic-ai/sdk';

const clients = new Map();
function clientFor(apiKey) {
  if (!clients.has(apiKey)) clients.set(apiKey, new Anthropic({ apiKey }));
  return clients.get(apiKey);
}

const textOf = (content) => content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();

/**
 * Conversa com ferramentas no formato nativo da Anthropic.
 * `history` = [{role:'user'|'assistant', content:'texto'}], já com a mensagem nova no fim.
 * O conteúdo completo do assistente (inclusive blocos de raciocínio) volta intacto a cada volta do laço.
 */
export async function runAnthropic({ apiKey, model, system, history, tools = [], executeTool, maxSteps = 8 }) {
  const client = clientFor(apiKey);
  const toolDefs = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  const messages = history.map((m) => ({ role: m.role, content: m.content }));
  const effort = process.env.CEREBRO_ESFORCO; // opcional: low | medium | high | xhigh | max

  for (let step = 0; step < maxSteps; step++) {
    const res = await client.messages.create({
      model,
      max_tokens: 16000,
      system,
      messages,
      ...(toolDefs.length ? { tools: toolDefs } : {}),
      ...(effort ? { output_config: { effort } } : {}),
    });
    if (res.stop_reason === 'refusal') throw new Error('O modelo recusou a solicitação (refusal)');

    messages.push({ role: 'assistant', content: res.content });
    if (res.stop_reason !== 'tool_use') return textOf(res.content);

    const calls = res.content.filter((b) => b.type === 'tool_use');
    const results = await Promise.all(calls.map(async (c) => {
      try {
        const out = await executeTool(c.name, c.input || {});
        return { type: 'tool_result', tool_use_id: c.id, content: typeof out === 'string' ? out : JSON.stringify(out) };
      } catch (e) {
        return { type: 'tool_result', tool_use_id: c.id, content: `Erro: ${e.message}`, is_error: true };
      }
    }));
    messages.push({ role: 'user', content: results });
  }
  throw new Error('Limite de passos de ferramenta atingido');
}
