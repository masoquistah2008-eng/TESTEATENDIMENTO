import crypto from 'node:crypto';

const COOKIE = 'kiza_session';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

export function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha(a), sha(b));
}

export function createAuth({ password, secret, hours = 168 }) {
  const sign = (payload) => crypto.createHmac('sha256', secret).update(payload).digest('base64url');

  function issue() {
    const payload = Buffer.from(JSON.stringify({ exp: Date.now() + hours * 3600 * 1000, n: crypto.randomBytes(8).toString('hex') })).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }

  function verify(token) {
    if (typeof token !== 'string') return false;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return false;
    const expected = sign(payload);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
    try {
      return JSON.parse(Buffer.from(payload, 'base64url').toString()).exp > Date.now();
    } catch {
      return false;
    }
  }

  function readCookie(req) {
    const raw = req.headers.cookie || '';
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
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

  return {
    COOKIE,
    isAuthenticated: (req) => verify(readCookie(req)),
    middleware(req, res, next) {
      if (verify(readCookie(req))) return next();
      res.status(401).json({ erro: 'Não autenticado' });
    },
    login(req, res) {
      const ip = req.ip || 'x';
      if (!password) return res.status(503).json({ erro: 'APP_PASSWORD não configurada no servidor' });
      if (blocked(ip)) return res.status(429).json({ erro: 'Muitas tentativas. Tente novamente em alguns minutos.' });
      const given = typeof req.body?.senha === 'string' ? req.body.senha : '';
      if (!safeEqual(given, password)) {
        registerFail(ip);
        return res.status(401).json({ erro: 'Senha incorreta' });
      }
      fails.delete(ip);
      const flags = ['HttpOnly', 'SameSite=Strict', 'Path=/', `Max-Age=${hours * 3600}`];
      if (req.secure) flags.push('Secure');
      res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(issue())}; ${flags.join('; ')}`);
      res.json({ ok: true });
    },
    logout(req, res) {
      res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
      res.json({ ok: true });
    },
  };
}
