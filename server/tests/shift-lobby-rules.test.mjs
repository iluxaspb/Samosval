import test from 'node:test';
import assert from 'node:assert/strict';
import {
  JOIN_STATES,
  canCloseShift,
  canDecideJoin,
  canRemoveShiftMember,
  canRequestJoin,
  canTransferShiftOwner,
  isBypassRole,
  isOverdueShift,
  joinStateFor,
  moscowDate,
} from '../src/shift-lobby-rules.mjs';

// Правила лобби и заявок (этап 1, 30.11.2026). Здесь только чистые функции,
// поэтому файл не требует базы: он фиксирует сами правила, на которые
// опираются команды заявок, закрытие смены и снятие участника.

test('состояние лобби: участник и обход важнее старой заявки', () => {
  assert.deepEqual([...JOIN_STATES].sort(), ['blocked', 'bypass', 'can-request', 'member', 'pending']);

  assert.equal(joinStateFor({ role: 'foreman', isMember: true }), 'member');
  // Даже отказ «на смену» не перекрывает фактическое участие.
  assert.equal(joinStateFor({
    role: 'foreman', isMember: true,
    request: { status: 'rejected', rejectScope: 'shift' },
  }), 'member');

  assert.equal(joinStateFor({ role: 'admin' }), 'bypass');
  assert.equal(joinStateFor({ role: 'senior_foreman' }), 'bypass');
  // Хозяин входит без заявки, даже если роль не в списке обхода.
  assert.equal(joinStateFor({ role: 'foreman', isOwner: true }), 'bypass');

  assert.equal(joinStateFor({ role: 'foreman', request: { status: 'pending' } }), 'pending');
  assert.equal(joinStateFor({
    role: 'foreman', request: { status: 'rejected', rejectScope: 'shift' },
  }), 'blocked');
  // Отказ «сейчас» и отзыв не закрывают вход: можно попроситься снова.
  assert.equal(joinStateFor({
    role: 'foreman', request: { status: 'rejected', rejectScope: 'now' },
  }), 'can-request');
  assert.equal(joinStateFor({ role: 'foreman', request: { status: 'withdrawn' } }), 'can-request');
  assert.equal(joinStateFor({ role: 'foreman' }), 'can-request');
  assert.equal(joinStateFor({ role: 'viewer' }), 'can-request');
});

test('закрывающаяся смена: участник остаётся, управляющие могут завершить закрытие', () => {
  // Решение владельца 01.12.2026: пока смена в `closing`, новый участник в неё
  // не войдёт. Список отдаёт `blocked`, и клиент не предлагает
  // «Присоединиться» на смену, куда сервер всё равно откажет.
  assert.equal(joinStateFor({ role: 'foreman', closing: true }), 'blocked');
  assert.equal(joinStateFor({ role: 'viewer', closing: true }), 'blocked');
  // Жалоба №92 (06.12.2026): администратор, старший прораб и хозяин смены
  // должны довести закрытие до конца — им смена остаётся доступной (`bypass`),
  // но заявку они всё равно подать не могут (`canRequestJoin` требует active).
  assert.equal(joinStateFor({ role: 'admin', closing: true }), 'bypass');
  assert.equal(joinStateFor({ role: 'senior_foreman', closing: true }), 'bypass');
  assert.equal(joinStateFor({ role: 'foreman', isOwner: true, closing: true }), 'bypass');
  assert.equal(canRequestJoin({ role: 'admin', state: 'bypass', shiftState: 'closing' }), false,
    'войти заявкой в закрывающуюся смену по-прежнему нельзя');
  // Участник уже внутри: он остаётся `member`, а `closing` говорит клиенту, что
  // смена закрывается.
  assert.equal(joinStateFor({ role: 'foreman', isMember: true, closing: true }), 'member');
  assert.equal(joinStateFor({
    role: 'foreman', isMember: true, closing: true,
    request: { status: 'pending' },
  }), 'member');
});

test('обход: администратор и старший прораб, наблюдатель не входит', () => {
  assert.equal(isBypassRole('admin'), true);
  assert.equal(isBypassRole('senior_foreman'), true);
  for (const role of ['foreman', 'master', 'lopater', 'viewer', undefined]) {
    assert.equal(isBypassRole(role), false);
  }
});

test('попроситься можно только в открытую смену и только из can-request', () => {
  assert.equal(canRequestJoin({ role: 'foreman', state: 'can-request', shiftState: 'active' }), true);
  assert.equal(canRequestJoin({ role: 'lopater', state: 'can-request', shiftState: 'active' }), true);
  assert.equal(canRequestJoin({ role: 'viewer', state: 'can-request', shiftState: 'active' }), true);

  // Закрытая/закрывающаяся смена заявок не принимает.
  assert.equal(canRequestJoin({ role: 'foreman', state: 'can-request', shiftState: 'closing' }), false);
  assert.equal(canRequestJoin({ role: 'foreman', state: 'can-request', shiftState: 'closed' }), false);
  // Уже участник / заявка ждёт / отказ на смену.
  assert.equal(canRequestJoin({ role: 'foreman', state: 'member', shiftState: 'active' }), false);
  assert.equal(canRequestJoin({ role: 'foreman', state: 'pending', shiftState: 'active' }), false);
  assert.equal(canRequestJoin({ role: 'foreman', state: 'blocked', shiftState: 'active' }), false);
  // Администратор и старший прораб входят без заявки.
  assert.equal(canRequestJoin({ role: 'admin', state: 'bypass', shiftState: 'active' }), false);
  assert.equal(canRequestJoin({ role: 'senior_foreman', state: 'bypass', shiftState: 'active' }), false);
});

test('решение по заявке: наблюдателя решает только администратор', () => {
  const base = { actorUid: 'u_owner', actorRole: 'foreman', shiftOwnerUid: 'u_owner' };

  assert.equal(canDecideJoin({ ...base, actorRole: 'admin', targetRole: 'viewer' }), true);
  // Хозяин смены, старший прораб и администратор решают обычные заявки.
  assert.equal(canDecideJoin({ ...base, targetRole: 'foreman' }), true);
  assert.equal(canDecideJoin({
    actorUid: 'u_senior', actorRole: 'senior_foreman', shiftOwnerUid: 'u_owner', targetRole: 'foreman',
  }), true);
  assert.equal(canDecideJoin({
    actorUid: 'u_admin', actorRole: 'admin', shiftOwnerUid: 'u_owner', targetRole: 'foreman',
  }), true);
  // Наблюдателя — только администратор, даже хозяину смены нельзя.
  assert.equal(canDecideJoin({ ...base, targetRole: 'viewer' }), false);
  assert.equal(canDecideJoin({
    actorUid: 'u_senior', actorRole: 'senior_foreman', shiftOwnerUid: 'u_owner', targetRole: 'viewer',
  }), false);
  // Обычный участник без права управления составом — нет.
  assert.equal(canDecideJoin({
    actorUid: 'u_other', actorRole: 'foreman', shiftOwnerUid: 'u_owner',
    targetRole: 'foreman', isMember: true, hasManageRight: false,
  }), false);
  // Участник с правом manage_shift_members — да.
  assert.equal(canDecideJoin({
    actorUid: 'u_other', actorRole: 'foreman', shiftOwnerUid: 'u_owner',
    targetRole: 'foreman', isMember: true, hasManageRight: true,
  }), true);
});

test('закрытие и снятие участника: хозяин, старший прораб, администратор', () => {
  for (const decide of [canCloseShift, canRemoveShiftMember]) {
    assert.equal(decide({ actorUid: 'u_owner', actorRole: 'foreman', shiftOwnerUid: 'u_owner' }), true);
    assert.equal(decide({ actorUid: 'u_senior', actorRole: 'senior_foreman', shiftOwnerUid: 'u_owner' }), true);
    assert.equal(decide({ actorUid: 'u_admin', actorRole: 'admin', shiftOwnerUid: 'u_owner' }), true);
    // Право матрицы close_shift не спасает: решает роль/хозяин, а не право.
    assert.equal(decide({ actorUid: 'u_other', actorRole: 'foreman', shiftOwnerUid: 'u_owner' }), false);
    assert.equal(decide({ actorUid: 'u_master', actorRole: 'master', shiftOwnerUid: 'u_owner' }), false);
    assert.equal(decide({ actorUid: 'u_viewer', actorRole: 'viewer', shiftOwnerUid: 'u_owner' }), false);
    assert.equal(decide({ actorUid: '', actorRole: 'foreman', shiftOwnerUid: 'u_owner' }), false);
  }
});

test('передача смены: только текущий хозяин и администратор', () => {
  assert.equal(canTransferShiftOwner({
    actorUid: 'u_owner', actorRole: 'foreman', shiftOwnerUid: 'u_owner',
  }), true);
  assert.equal(canTransferShiftOwner({
    actorUid: 'u_admin', actorRole: 'admin', shiftOwnerUid: 'u_owner',
  }), true);
  // Старший прораб передавать смену не может — это право хозяина.
  assert.equal(canTransferShiftOwner({
    actorUid: 'u_senior', actorRole: 'senior_foreman', shiftOwnerUid: 'u_owner',
  }), false);
  assert.equal(canTransferShiftOwner({
    actorUid: 'u_other', actorRole: 'foreman', shiftOwnerUid: 'u_owner',
  }), false);
});

test('просроченная смена: открыта, а рабочая дата прошла', () => {
  assert.equal(isOverdueShift({ state: 'active', workDate: '2026-11-29', today: '2026-11-30' }), true);
  assert.equal(isOverdueShift({ state: 'closing', workDate: '2026-11-29', today: '2026-11-30' }), true);
  // Сегодняшняя и будущая дата не просрочены.
  assert.equal(isOverdueShift({ state: 'active', workDate: '2026-11-30', today: '2026-11-30' }), false);
  assert.equal(isOverdueShift({ state: 'active', workDate: '2026-12-01', today: '2026-11-30' }), false);
  // Закрытая смена не бывает «просроченной».
  assert.equal(isOverdueShift({ state: 'closed', workDate: '2026-11-29', today: '2026-11-30' }), false);
  assert.equal(isOverdueShift({ state: 'historical', workDate: '2026-11-29', today: '2026-11-30' }), false);
  // Некорректные входы — не повод считать смену просроченной.
  assert.equal(isOverdueShift({ state: 'active', workDate: '29.11.2026', today: '2026-11-30' }), false);
  assert.equal(isOverdueShift({ state: 'active', workDate: null, today: '2026-11-30' }), false);
  assert.equal(isOverdueShift({}), false);
});

test('рабочая дата Москвы в формате YYYY-MM-DD', () => {
  // 2026-11-30T23:30:00Z — в Москве уже 1 декабря.
  assert.equal(moscowDate(Date.parse('2026-11-30T23:30:00.000Z')), '2026-12-01');
  assert.equal(moscowDate(Date.parse('2026-11-30T20:59:59.000Z')), '2026-11-30');
  assert.match(moscowDate(), /^\d{4}-\d{2}-\d{2}$/);
});
