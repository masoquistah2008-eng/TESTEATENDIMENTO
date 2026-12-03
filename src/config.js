import path from 'node:path';
import crypto from 'node:crypto';

const env = process.env;
const int = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);
const bool = (v, d = false) => (v === undefined || v === '' ? d : /^(1|true|sim|yes|on)$/i.test(String(v)));

export const config = {
  port: int(env.PORT, 3000),
  // Na Railway: monte um Volume em /data e defina DATA_DIR=/data (senão perde sessão do WhatsApp e histórico a cada deploy).
  dataDir: path.resolve(env.DATA_DIR || './data'),
  appPassword: env.APP_PASSWORD || '',
  // Sincronização automática do histórico (Uazapi): ao ligar traz pelo menos `dias` de conversas; depois confere o último dia a cada `cadaMin` minutos.
  sync: { dias: int(env.SYNC_DIAS, 7), cadaMin: int(env.SYNC_CADA_MIN, 30) },
  // Na Railway o banco só sobrevive a um novo deploy se houver Volume montado e DATA_DIR dentro dele.
  armazenamento: (() => {
    const naRailway = Boolean(env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_PROJECT_ID || env.RAILWAY_SERVICE_ID);
    const vol = env.RAILWAY_VOLUME_MOUNT_PATH ? path.resolve(env.RAILWAY_VOLUME_MOUNT_PATH) : '';
    const dir = path.resolve(env.DATA_DIR || './data');
    return { naRailway, persistente: naRailway ? Boolean(vol && (dir === vol || dir.startsWith(vol + path.sep))) : true };
  })(),
  sessionSecret: env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  sessionSecretFromEnv: Boolean(env.SESSION_SECRET),
  sessionHours: int(env.SESSION_HORAS, 24 * 7),

  // WhatsApp: "baileys" (escaneia o QR aqui no site) ou "uazapi" (usa a instância da Uazapi que a empresa já tem).
  waDriver: (env.WA_DRIVER || 'baileys').toLowerCase(),
  uazapi: {
    url: env.UAZAPI_URL || '',
    token: env.UAZAPI_TOKEN || '',
    webhookSecret: env.UAZAPI_WEBHOOK_SECRET || '',
  },

  // Números (com DDD) para os quais a Kiza responde SOZINHA no WhatsApp. Vazio = não responde a ninguém. Ex.: "11 94259-9240"
  responderSomente: env.WA_RESPONDER_SOMENTE || '',

  // ssw-api (https://github.com/msantospy/ssw-api): consulta de NF/CTRC. O login SSW fica no servidor da ssw-api (SSW_DEFAULT_*).
  ssw: { url: (env.SSW_API_URL || '').replace(/\/+$/, ''), key: env.SSW_API_KEY || '' },

  // Consulta de rastreio via webhook do n8n (alternativa à ssw-api): o n8n consulta o banco e devolve JSON.
  rastreio: { url: env.N8N_RASTREIO_URL || '', token: env.N8N_RASTREIO_TOKEN || '', header: env.N8N_RASTREIO_HEADER || 'x-api-key' },

  // Rascunhos automáticos: a Kiza prepara a resposta de cada cliente na aba "Aprovações" (nunca envia). Desligado por padrão.
  rascunhos: {
    auto: bool(env.RASCUNHOS_AUTO, false),
    // conversas internas que NÃO recebem rascunho (trechos do nome ou números), separadas por vírgula
    ignorar: (env.RASCUNHOS_IGNORAR || 'Distribuicao,Distribuição,Qualidade,Atendimento,Mateus,Caio,Time Operacional').split(',').map((s) => s.trim()).filter(Boolean),
    esperaSeg: int(env.RASCUNHOS_ESPERA_SEG, 45),
    maxPorHora: int(env.RASCUNHOS_MAX_HORA, 30),
  },

  learn: {
    auto: bool(env.APRENDER_AUTO, true),
    everyMin: int(env.APRENDER_A_CADA_MIN, 30),
    minMessages: int(env.APRENDER_MIN_MENSAGENS, 10),
    includeGroups: bool(env.APRENDER_INCLUIR_GRUPOS, false),
  },

  backupRetencao: int(env.BACKUP_RETENCAO, 7),
};
