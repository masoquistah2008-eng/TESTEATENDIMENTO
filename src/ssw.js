// Consulta de NF/CTRC na ssw-api (https://github.com/msantospy/ssw-api): POST /ssw/comprovante.
// O login do SSW fica no servidor da ssw-api (SSW_DEFAULT_*); aqui só vai a X-API-KEY. Somente leitura.

const DROP = new Set(['conteudo_base64']); // a imagem do canhoto não entra no contexto da IA

export function slim(value, depth = 0) {
  if (Array.isArray(value)) return value.slice(0, 30).map((v) => slim(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (DROP.has(k)) { out.tem_canhoto = Boolean(v); continue; }
      out[k] = depth > 4 ? '…' : slim(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return value.slice(0, 500) + '…';
  return value;
}

export function createSsw({ url, key, fetchImpl = fetch }) {
  return {
    configured: Boolean(url && key),
    async consultar({ nota_fiscal, ctrc }) {
      if (!url || !key) throw new Error('ssw-api não configurada (SSW_API_URL e SSW_API_KEY)');
      const nf = nota_fiscal ? String(nota_fiscal).replace(/\D/g, '') : '';
      const body = nf ? { nota_fiscal: nf } : ctrc ? { ctrc: String(ctrc).trim().toUpperCase() } : null;
      if (!body) throw new Error('Informe nota_fiscal (só números) ou ctrc (ex.: GRU103058-2)');
      let res;
      try {
        res = await fetchImpl(`${url}/ssw/comprovante`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': key },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(90_000),
        });
      } catch {
        throw new Error('ssw-api sem resposta');
      }
      const text = await res.text().catch(() => '');
      if (!res.ok) throw new Error(`ssw-api HTTP ${res.status}: ${text.slice(0, 200)}`);
      let json;
      try { json = JSON.parse(text); } catch { throw new Error('ssw-api: resposta ilegível'); }
      return slim(json);
    },
  };
}
