// Таймауты HTTP-сервера согласованы с обратным прокси Caddy.
//
// Caddy держит простаивающее соединение к апстриму 2 минуты (transport http,
// keepalive по умолчанию). Node по умолчанию закрывает простой через 5 секунд.
// Пока прокси считает сокет живым, а сервер его уже закрыл, Caddy берёт мёртвое
// соединение и отдаёт 502. GET прокси повторяет сам, а POST — нет: 07.12.2026
// так пропали два POST /api/v2/presence/heartbeat (жалоба №97).
//
// Поэтому сервер закрывает простой ПОЗЖЕ прокси, а headersTimeout держим чуть
// больше keepAliveTimeout, как требует Node.
export const CADDY_KEEPALIVE_MS = 120000;
export const KEEP_ALIVE_TIMEOUT_MS = 125000;
export const HEADERS_TIMEOUT_MS = 126000;

export function configureHttpServer(server) {
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  return server;
}
