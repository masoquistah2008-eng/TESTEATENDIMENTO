import fs from 'node:fs';
import path from 'node:path';
import { backup } from 'node:sqlite';

/** Backup diário do SQLite (API de backup do node:sqlite), guardando só os últimos `keep` arquivos (BACKUP_RETENCAO). */
export async function backupNow(db, dataDir, keep = 7) {
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const file = path.join(dir, `kiza-atendimento-${stamp}.db`);
  await backup(db.raw, file);
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('kiza-atendimento-') && f.endsWith('.db')).sort();
  for (const f of files.slice(0, Math.max(files.length - Math.max(keep, 1), 0))) fs.rmSync(path.join(dir, f), { force: true });
  return file;
}

export function startBackups({ db, dataDir, keep, log }) {
  const run = () => backupNow(db, dataDir, keep).catch((e) => log(`backup falhou: ${e.message}`));
  const first = setTimeout(run, 60_000);
  const every = setInterval(run, 24 * 3600 * 1000);
  first.unref?.(); every.unref?.();
  return () => { clearTimeout(first); clearInterval(every); };
}
