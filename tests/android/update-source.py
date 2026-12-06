#!/usr/bin/env python3
"""Проверка источника обновлений APK на своём сервере.

Оболочка APK качает обновления по `version.json` и `working-test/build-manifest.json`
и проверяет каждый файл по SHA-256. Значит с сервера должно быть доступно ровно
то, что перечислено в манифесте, с теми же байтами, а `version.json` — без кэша.

Проверяем:
  1) version.json отдаётся с запретом кэша и содержит build;
  2) build-manifest.json доступен и его build совпадает с version.json;
  3) каждый файл манифеста отдаётся с кодом 200 и совпадает по SHA-256;
  4) файл APK из поля `apk` доступен и совпадает по SHA-256.

Запуск: python3 tests/android/update-source.py [--host URL] [--map IP] [--limit N]

--map (по умолчанию 127.0.0.1) направляет запросы на наш сервер напрямую, минуя
выход в интернет через роутер: TLS-имя и сертификат остаются доменными, поэтому
проверка честная. Пустое значение — идти как обычный клиент через DNS и прокси.
"""
import argparse
import hashlib
import http.client
import json
import socket
import ssl
import sys
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor

DEFAULT_HOST = "https://samosval-test.iluxa.pro"


class MappedHTTPSConnection(http.client.HTTPSConnection):
    """Соединение на указанный IP, но с TLS-именем и Host домена."""

    def __init__(self, host: str, port: int, map_to: str):
        super().__init__(host, port, context=ssl.create_default_context())
        self._map_to = map_to

    def connect(self):  # noqa: D102 - переопределение стандартного метода
        sock = socket.create_connection((self._map_to, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def fetch(url: str, map_to: str = "", timeout: int = 120) -> tuple[int, bytes, dict]:
    parts = urllib.parse.urlsplit(url)
    host = parts.hostname or ""
    port = parts.port or (443 if parts.scheme == "https" else 80)
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    if map_to:
        conn = MappedHTTPSConnection(host, port, map_to)
    elif parts.scheme == "https":
        conn = http.client.HTTPSConnection(host, port, timeout=timeout,
                                           context=ssl.create_default_context())
    else:
        conn = http.client.HTTPConnection(host, port, timeout=timeout)
    conn.timeout = timeout
    try:
        conn.request("GET", path, headers={"User-Agent": "SamosvalTest-check",
                                          "Accept-Encoding": "identity"})
        resp = conn.getresponse()
        return resp.status, resp.read(), {k.lower(): v for k, v in resp.getheaders()}
    finally:
        conn.close()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default=DEFAULT_HOST)
    ap.add_argument("--map", default="127.0.0.1", help="IP сервера (пусто — как в DNS)")
    ap.add_argument("--limit", type=int, default=0, help="проверить только первые N файлов")
    ap.add_argument("--workers", type=int, default=8)
    args = ap.parse_args()
    host = args.host.rstrip("/")
    problems = []

    status, body, headers = fetch(f"{host}/version.json", args.map)
    version = json.loads(body)
    cache = headers.get("cache-control", "")
    print(json.dumps({"version.json": version, "cache-control": cache}, ensure_ascii=False))
    if status != 200:
        problems.append(f"version.json: HTTP {status}")
    if "no-cache" not in cache:
        problems.append(f"version.json кэшируется: Cache-Control={cache!r}")
    build = version.get("build", "")
    if not build:
        problems.append("version.json без build")

    status, body, _ = fetch(f"{host}/working-test/build-manifest.json", args.map)
    manifest = json.loads(body)
    if manifest.get("version") != build:
        problems.append(f"манифест {manifest.get('version')} != version.json {build}")

    assets = manifest.get("assets", [])
    if args.limit:
        assets = assets[: args.limit]

    def check(asset):
        url = f"{host}/{asset['url'].removeprefix('./')}"
        started = time.time()
        try:
            code, data, _ = fetch(url, args.map)
        except Exception as exc:
            return asset["url"], f"ошибка: {type(exc).__name__}: {exc}", time.time() - started
        got = hashlib.sha256(data).hexdigest()
        if code != 200:
            return asset["url"], f"HTTP {code}", time.time() - started
        if got != asset["sha256"]:
            return asset["url"], f"SHA-256 не совпал: {got}", time.time() - started
        return asset["url"], None, time.time() - started

    started = time.time()
    with ThreadPoolExecutor(args.workers) as pool:
        results = list(pool.map(check, assets))
    elapsed = time.time() - started

    bad = [(u, e) for u, e, _ in results if e]
    slow = sorted(((round(d, 1), u) for u, _, d in results), reverse=True)[:5]
    print(json.dumps({"assets": len(assets), "seconds": round(elapsed, 1),
                      "bad": len(bad), "slowest": slow}, ensure_ascii=False))
    problems += [f"{u}: {e}" for u, e in bad[:10]]

    apk = version.get("apk") or {}
    if not apk:
        problems.append("в version.json нет поля apk — оболочка не увидит обновлений")
    else:
        code, data, _ = fetch(f"{host}{apk['url']}", args.map)
        got = hashlib.sha256(data).hexdigest()
        print(json.dumps({"apk": apk["url"], "code": apk["code"], "bytes": len(data),
                          "sha_ok": got == apk["sha256"]}, ensure_ascii=False))
        if code != 200:
            problems.append(f"APK: HTTP {code}")
        if got != apk["sha256"]:
            problems.append(f"APK SHA-256 не совпал: {got}")

    if problems:
        print("\nПРОБЛЕМЫ:", *problems, sep="\n  ", file=sys.stderr)
        return 1
    print("\nOK: источник обновлений полный, файлы и APK совпадают по SHA-256")
    return 0


if __name__ == "__main__":
    sys.exit(main())
