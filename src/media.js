import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Arquivos das conversas (imagem, áudio, vídeo, figurinha, documento). Só são baixados quando alguém ABRE a mensagem
// (a Uazapi guarda o arquivo ~2 dias; aqui ele fica no disco do servidor, dentro do ambiente da empresa).
// Nada vai para provedor de IA por este caminho.

export const MEDIA_KINDS = new Set(['image', 'audio', 'video', 'document', 'sticker']);

// Tipos que o navegador pode mostrar na própria página. Qualquer outro (HTML, SVG, scripts…) só baixa — nunca é executado.
const INLINE = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'audio/mpeg', 'audio/ogg', 'audio/mp4', 'audio/aac', 'audio/webm', 'video/mp4', 'video/webm', 'video/3gpp', 'application/pdf']);

/** "audio/ogg; codecs=opus" -> { base: 'audio/ogg', header: 'audio/ogg; codecs=opus', inline: true } (tipo desconhecido = download). */
export function safeType(mimetype) {
  const raw = String(mimetype || '').trim().toLowerCase();
  const base = raw.split(';')[0].trim();
  if (!INLINE.has(base)) return { base: 'application/octet-stream', header: 'application/octet-stream', inline: false };
  const codecs = /codecs=[a-z0-9.,"' -]{1,40}$/.test(raw) ? raw.slice(raw.indexOf(';')) : '';
  return { base, header: base + (codecs ? `; ${codecs.replace(/^;\s*/, '')}` : ''), inline: true };
}

const hashOf = (id) => crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 40);

export function createMedia({ dir, wa, maxBytes = 25 * 1024 * 1024, keepDays = 90, capBytes = 2 * 1024 ** 3, log = () => {} }) {
  fs.mkdirSync(dir, { recursive: true });
  const emVoo = new Map(); // id -> Promise (duas pessoas abrindo a mesma mensagem = um só download)
  const falhas = new Map(); // id -> { at, msg }
  const suporta = () => typeof wa.fetchMedia === 'function';

  async function baixar(id) {
    const h = hashOf(id);
    const { data, mimetype } = await wa.fetchMedia(id);
    if (!data?.length) throw new Error('arquivo vazio');
    if (data.length > maxBytes) throw new Error(`arquivo maior que ${Math.round(maxBytes / 1048576)} MB`);
    const tmp = path.join(dir, `${h}.tmp-${process.pid}`);
    fs.writeFileSync(tmp, data);
    fs.writeFileSync(path.join(dir, `${h}.json`), JSON.stringify({ mimetype: String(mimetype || '').slice(0, 120), bytes: data.length, at: Math.floor(Date.now() / 1000) }));
    fs.renameSync(tmp, path.join(dir, `${h}.bin`));
  }

  return {
    suporta,
    /** Garante o arquivo no disco e devolve { root, file, tipo } para o servidor entregar. Lança se não der. */
    async get(id) {
      if (!suporta()) throw Object.assign(new Error('Este modo do WhatsApp não baixa arquivos'), { status: 501 });
      const h = hashOf(id);
      const arquivo = path.join(dir, `${h}.bin`);
      if (!fs.existsSync(arquivo)) {
        const f = falhas.get(id); // falhou há pouco: não pergunta de novo à Uazapi a cada atualização da tela
        if (f && Date.now() - f.at < 5 * 60_000) throw Object.assign(new Error(f.msg), { status: 502 });
        if (!emVoo.has(id)) emVoo.set(id, baixar(id).finally(() => emVoo.delete(id)));
        try { await emVoo.get(id); falhas.delete(id); } catch (e) {
          const msg = `Não consegui baixar o arquivo (${String(e.message).slice(0, 120)}). A Uazapi só guarda por cerca de 2 dias.`;
          falhas.set(id, { at: Date.now(), msg });
          if (falhas.size > 500) falhas.delete(falhas.keys().next().value);
          throw Object.assign(new Error(msg), { status: 502 });
        }
      } else {
        const agora = new Date(); try { fs.utimesSync(arquivo, agora, agora); } catch { /* só marca o uso */ }
      }
      let info = {}; try { info = JSON.parse(fs.readFileSync(path.join(dir, `${h}.json`), 'utf8')); } catch { /* sem sidecar */ }
      return { root: dir, file: `${h}.bin`, tipo: safeType(info.mimetype) };
    },
    /** Apaga o que não foi aberto há `keepDays` dias e, se passar de `capBytes`, o mais antigo primeiro. */
    prune() {
      let apagados = 0;
      const itens = [];
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.bin')) continue;
        try { const st = fs.statSync(path.join(dir, f)); itens.push({ f, t: st.mtimeMs, n: st.size }); } catch { /* sumiu */ }
      }
      itens.sort((a, b) => a.t - b.t);
      let total = itens.reduce((s, i) => s + i.n, 0);
      const corte = Date.now() - keepDays * 86400_000;
      for (const i of itens) {
        if (i.t >= corte && total <= capBytes) break;
        try { fs.rmSync(path.join(dir, i.f)); fs.rmSync(path.join(dir, i.f.replace(/\.bin$/, '.json')), { force: true }); total -= i.n; apagados++; } catch { /* segue */ }
      }
      if (apagados) log(`arquivos: ${apagados} antigos apagados`);
      return apagados;
    },
    start() {
      try { this.prune(); } catch (e) { log(`arquivos: limpeza falhou (${e.message})`); }
      const t = setInterval(() => { try { this.prune(); } catch { /* tenta de novo depois */ } }, 6 * 3600_000);
      t.unref?.();
      return () => clearInterval(t);
    },
  };
}
