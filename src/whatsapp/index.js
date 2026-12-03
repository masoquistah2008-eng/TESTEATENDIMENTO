import { createBaileysDriver } from './baileys.js';
import { createUazapiDriver } from './uazapi.js';

/** `hooks.owner` (opcional): canal da dona. Mensagens dela não são guardadas; vão para hooks.owner.handle(). */
export function createWhatsapp({ db, config, log, hooks = {} }) {
  if (config.waDriver === 'uazapi') return createUazapiDriver({ db, config, log, hooks });
  return createBaileysDriver({ db, config, log, hooks });
}
