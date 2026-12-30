// Game Pulse server: signs the owner in, reads GA4 as the ga4-reader service
// account and twice a day has an AI explain the removals of every game.
import {CFG} from './config.js';
import {login, readSession, makeSession, gaToken} from './auth.js';
import {collect} from './facts.js';
import {explain} from './ai.js';
import {mine, saveNote, deleteNote, setTier, Bad} from './mine.js';

// Changes of the owner's own notes and ratings; each answers with the whole fresh copy.
const MINE = {'mine/note': saveNote, 'mine/note/delete': deleteNote, 'mine/tier': setTier};
const DATA = 'https://analyticsdata.googleapis.com/v1beta/', ADMIN = 'https://analyticsadmin.googleapis.com/v1beta/';

function cors(req, env) {
  const o = req.headers.get('Origin') || '';
  return env.ORIGINS.split(',').includes(o) ? {'Access-Control-Allow-Origin': o, 'Vary': 'Origin', 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Expose-Headers': 'X-Session', 'Access-Control-Max-Age': '86400'} : {};
}

// Only what the page asks for: two kinds of report, the property list, a time zone.
export function gaUrl(method, path) {
  if (method === 'POST' && /^properties\/\d+:(runReport|runRealtimeReport)$/.test(path)) return DATA + path;
  if (method === 'GET' && path === 'accountSummaries') return ADMIN + path + '?pageSize=200';
  if (method === 'GET' && /^properties\/\d+$/.test(path)) return ADMIN + path;
  return null;
}

async function games(env) {
  const r = await fetch(gaUrl('GET', 'accountSummaries'), {headers: {Authorization: 'Bearer ' + await gaToken(env)}});
  if (!r.ok) throw new Error('GA4 HTTP ' + r.status);
  const names = Object.fromEntries(CFG.titles);
  return ((await r.json()).accountSummaries || []).flatMap(a => a.propertySummaries || []).map(p => { const id = p.property.split('/').pop(); return {id, name: names[id] || p.displayName}; });
}

async function report(env, id, name) {
  const token = await gaToken(env);
  const run = async body => {
    const r = await fetch(`${DATA}properties/${id}:runReport?prettyPrint=false&fields=dimensionHeaders/name,metricHeaders/name,rows`, {method: 'POST', headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const j = await r.json();
    if (!r.ok) throw new Error(`GA4 HTTP ${r.status}: ${j.error && j.error.message || ''}`.slice(0, 200));
    const h = [...(j.dimensionHeaders || []), ...(j.metricHeaders || [])].map(x => x.name);
    return (j.rows || []).map(x => Object.fromEntries([...(x.dimensionValues || []), ...(x.metricValues || [])].map((v, i) => [h[i], v.value])));
  };
  // cohorts need real dates, in the game's own time zone
  const pr = await fetch(gaUrl('GET', 'properties/' + id), {headers: {Authorization: 'Bearer ' + token}});
  if (!pr.ok) throw new Error('GA4 HTTP ' + pr.status);
  const today = new Date().toLocaleDateString('en-CA', {timeZone: (await pr.json()).timeZone || 'UTC'});
  const d = await collect(run, today), out = {id, at: Date.now(), days: d.days, installs: d.installs};
  if (d.few) out.few = true;
  else Object.assign(out, {rate: d.rate, prevRate: d.prevRate}, await explain(env, name, d));
  await env.KV.put('ai:' + id, JSON.stringify(out));
  return out;
}

// The texts are written twice a day, to be ready by 12:00 and 19:00 Kyiv time: each
// round starts an hour earlier and has two hours. Returns the round's start, or null
// outside of the rounds.
export function slot(ms) {
  const h = +new Intl.DateTimeFormat('en-GB', {timeZone: 'Europe/Kyiv', hour: '2-digit', hourCycle: 'h23'}).format(ms);
  const from = [11, 18].find(x => h === x || h === x + 1);
  return from === undefined ? null : Math.floor(ms / 3600e3) * 3600e3 - (h - from) * 3600e3;
}

// Does the game still need this round's text? A run can be cut off by the free plan's
// CPU limit, so a game gets two tries a round; the previous text stays until then.
export const due = (old, tried, start) => !(old && old.at >= start) && !(tried && tried.start === start && tried.n >= 2);

export default {
  async fetch(req, env) {
    const head = cors(req, env), url = new URL(req.url), path = url.pathname.slice(1);
    const json = (o, status = 200) => new Response(JSON.stringify(o), {status, headers: Object.assign({'Content-Type': 'application/json', 'Cache-Control': 'no-store'}, head)});
    if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: head});
    try {
      if (path === 'login' && req.method === 'POST') {
        const r = await login(env, String((await req.json()).token || ''));
        return json(r, r.error ? 403 : 200);
      }
      const s = await readSession(env, (req.headers.get('Authorization') || '').replace(/^Bearer /, ''));
      if (!s) return json({error: {message: 'Нужно войти'}}, 401);
      if (s.renew) head['X-Session'] = await makeSession(env, s.email);

      if (path.startsWith('ga/')) {
        const to = gaUrl(req.method, path.slice(3));
        if (!to) return json({error: {message: 'Такой запрос не разрешён'}}, 404);
        const r = await fetch(to, {method: req.method, headers: {Authorization: 'Bearer ' + await gaToken(env), 'Content-Type': 'application/json'},
          body: req.method === 'POST' ? await req.text() : undefined});
        // 401 means "sign in" to the page; here it would be the server's own key
        return new Response(r.body, {status: r.status === 401 ? 502 : r.status, headers: Object.assign({'Content-Type': 'application/json'}, head)});
      }
      if (path === 'ai' && req.method === 'GET') {
        const ids = (url.searchParams.get('ids') || '').split(',').filter(x => /^\d+$/.test(x)).slice(0, 40);
        return json((await Promise.all(ids.map(id => env.KV.get('ai:' + id, 'json')))).filter(Boolean));
      }
      const owner = s.email.toLowerCase();
      if (path === 'mine' && req.method === 'GET') return json(await mine(env, owner));
      if (Object.hasOwn(MINE, path) && req.method === 'POST') {
        try { await MINE[path](env, owner, await req.json()); }
        catch (e) { if (e instanceof Bad) return json({error: {message: e.message}}, 400); throw e; }
        return json(await mine(env, owner));
      }
      const m = path.match(/^ai\/(\d+)$/);
      if (m && req.method === 'POST') {
        const old = await env.KV.get('ai:' + m[1], 'json');
        if (old && Date.now() - old.at < 600e3) return json(old);   // at most once in 10 minutes
        const g = (await games(env)).find(x => x.id === m[1]);
        return g ? json(await report(env, g.id, g.name)) : json({error: {message: 'Нет такой игры'}}, 404);
      }
      return json({error: {message: 'Не найдено'}}, 404);
    } catch (e) { console.error(e); return json({error: {message: String(e.message || e)}}, 500); }
  },

  // One game per run: the first one without this round's text.
  async scheduled(event, env) {
    const start = slot(event.scheduledTime);
    if (start === null) return;
    for (const g of await games(env)) {
      const [old, tried] = await Promise.all([env.KV.get('ai:' + g.id, 'json'), env.KV.get('tries:' + g.id, 'json')]);
      if (!due(old, tried, start)) continue;
      await env.KV.put('tries:' + g.id, JSON.stringify({start, n: tried && tried.start === start ? tried.n + 1 : 1}), {expirationTtl: 2 * 86400});
      const r = await report(env, g.id, g.name);
      console.log(g.name, r.few ? 'мало данных' : r.by, r.error || '');
      return;
    }
  },
};
