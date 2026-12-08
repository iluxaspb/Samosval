import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname,join} from 'node:path';
import {createServer} from 'node:http';
import {
  configureHttpServer,
  CADDY_KEEPALIVE_MS,
  KEEP_ALIVE_TIMEOUT_MS,
  HEADERS_TIMEOUT_MS
} from '../src/http-timeouts.mjs';

// Жалоба №97 (07.12.2026): два POST /api/v2/presence/heartbeat получили 502,
// хотя обработчик был жив. Причина — гонка keep-alive: Node закрывал простой
// через 5 с, а Caddy ещё 2 минуты считал соединение живым и отправлял по нему
// POST, который прокси не повторяет. Тест стережёт согласование таймаутов.
test('http-timeouts: сервер закрывает простой позже прокси Caddy', () => {
  assert.ok(KEEP_ALIVE_TIMEOUT_MS > CADDY_KEEPALIVE_MS,
    `keepAliveTimeout ${KEEP_ALIVE_TIMEOUT_MS} мс должен быть больше keepalive Caddy ${CADDY_KEEPALIVE_MS} мс`);
  assert.ok(HEADERS_TIMEOUT_MS > KEEP_ALIVE_TIMEOUT_MS,
    'headersTimeout обязан быть больше keepAliveTimeout, иначе Node отвергает настройку');
});

test('http-timeouts: configureHttpServer выставляет таймауты на настоящем сервере', () => {
  const server = configureHttpServer(createServer(() => {}));
  try {
    assert.equal(server.keepAliveTimeout, KEEP_ALIVE_TIMEOUT_MS);
    assert.equal(server.headersTimeout, HEADERS_TIMEOUT_MS);
  } finally {
    server.close();
  }
});

test('http-timeouts: боевой сервер действительно проходит через configureHttpServer', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, '..', 'src', 'index.mjs'), 'utf8');
  assert.match(source, /configureHttpServer\(server\)/,
    'index.mjs обязан применить таймауты к созданному серверу');
});
