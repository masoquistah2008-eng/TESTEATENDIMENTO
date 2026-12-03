// Sincronização automática do histórico do WhatsApp (modo Uazapi).
// A Uazapi só avisa mensagens NOVAS por webhook; o que chegou enquanto o servidor estava desligado/reiniciando, ou antes de
// o sistema existir, só entra buscando. Aqui isso acontece sozinho: ao ligar (pelo menos `dias` de conversas), a cada
// `cadaMin` minutos (só o último dia, para cobrir falhas do webhook e deploys) e quando alguém abre o site.
// Importar é seguro repetir: o que já existe não duplica. Não envia nada para ninguém.

export function createSync({ wa, db, log = () => {}, dias = 7, cadaMin = 30, minGapSeg = 300 }) {
  let running = null;
  const suporta = () => typeof wa?.importHistory === 'function';

  function run(desdeDias, motivo) {
    if (!suporta() || running) return running;
    running = (async () => {
      try {
        const r = await wa.importHistory({ conversas: 400, porConversa: 600, desdeDias });
        db.setKv('sync_at', String(db.now()));
        db.setKv('sync_info', JSON.stringify({ conversas: r.conversas, mensagens: r.mensagens, novas: r.novas, dias: desdeDias, motivo }));
        db.setKv('sync_erro', '');
        log(`sincronização (${motivo}, ${desdeDias} dia(s)): ${r.novas} mensagens novas em ${r.conversas} conversas`);
        return r;
      } catch (e) {
        db.setKv('sync_erro', String(e.message).slice(0, 200));
        log(`sincronização (${motivo}) falhou: ${String(e.message).slice(0, 160)}`);
        return null;
      } finally { running = null; }
    })();
    return running;
  }

  return {
    suporta,
    run,
    /** Liga os gatilhos automáticos. Devolve a função que os desliga. */
    start() {
      if (!suporta()) return () => {};
      const first = setTimeout(() => run(dias, 'início'), 15_000);
      const every = setInterval(() => run(1, 'periódica'), Math.max(cadaMin, 5) * 60_000);
      first.unref?.(); every.unref?.();
      return () => { clearTimeout(first); clearInterval(every); };
    },
    /** Alguém abriu o site: sincroniza se a última foi há mais de `minGapSeg`. Retorna se iniciou. */
    maybe() {
      if (!suporta() || running) return false;
      if (db.now() - Number(db.getKv('sync_at') || 0) < minGapSeg) return false;
      run(1, 'ao abrir o site');
      return true;
    },
    info() {
      let i = null; try { i = JSON.parse(db.getKv('sync_info') || 'null'); } catch { /* sem info */ }
      return { suporta: suporta(), rodando: Boolean(running), ultima: Number(db.getKv('sync_at')) || null, novas: i?.novas ?? null, conversas: i?.conversas ?? null, dias: i?.dias ?? null, erro: db.getKv('sync_erro') || null, historicoDias: dias };
    },
  };
}
