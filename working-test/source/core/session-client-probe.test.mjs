// Жалоба №85 (06.12.2026): после возврата из фона приложение объявляло
// «нет связи», хотя сервер был доступен: probe() получал 401 на отозванный
// токен и сдавался. Теперь probe делает ровно один повтор с принудительным
// продлением сеанса, а второй 401 отдаёт как окончательный отказ без шторма.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createNasClient } from '../../synology/session-client.mjs';

const envelope = { format: 'samosval-session', version: 1, source: 'ubuntu', workspaceId: 'main_workspace' };
const session = {
  ...envelope,
  identityReady: true,
  profile: { uid: 'one', role: 'admin', status: 'active', deleted: false },
  permissions: { tabs: ['line'], actions: [] },
};
const reply = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: name => (name === 'Content-Type' ? 'application/json; charset=utf-8' : null) },
  json: async () => body,
});

test('№85: probe на 401 повторяет запрос с принудительным продлением сеанса', async () => {
  const tokens = [];
  const owner = {
    uid: 'one',
    getIdToken: async force => { tokens.push(force); return 'token-' + force; },
  };
  let calls = 0;
  const client = createNasClient({
    getUser: () => owner,
    fetchImpl: async (_url, options) => {
      calls++;
      if (calls === 1) return reply({}, 401);
      assert.equal(options.headers.Authorization, 'Bearer token-true', 'повтор идёт с новым токеном');
      return reply(session);
    },
  });
  const data = await client.probe(5000);
  assert.equal(data.identityReady, true);
  assert.deepEqual(tokens, [false, true], 'ровно один повтор с force');
  assert.equal(calls, 2);
  client.stop();
});

test('№85: probe после второго 401 сдаётся без шторма повторов', async () => {
  let calls = 0;
  const owner = { uid: 'one', getIdToken: async () => 'token' };
  const client = createNasClient({
    getUser: () => owner,
    fetchImpl: async () => { calls++; return reply({}, 401); },
  });
  await assert.rejects(client.probe(5000), error => error.code === 'api-http-401' && error.retryable === false);
  assert.equal(calls, 2, 'два запроса, не больше');
  client.stop();
});
