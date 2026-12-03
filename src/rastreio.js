import { slim } from './ssw.js';

// Consulta de rastreio por webhook do n8n (o n8n consulta o banco e devolve JSON).
// Contrato: POST N8N_RASTREIO_URL  { "coleta": "GRU 054200" }  ou  { "nota_fiscal": "12345" }  ou  { "ctrc": "GRU103058-2" }
// Autenticação: cabeçalho N8N_RASTREIO_HEADER (padrão x-api-key) = N8N_RASTREIO_TOKEN. Somente leitura.

export function createRastreio({ url, token, header = 'x-api-key', fetchImpl = fetch }) {
  return {
    configured: Boolean(url),
    async consultar({ coleta, nota_fiscal, ctrc }) {
      if (!url) throw new Error('Consulta de rastreio não configurada (N8N_RASTREIO_URL)');
      const nf = nota_fiscal ? String(nota_fiscal).replace(/\D/g, '') : '';
      const col = coleta ? String(coleta).replace(/[^A-Za-z0-9 ]/g, '').trim().toUpperCase().slice(0, 12) : '';
      const body = col ? { coleta: col } : nf ? { nota_fiscal: nf } : ctrc ? { ctrc: String(ctrc).trim().toUpperCase() } : null;
      if (!body) throw new Error('Informe coleta (ex.: GRU 054200), nota_fiscal (só números) ou ctrc (ex.: GRU103058-2)');
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { [header]: token } : {}) },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(60_000),
        });
      } catch {
        throw new Error('n8n sem resposta'); // sem detalhes: a mensagem de rede pode trazer a URL
      }
      const text = await res.text().catch(() => '');
      if (!res.ok) throw new Error(`n8n HTTP ${res.status}: ${text.slice(0, 200)}`);
      if (!text.trim()) return { resultado: 'sem dados para essa consulta' };
      try { return slim(JSON.parse(text)); } catch { return { resposta: text.slice(0, 2000) }; }
    },
  };
}
