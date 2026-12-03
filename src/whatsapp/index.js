import { createBaileysDriver } from './baileys.js';
import { createUazapiDriver } from './uazapi.js';

export function createWhatsapp({ db, config, log }) {
  if (config.waDriver === 'uazapi') return createUazapiDriver({ db, config, log });
  return createBaileysDriver({ db, config, log });
}
