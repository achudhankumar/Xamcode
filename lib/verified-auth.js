'use strict';

const { randomBytes, createHash } = require('node:crypto');
const sessions = new Map();
const TTL = 8 * 60 * 60 * 1000;
const cookieName = config => config?.secure ? '__Host-xc_verified' : 'xc_verified';

const otpLimits = new Map();
const otpWindowMs = 15 * 60 * 1000;
function registrationMode(env=process.env) {
  if (env.XAMCODE_REGISTRATION_MODE === 'open' &&
      (env.NODE_ENV !== 'production' || env.XAMCODE_PUBLIC_REGISTRATION === 'true')) return 'open';
  return 'invite-only';
}
function canRegister(email, env=process.env) {
  if (registrationMode(env) === 'open') return true;
  return String(env.XAMCODE_BETA_REGISTRATION_EMAILS || '').split(',')
    .some(entry => entry.trim().toLowerCase() === email);
}
function otpAllowed(provider, email, action) {
  const now=Date.now();
  const key=createHash('sha256').update(JSON.stringify([provider,email,action])).digest('hex');
  let slot=otpLimits.get(key);
  if (!slot || slot.expires<=now) {
    if (otpLimits.size>=10000) {
      for (const [key, value] of otpLimits) if (value.expires<=now) otpLimits.delete(key);
      if (otpLimits.size>=10000) return false;
    }
    slot={count:0,expires:now+otpWindowMs};
    otpLimits.set(key,slot);
  }
  return ++slot.count <= (action==='send'?3:8);
}

function configuration() {
  if (process.env.NODE_ENV === 'production' && process.env.XAMCODE_STAGED_PUBLIC_RELEASE !== 'true') return null;
  try {
    const provider = new URL(process.env.XAMCODE_VERIFIED_AUTH_URL);
    const site = new URL(process.env.XAMCODE_VERIFIED_AUTH_ORIGIN);
    const key = process.env.XAMCODE_VERIFIED_AUTH_KEY;
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(site.hostname);
    if (!key || provider.protocol !== 'https:' || provider.href !== provider.origin + '/' ||
        site.href !== site.origin + '/' || (site.protocol !== 'https:' && !(loopback &&
          site.protocol === 'http:' && process.env.NODE_ENV !== 'production'))) return null;
    return { provider: provider.origin, origin: site.origin, key, secure: site.protocol === 'https:' };
  } catch { return null; }
}

function tokenFrom(req) {
  const cookie = req.headers.cookie;
  return typeof cookie === 'string' ?
    new RegExp('(?:^|;\\s*)' + cookieName(configuration()) + '=(xcv_[0-9a-f]{64})(?:;|$)').exec(cookie)?.[1] : undefined;
}

function sessionFrom(req) {
  const token = tokenFrom(req);
  const session = sessions.get(token);
  if (!session || session.expiresAt <= Date.now() || session.provider !== configuration()?.provider) {
    sessions.delete(token);
    return null;
  }
  return session;
}

function revoke(req) {
  sessions.delete(tokenFrom(req));
}

function cookie(config, token = '', maxAge = 0) {
  return cookieName(config) + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge +
    (config.secure ? '; Secure' : '');
}

async function exchange(config, operation, parameters) {
  try {
    const response = await fetch(config.provider + '/auth/v1/' + operation, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { apikey: config.key, 'content-type': 'application/json' },
      body: JSON.stringify(parameters)
    });
    if (response.status === 429) return { limited: true };
    if (!response.ok) return { unavailable: response.status >= 500 };
    return { data: await response.json() };
  } catch { return { unavailable: true }; }
}

async function handleVerifiedAuth(req, res, pathname, readBody, send, referralSignup) {
  const config = configuration();
  if (pathname === '/api/auth/verified/status' && req.method === 'GET') {
    const session = sessionFrom(req);
    return send(200, { enabled: Boolean(config), registrationMode: registrationMode(), ...(session ? publicSession(session) : {}) });
  }
  if (!config) return send(503, { error: 'Verified sign-in is not configured.' });
  if (req.method !== 'POST') return send(405, { error: 'Use POST.' });
  if (req.headers.origin !== config.origin) return send(403, { error: 'Invalid request origin.' });
  if (pathname === '/api/auth/verified/signout') {
    const session = sessionFrom(req);
    if (session && req.headers['x-csrf-token'] !== session.csrfToken) {
      return send(403, { error: 'Invalid session protection token.' });
    }
    revoke(req);
    res.setHeader('Set-Cookie', cookie(config));
    return send(200, { ok: true });
  }
  if (!['/api/auth/verified/send', '/api/auth/verified/verify'].includes(pathname)) {
    return send(404, { error: 'Authentication route not found.' });
  }
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    return send(415, { error: 'Send a JSON request.' });
  }
  const body = await readBody(req);
  const email = typeof body?.email === 'string' && body.email.trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return send(400, { error: 'Enter a valid email address.' });
  }
  if (pathname.endsWith('/send')) {
    if (!otpAllowed(config.provider,email,'send')) return send(429,{error:'Too many code requests. Try again later.'});
    const create_user=canRegister(email);
    let options={};
    if (create_user && referralSignup) {
      try { options=await referralSignup.signupOptions(config.provider,email,body.referralCode); }
      catch { return send(503,{error:'Invitation verification is temporarily unavailable.'}); }
    }
    const result = await exchange(config, 'otp', { email, create_user, ...options });
    if (result.limited) return send(429,{error:'Too many code requests. Try again later.'});
    if (result.unavailable) return send(503, { error: 'Verification service is unavailable.' });
    return send(200, { ok: true, message: 'If this account is eligible, a verification code will be sent.' });
  }
  if (typeof body.code !== 'string' || !/^\d{6,8}$/.test(body.code)) {
    return send(400, { error: 'Enter the numeric sign-in code.' });
  }
  if (!otpAllowed(config.provider,email,'verify')) return send(429,{error:'Too many verification attempts. Try again later.'});
  const result = await exchange(config, 'verify', { email, token: body.code, type: 'email' });
  if (result.limited) return send(429, { error: 'Too many verification attempts. Try again later.' });
  if (result.unavailable) return send(503, { error: 'Verification service is unavailable.' });
  const user = result.data?.user;
  if (!result.data?.access_token || user?.role !== 'authenticated' || user.is_anonymous ||
      typeof user.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(user.id) ||
      !user.email_confirmed_at || user.email?.toLowerCase() !== email) {
    return send(401, { error: 'The code is invalid or expired.' });
  }
  for (const [key, value] of sessions) if (value.expiresAt <= Date.now()) sessions.delete(key);
  if (sessions.size >= 5000 && !sessionFrom(req)) return send(503, { error: 'Verified sign-in is busy.' });
  revoke(req);
  const token = 'xcv_' + randomBytes(32).toString('hex');
  const session = {
    provider: config.provider,
    user: { id: 'verified_' + createHash('sha256').update(config.provider + '\n' + user.id).digest('hex'),
      email, name: email.split('@')[0], verified: true },
    csrfToken: randomBytes(32).toString('hex'), expiresAt: Date.now() + TTL
  };
  let referralPending=false;
  if (referralSignup) {
    try { await referralSignup.verified(config.provider,user,session.user.id); }
    catch { referralPending=true; }
  }
  sessions.set(token, session);
  res.setHeader('Set-Cookie', cookie(config, token, TTL / 1000));
  return send(200, { ...publicSession(session), ...(referralPending ? { referralPending } : {}) });
}

function publicSession(session) {
  return { user: session.user, csrfToken: session.csrfToken, expiresAt: session.expiresAt };
}

module.exports = { configuration, handleVerifiedAuth, sessionFrom, registrationMode, canRegister };
