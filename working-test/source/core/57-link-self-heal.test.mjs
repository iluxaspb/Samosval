import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Жалоба №97 (07.12.2026): после обновления APK приложение навсегда осталось
// «Работа локально», хотя запросы к серверу проходили (в журнале Caddy —
// 200/304 каждые 5 секунд). Причина: navigator.onLine === false в WebView
// считался приговором, и все пути восстановления связи были закрыты им же.
//
// Проверяем исходники, которые уходят в сборку: подсказка браузера больше не
// запрещает проверку связи, а у приложения есть собственный цикл самолечения.

const read = name => readFileSync(fileURLToPath(new URL('./' + name, import.meta.url)), 'utf8');
const runtime = read('21-nas-runtime.js');
const formatting = read('03-formatting.js');
const replay = read('16-offline-replay.js');
const lineUi = read('18-line-ui.js');
const feed = read('49-change-feed.js');

test('№97: плашка «Работа локально» не включается по одной подсказке браузера', () => {
  assert.match(formatting, /function linkHintOffline\(\)/, 'нет общего правила доверия к подсказке');
  assert.match(formatting, /showOffline\s*=\s*offlineServerUnreachable\s*\|\|[\s\S]{0,80}?linkHintOffline\(\)/,
    'баннер всё ещё верит navigator.onLine напрямую');
  assert.doesNotMatch(formatting, /offlineServerUnreachable\s*\|\|\s*!navigator\.onLine/,
    'осталась вера в «нет сети» без проверки');
});

test('№97: подсказка браузера не закрывает пробуждение и проверку связи', () => {
  assert.doesNotMatch(runtime, /if\(typeof navigator!=='undefined'&&!navigator\.onLine\)return;/,
    'пробуждение по-прежнему выходит из-за подсказки браузера');
  assert.doesNotMatch(runtime, /if\(typeof navigator!=='undefined'&&navigator\.onLine===false\)return;/,
    'проверка связи по-прежнему выходит из-за подсказки браузера');
  const screen = runtime.match(/function nasScreenActive\(\)\{([^}]*)\}/);
  assert.ok(screen, 'нет функции nasScreenActive');
  assert.match(screen[1], /linkHintOffline\(\)/, 'активность экрана всё ещё зависит от подсказки напрямую');
});

test('№97: у приложения есть свой цикл самолечения связи', () => {
  assert.match(runtime, /nasLinkTimer=null/, 'нет таймера самолечения');
  const heal = runtime.match(/nasLinkTimer=typeof setInterval==='function'\?setInterval\(([\s\S]*?)\},30000\)/);
  assert.ok(heal, 'нет проверки связи раз в 30 секунд');
  assert.match(heal[1], /linkHintOffline\(\)/, 'цикл не смотрит на подсказку браузера');
  assert.match(heal[1], /nasNetworkWake\(epoch,client,\{force:true\}\)/, 'цикл не проверяет связь запросом');
  assert.match(runtime, /if\(nasLinkTimer&&typeof clearInterval==='function'\)/, 'таймер не снимается при остановке');
});

test('№97: человек, коснувшийся экрана, считается смотрящим на приложение', () => {
  const visible = runtime.match(/function nasScreenVisible\(\)\{([\s\S]*?)\n  \}/);
  assert.ok(visible, 'нет проверки «приложение на экране»');
  assert.match(visible[1], /nasUserSeenAt/, 'не учитывается недавнее касание');
  assert.match(runtime, /addEventListener\('pointerdown',nasUserSeen/, 'касание экрана не отмечается');
});

test('№97: очередь действий уходит на сервер, а не ждёт подсказки браузера', () => {
  assert.doesNotMatch(replay, /!navigator\.onLine/, 'повтор очереди всё ещё закрыт подсказкой браузера');
  assert.doesNotMatch(runtime, /!navigator\.onLine\|/, 'повтор очереди NAS всё ещё закрыт подсказкой браузера');
  assert.match(replay, /linkHintOffline\(\)/, 'повтор очереди не использует общее правило');
});

test('№97: кнопка действия не отвечает «Нет сети», когда сервер отвечает', () => {
  assert.doesNotMatch(lineUi, /if \(!navigator\.onLine\) \{ showToastEl\(`📴 Нет сети`, true\); return; \}/,
    'действие по-прежнему отказывает по подсказке браузера');
});

test('№97: застрявшая «вкладка скрыта» не мешает быстрой проверке и потоку', () => {
  assert.doesNotMatch(runtime, /if\(typeof document!=='undefined'&&document\.hidden\)return;/,
    'быстрая проверка связи всё ещё выходит из-за «вкладка скрыта»');
  assert.match(runtime, /function nasFastLinkCheck\([\s\S]{0,400}?nasScreenVisible\(\)/,
    'быстрая проверка не учитывает недавнее касание экрана');
  assert.doesNotMatch(feed, /document\.visibilityState!=='visible'/,
    'поток не поднимается из-за застрявшей видимости');
  assert.match(feed, /if\(typeof nasScreenVisible==='function'&&!nasScreenVisible\(\)\)return false;/,
    'поток всё ещё верит застрявшей видимости напрямую');
});

test('№97: живой поток изменений запускается и при застрявшей подсказке', () => {
  assert.match(feed, /function nasFeedStart\(\)/, 'нет функции запуска потока');
  assert.doesNotMatch(feed, /if\(typeof navigator!=='undefined'&&navigator\.onLine===false\)return false;/,
    'поток не поднимается из-за подсказки браузера');
});
