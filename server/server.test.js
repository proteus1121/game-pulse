import test from 'node:test';
import assert from 'node:assert/strict';
import {makeSession, readSession, login} from './src/auth.js';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker, {gaUrl, due, slot} from './src/index.js';
import {cut, cohortDays, collect} from './src/facts.js';
import {invented, parse, explain} from './src/ai.js';

const env = {SESSION_SECRET: 'k', ALLOWED_EMAILS: 'Me@x.com, b@x.com', GOOGLE_CLIENT_ID: 'cid', MODEL: 'm'};
const info = o => async () => new Response(JSON.stringify(o));

test('session: valid, tampered, expired, address removed, renewal', async () => {
  const s = await makeSession(env, 'me@x.com');
  assert.deepEqual(await readSession(env, s), {email: 'me@x.com', renew: false});
  assert.equal((await readSession(env, s, Date.now() + 100 * 864e5)).renew, true);
  assert.equal(await readSession(env, s, Date.now() + 181 * 864e5), null);
  assert.equal(await readSession(env, 'A' + s.slice(1)), null);
  assert.equal(await readSession(env, ''), null);
  assert.equal(await readSession({...env, SESSION_SECRET: 'z'}, s), null);
  assert.equal(await readSession({...env, ALLOWED_EMAILS: 'b@x.com'}, s), null);
});
// D1 on top of node's own SQLite, with the real schema
function d1() {
  const db = new DatabaseSync(':memory:'); db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  return {prepare: sql => ({bind: (...a) => ({all: async () => ({results: db.prepare(sql).all(...a)}), run: async () => ({meta: {changes: db.prepare(sql).run(...a).changes}})})})};
}
test('notes and ratings: add, change, delete, only your own', async () => {
  const e = {...env, ORIGINS: 'http://p', DB: d1()}, me = await makeSession(e, 'Me@x.com'), other = await makeSession(e, 'b@x.com');
  const ask = async (s, path, body) => { const r = await worker.fetch(new Request('http://w/' + path, {method: body ? 'POST' : 'GET', headers: {Authorization: 'Bearer ' + s}, body: body && JSON.stringify(body)}), e); return [r.status, await r.json()]; };
  assert.equal((await ask('', 'mine'))[0], 401);
  assert.deepEqual(await ask(me, 'mine'), [200, {notes: [], tiers: {}}]);
  const [, a] = await ask(me, 'mine/note', {game: '1', text: ' hi ', remind: '2027-01-05'}), n = a.notes[0];
  assert.deepEqual([n.game, n.text, n.remind], ['1', 'hi', '2027-01-05']); assert.ok(Math.abs(Date.now() - n.created) < 5e3);
  const [, b] = await ask(me, 'mine/note', {id: n.id, game: '1', text: 'new', remind: ''});
  assert.deepEqual(b.notes, [{...n, text: 'new', remind: null}]);   // the creation date stays
  assert.deepEqual((await ask(other, 'mine'))[1].notes, []);
  assert.equal((await ask(other, 'mine/note', {id: n.id, game: '1', text: 'x'}))[0], 400);
  await ask(other, 'mine/note/delete', {id: n.id});
  assert.equal((await ask(me, 'mine'))[1].notes.length, 1);
  for (const x of [{game: 'x', text: 'a'}, {game: '1', text: ' '}, {game: '1', text: 'a', remind: '2027-02-30'}, {game: '1', text: 'a'.repeat(4001)}]) assert.equal((await ask(me, 'mine/note', x))[0], 400);
  assert.deepEqual((await ask(me, 'mine/note/delete', {id: n.id}))[1].notes, []);
  await ask(me, 'mine/tier', {game: '1', tier: 'S'});
  assert.deepEqual((await ask(me, 'mine/tier', {game: '1', tier: 'B'}))[1].tiers, {1: 'B'});
  assert.equal((await ask(me, 'mine/tier', {game: '1', tier: 'E'}))[0], 400);
  assert.deepEqual((await ask(me, 'mine/tier', {game: '1', tier: null}))[1].tiers, {});
});
test('login: only our client id, only allowed and verified addresses', async () => {
  const ok = {aud: 'cid', email: 'me@x.com', email_verified: 'true'};
  assert.ok((await login(env, 't', info(ok))).session);
  assert.ok((await login(env, 't', info({...ok, aud: 'other'}))).error);
  assert.ok((await login(env, 't', info({...ok, email: 'evil@x.com'}))).error);
  assert.ok((await login(env, 't', info({...ok, email_verified: 'false'}))).error);
});
test('GA4 proxy lets only reports through', () => {
  assert.ok(gaUrl('POST', 'properties/1:runReport')); assert.ok(gaUrl('GET', 'properties/1'));
  for (const [m, p] of [['POST', 'properties/1'], ['GET', 'properties/1:runReport'], ['POST', 'properties/1:batchRunReports'], ['GET', 'properties/1/../accounts'], ['DELETE', 'properties/1']]) assert.equal(gaUrl(m, p), null);
});
test('scheduled run: once a round, two tries at most', () => {
  assert.equal(due(null, null, 100), true); assert.equal(due({at: 50}, {start: 0, n: 2}, 100), true);
  assert.equal(due({at: 120}, null, 100), false);
  assert.equal(due({at: 50}, {start: 100, n: 1}, 100), true); assert.equal(due({at: 50}, {start: 100, n: 2}, 100), false);
});
test('rounds: 11-13 and 18-20 Kyiv time, summer and winter', () => {
  const at = s => Date.parse(s + 'Z');
  for (const [t, start] of [['2026-12-24T09:00', '2026-12-24T09:00'], ['2026-12-24T10:55', '2026-12-24T09:00'], ['2026-12-24T16:05', '2026-12-24T16:00'],
    ['2026-07-01T08:00', '2026-07-01T08:00'], ['2026-07-01T16:55', '2026-07-01T15:00']]) assert.equal(slot(at(t)), at(start), t);
  for (const t of ['2026-12-24T08:55', '2026-12-24T15:55', '2026-07-01T10:00', '2026-07-01T17:00']) assert.equal(slot(at(t)), null, t);
});
test('cut: significant differences only', () => {
  const row = (v, e, n) => ({appVersion: v, eventName: e, totalUsers: String(n)});
  const c = cut([row('1', 'first_open', 1000), row('1', 'app_remove', 700), row('2', 'first_open', 1000), row('2', 'app_remove', 300), row('3', 'first_open', 40), row('3', 'app_remove', 22), row('(other)', 'first_open', 9)], 'appVersion');
  assert.deepEqual(c.map(o => [o.raw, o.sure]), [['1', true], ['2', true], ['3', false]]);
});
test('AI text: invented numbers are caught, then the plain text is used', async () => {
  const facts = {a: '69% из 2198', v: '0.15.2'};
  assert.deepEqual(invented({s: 'Версия 0.15.2: 69% из 2 198'}, facts), []);
  assert.deepEqual(invented({s: '70% и 0.15.3'}, facts), ['70%', '70', '0.15.3']);
  assert.deepEqual(invented({s: 'на 6% больше'}, {a: '67%', b: '61%', c: 6}), ['6%']);
  const d = {facts, rate: .69, prevRate: null, odd: []}, good = {summary: 'Удаляют 69%', why: [{text: 'x', sure: 'средняя'}]};
  let n = 0; const run = answers => ({...env, AI: {run: async () => ({response: answers[n++]})}});
  assert.equal((await explain(run(['{"summary":"80%","why":[{"text":"x"}]}', '```json\n' + JSON.stringify(good) + '\n```']), 'g', d)).by, 'ai');
  n = 0; const r = await explain(run(['bad', '{"summary":"80%","why":[{"text":"x"}]}']), 'g', d);
  assert.equal(r.by, 'rules'); assert.match(r.summary, /69%/);
  assert.equal(parse({choices: [{message: {content: JSON.stringify(good)}}]}).why[0].sure, 'средняя');
});
test('last day: yesterday, removed the same day, against the week before', async () => {
  assert.deepEqual(cohortDays('2026-12-24', 1), {cur: {startDate: '2026-12-23', endDate: '2026-12-23'}, prev: {startDate: '2026-12-16', endDate: '2026-12-22'}});
  const answer = inst => async b => (b.cohortSpec && b.dimensions.length === 3 ? [['cur', 'first_open', inst], ['cur', 'app_remove', inst / 2], ['cur', 'app_remove', 7, '0001'], ['prev', 'first_open', 1000], ['prev', 'app_remove', 400]] : [])
    .map(([cohort, eventName, n, day = '0000']) => ({cohort, cohortNthDay: day, eventName, totalUsers: String(n)}));
  const d = await collect(answer(200), '2026-12-24');
  assert.deepEqual([d.days, d.rate, d.prevRate], [1, .5, .4]);
  assert.equal((await collect(answer(60), '2026-12-24')).days, 7);   // too few for one day
  assert.equal((await collect(answer(10), '2026-12-24')).few, true);
});
test('removals: only those who installed on the same days, both days over', async () => {
  const r = cohortDays('2026-12-24', 7);
  assert.deepEqual(r, {cur: {startDate: '2026-12-16', endDate: '2026-12-22'}, prev: {startDate: '2026-12-09', endDate: '2026-12-15'}});
  const bodies = [], row = (cohort, d, e, n) => ({cohort, cohortNthDay: d, eventName: e, totalUsers: String(n)});
  const d = await collect(async b => {
    bodies.push(b);
    return b.cohortSpec && b.dimensions.length === 3 ? [row('cur', '0000', 'first_open', b.cohortSpec.cohorts[0].dateRange.startDate === '2026-12-23' ? 50 : 1514), row('cur', '0000', 'app_remove', 640), row('cur', '0001', 'app_remove', 100),
      row('prev', '0000', 'first_open', 1073), row('prev', '0000', 'app_remove', 460), row('prev', '0001', 'app_remove', 76)] : [];
  }, '2026-12-24');
  assert.equal(Math.round(d.rate * 1000), 489); assert.equal(Math.round(d.prevRate * 1000), 500);
  assert.ok(bodies.every(b => !b.cohortSpec !== !b.dateRanges));   // GA4 refuses both together
});
