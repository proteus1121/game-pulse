// Sessions: Google proves who it is once, then a signed token of ours lasts 180 days.
const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const DAYS = 180;

const hmac = (env, use) => crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET), {name: 'HMAC', hash: 'SHA-256'}, false, [use]);
const allowed = (env, email) => !!email && env.ALLOWED_EMAILS.toLowerCase().split(',').map(s => s.trim()).filter(Boolean).includes(email.toLowerCase());

export async function makeSession(env, email, now = Date.now()) {
  const body = b64(enc.encode(JSON.stringify({e: email, x: now + DAYS * 864e5})));
  return body + '.' + b64(await crypto.subtle.sign('HMAC', await hmac(env, 'sign'), enc.encode(body)));
}

// {email, renew} or null. renew: less than half of the time is left.
export async function readSession(env, token, now = Date.now()) {
  try {
    const [body, sig] = token.split('.');
    if (!await crypto.subtle.verify('HMAC', await hmac(env, 'verify'), unb64(sig), enc.encode(body))) return null;
    const p = JSON.parse(new TextDecoder().decode(unb64(body)));
    // the list is checked every time, so removing an address ends its sessions
    return p.x > now && allowed(env, p.e) ? {email: p.e, renew: p.x - now < DAYS / 2 * 864e5} : null;
  } catch { return null; }
}

// Google's access token -> session. The token must have been issued to our own page.
export async function login(env, accessToken, get = fetch) {
  const r = await get('https://oauth2.googleapis.com/tokeninfo', {method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: 'access_token=' + encodeURIComponent(accessToken)});
  const t = r.ok ? await r.json() : {};
  if (t.aud !== env.GOOGLE_CLIENT_ID || String(t.email_verified) !== 'true') return {error: 'Google не подтвердил вход'};
  if (!allowed(env, t.email)) return {error: `У ${t.email} нет доступа к дашборду`};
  return {session: await makeSession(env, t.email)};
}

// Access token of the ga4-reader service account, an hour long, kept in KV.
let mem = null;
export async function gaToken(env) {
  if (mem && mem.x > Date.now()) return mem.t;
  const hit = await env.KV.get('gatoken', 'json');
  if (hit && hit.x > Date.now()) { mem = hit; return hit.t; }
  const k = JSON.parse(env.GA_KEY), now = Math.floor(Date.now() / 1000), part = o => b64(enc.encode(JSON.stringify(o)));
  const head = part({alg: 'RS256', typ: 'JWT', kid: k.private_key_id}) + '.' + part({iss: k.client_email,
    scope: 'https://www.googleapis.com/auth/analytics.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600});
  const der = Uint8Array.from(atob(k.private_key.replace(/-----[^-]+-----|\s/g, '')), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['sign']);
  const jwt = head + '.' + b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(head)));
  const r = await fetch('https://oauth2.googleapis.com/token', {method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + jwt});
  const j = await r.json();
  if (!j.access_token) throw new Error('Google token: ' + (j.error_description || j.error || r.status));
  mem = {t: j.access_token, x: Date.now() + (j.expires_in - 300) * 1000};
  await env.KV.put('gatoken', JSON.stringify(mem), {expirationTtl: 3600});
  return mem.t;
}
