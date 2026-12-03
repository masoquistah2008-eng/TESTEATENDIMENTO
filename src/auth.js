import crypto from 'node:crypto';

const COOKIE = 'kiza_session';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

export function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha(a), sha(b));
}

// ---- senha pessoal: scrypt com sal aleatório (nunca guardamos a senha, só o resultado) ----
export function hashPassword(pass) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(pass), salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
export function checkPassword(pass, stored) {
  const [alg, saltHex, keyHex] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const got = crypto.scryptSync(String(pass), Buffer.from(saltHex, 'hex'), expected.length);
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

const NAME_RE = /^[\p{L}\p{N} .'_-]{2,40}$/u;
export const cleanName = (raw) => {
  const n = String(raw ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  return NAME_RE.test(n) ? n : null;
};
export const MIN_PASSWORD = 8;

/**
 * Login por pessoa.
 *  - Cada pessoa da equipe tem a própria senha (hash no banco).
 *  - APP_PASSWORD vira a CHAVE-MESTRA: quem a digita (com o nome de alguém) entra em modo "defina uma nova senha".
 *    Serve para o primeiro acesso, para quem esqueceu a senha e para cadastrar uma pessoa nova. Fica registrado na auditoria.
 *  - A sessão é um cookie assinado (HMAC) com o nome da pessoa; trocar a senha derruba as sessões antigas dela.
 */
export function createAuth({ password, secret, hours = 168, db }) {
  const sign = (payload) => crypto.createHmac('sha256', secret).update(payload).digest('base64url');

  const team = () => { try { const v = JSON.parse(db.getKv('equipe') || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
  const findMember = (name) => team().find((n) => n.toLowerCase() === String(name).toLowerCase()) || null;
  const version = (name) => { const h = db.getUserHash(name); return h ? sha(h).toString('hex').slice(0, 12) : '0'; };

  function issue(name, mustSet) {
    const payload = Buffer.from(JSON.stringify({
      exp: Date.now() + hours * 3600 * 1000, n: crypto.randomBytes(8).toString('hex'),
      u: name, pw: mustSet ? 0 : 1, v: version(name),
    })).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }

  /** { usuario, trocarSenha } se o cookie é válido, assinado, não expirou e a pessoa/senha ainda valem; senão null. */
  function read(req) {
    const token = readCookie(req);
    if (typeof token !== 'string') return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const expected = sign(payload);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    let p;
    try { p = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch { return null; }
    if (!p || !(p.exp > Date.now()) || typeof p.u !== 'string') return null;
    const member = findMember(p.u);
    if (!member || member !== p.u) return null; // saiu da equipe
    if (p.v !== version(member)) return null; // senha definida/trocada: TODAS as sessões anteriores dessa pessoa (inclusive a provisória) caem
    return { usuario: member, trocarSenha: p.pw === 0 };
  }

  function readCookie(req) {
    const raw = req.headers?.cookie || '';
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === COOKIE) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; } }
    }
    return null;
  }

  // Limite de tentativas de senha por IP: 5 erros a cada 15 minutos.
  const fails = new Map();
  const WINDOW = 15 * 60 * 1000;
  const MAX = 5;
  function blocked(ip) {
    const f = fails.get(ip);
    if (!f) return false;
    if (Date.now() - f.first > WINDOW) { fails.delete(ip); return false; }
    return f.n >= MAX;
  }
  function registerFail(ip) {
    const f = fails.get(ip);
    if (!f || Date.now() - f.first > WINDOW) fails.set(ip, { n: 1, first: Date.now() });
    else f.n += 1;
  }

  const setCookie = (req, res, token) => {
    const flags = ['HttpOnly', 'SameSite=Strict', 'Path=/', `Max-Age=${hours * 3600}`];
    if (req.secure) flags.push('Secure');
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; ${flags.join('; ')}`);
  };

  return {
    COOKIE,
    session: read,
    isAuthenticated: (req) => Boolean(read(req)),
    middleware(req, res, next) {
      const s = read(req);
      if (!s) return res.status(401).json({ erro: 'Não autenticado' });
      req.user = s.usuario;
      // primeiro acesso / senha redefinida: só pode definir a senha
      if (s.trocarSenha && !(req.method === 'POST' && req.path === '/senha')) return res.status(403).json({ erro: 'Defina a sua senha para continuar', trocarSenha: true });
      next();
    },
    login(req, res) {
      const ip = req.ip || 'x';
      if (!password) return res.status(503).json({ erro: 'APP_PASSWORD não configurada no servidor' });
      if (blocked(ip)) return res.status(429).json({ erro: 'Muitas tentativas. Tente novamente em alguns minutos.' });
      const typed = cleanName(req.body?.usuario);
      const given = typeof req.body?.senha === 'string' ? req.body.senha : '';
      const falhou = () => { registerFail(ip); db.audit(typed, 'login_falhou'); return res.status(401).json({ erro: 'Nome ou senha incorretos' }); };
      if (!typed || !given) return falhou();
      const member = findMember(typed);
      const stored = member ? db.getUserHash(member) : null;
      let mustSet = false;
      if (stored && checkPassword(given, stored)) mustSet = false;
      else if (safeEqual(given, password)) mustSet = true; // chave-mestra: define uma senha nova
      else return falhou();
      const name = member || typed;
      if (!member) { // pessoa nova (só entra com a chave-mestra)
        if (team().length >= 10) return res.status(400).json({ erro: 'Equipe cheia (máximo de 10 pessoas)' });
        db.setKv('equipe', JSON.stringify([...team(), name]));
        db.audit(name, 'pessoa_cadastrada');
      }
      fails.delete(ip);
      db.audit(name, mustSet ? 'login_chave_mestra' : 'login');
      setCookie(req, res, issue(name, mustSet));
      res.json({ ok: true, usuario: name, trocarSenha: mustSet });
    },
    /** POST /api/senha {atual?, nova}: define/troca a senha de quem está logado. */
    setPassword(req, res) {
      const ip = req.ip || 'x';
      const s = read(req);
      if (!s) return res.status(401).json({ erro: 'Não autenticado' });
      if (blocked(ip)) return res.status(429).json({ erro: 'Muitas tentativas. Tente novamente em alguns minutos.' });
      const nova = typeof req.body?.nova === 'string' ? req.body.nova : '';
      if (nova.length < MIN_PASSWORD) return res.status(400).json({ erro: `A senha precisa ter pelo menos ${MIN_PASSWORD} caracteres` });
      if (nova.length > 100) return res.status(400).json({ erro: 'Senha muito longa' });
      if (safeEqual(nova, password)) return res.status(400).json({ erro: 'Use uma senha só sua (diferente da senha da equipe)' });
      if (!s.trocarSenha) {
        const atual = typeof req.body?.atual === 'string' ? req.body.atual : '';
        if (!checkPassword(atual, db.getUserHash(s.usuario))) { registerFail(ip); return res.status(401).json({ erro: 'Senha atual incorreta' }); }
      }
      db.setUserHash(s.usuario, hashPassword(nova));
      db.audit(s.usuario, s.trocarSenha ? 'senha_definida' : 'senha_trocada');
      setCookie(req, res, issue(s.usuario, false)); // a versão mudou: as outras sessões dessa pessoa caem
      res.json({ ok: true });
    },
    logout(req, res) {
      res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
      res.json({ ok: true });
    },
  };
}
