import { chat as kizaChat } from './kiza.js';

// Canal da dona no WhatsApp: a Kiza só RESPONDE (sozinha) para os números de WA_RESPONDER_SOMENTE.
// Qualquer outro número (clientes, grupos) é apenas lido para aprender; nada é enviado sem aprovação na aba "Aprovações".
// As mensagens desse canal não entram no aprendizado (são conversa com a Kiza, não atendimento).

/** Chave (kv) do interruptor "meu número como cliente": ausente ou '1' = ligado; '0' = canal pessoal da dona. */
export const DONA_KV = 'dona_como_cliente';

const digitsOf = (v) => String(v ?? '').replace(/\D/g, '');

/** "11 94259-9240, +55 21 99999-0000" -> ['5511942599240', '5521999990000'] */
export function parseNumbers(raw) {
  return String(raw || '')
    .split(/[,;\n]+/)
    .map(digitsOf)
    .filter((d) => d.length >= 10 && d.length <= 15)
    .map((d) => (d.length <= 11 ? '55' + d : d));
}

/** Compara números do Brasil tolerando o 9º dígito (551142599240 == 5511942599240). */
export function sameNumber(a, b) {
  const x = digitsOf(a);
  const y = digitsOf(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const br = (d) => d.startsWith('55') && (d.length === 12 || d.length === 13);
  if (!br(x) || !br(y)) return false;
  return x.slice(2, 4) === y.slice(2, 4) && x.slice(4).slice(-8) === y.slice(4).slice(-8);
}

export const maskNumber = (n) => `+${String(n).slice(0, 2)} ••••• ${String(n).slice(-4)}`;

const toWhatsapp = (t) => String(t || '').replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/^#{1,3}\s+/gm, '').trim();

export function createOwnerChannel({ db, numbers, getChain, tools, getWa, log = () => {}, chatFn = kizaChat, maxPerHour = 40, maxAgeSec = 180 }) {
  const seen = new Set();
  const sentAt = [];
  let queue = Promise.resolve();

  const phoneOf = (m) => m.phone || (String(m.chatId || '').endsWith('@s.whatsapp.net') ? String(m.chatId).split('@')[0] : '');
  // Com "dona como cliente" ligado (padrão), o número dela é tratado como qualquer cliente: entra na caixa da equipe,
  // no aprendizado e a Kiza NÃO responde sozinha (qualquer envio passa por aprovação). Desligado = canal pessoal com a Kiza.
  const comoCliente = () => db.getKv(DONA_KV) !== '0';
  const isOwner = (m) => !comoCliente() && !m.isGroup && numbers.length > 0 && numbers.some((n) => sameNumber(n, phoneOf(m)));

  async function answer(m) {
    const now = Date.now();
    while (sentAt.length && now - sentAt[0] > 3_600_000) sentAt.shift();
    if (sentAt.length >= maxPerHour) { log('canal da dona: limite de respostas por hora atingido'); return; }

    let reply;
    if (m.kind !== 'text') {
      reply = 'Por enquanto só entendo mensagens de texto.';
    } else {
      const chain = getChain();
      if (!chain.length) reply = 'A IA da Kiza não está configurada.';
      else {
        try {
          reply = await chatFn({ db, chain, tools, userText: m.text, log, canal: 'whatsapp' });
        } catch (e) {
          log(`canal da dona: erro ao responder (${String(e.message).slice(0, 200)})`);
          reply = 'Não consegui responder agora. Tente de novo em instantes.';
        }
      }
    }
    reply = toWhatsapp(reply).slice(0, 3500) || '(sem resposta)';
    // trava final: nunca envia para quem não é da lista
    if (!isOwner({ chatId: m.chatId, phone: m.phone, isGroup: false })) return;
    sentAt.push(Date.now());
    await getWa().send(m.chatId, reply);
  }

  return {
    numbers,
    isOwner,
    comoCliente,
    /** Trata uma mensagem recebida da dona. Retorna true se entrou na fila de resposta. */
    handle(m) {
      if (!isOwner(m) || m.fromMe) return false; // o que a própria conta envia (inclusive as respostas da Kiza) nunca gera resposta
      if (seen.has(m.id)) return false;
      seen.add(m.id);
      if (seen.size > 300) seen.delete(seen.values().next().value);
      if (db.now() - (m.ts || 0) > maxAgeSec) return false; // mensagem antiga (reenvio/histórico): ignora
      queue = queue.then(() => answer(m)).catch((e) => log(`canal da dona: falha ao enviar (${String(e.message).slice(0, 200)})`));
      return true;
    },
    /** Para os testes: espera a fila esvaziar. */
    idle: () => queue,
  };
}
