import { hasShiftOwnerColumns } from './shift-owner-columns.mjs';

// A full, consistent snapshot for the TEST line. Never use client-supplied roles.
export async function readLineSnapshot(pool, uid, workspaceId = process.env.WORKSPACE_ID || 'main_workspace') {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const profile = (await client.query(
      'SELECT display_name, role, status FROM app_users WHERE uid=$1', [uid]
    )).rows[0];
    if (!profile || profile.status !== 'active') {
      throw Object.assign(new Error('forbidden'), { status: 403 });
    }
    if (profile.role !== 'admin') {
      const permission = (await client.query(
        "SELECT allowed FROM role_permissions WHERE role=$1 AND action='tab_line'", [profile.role]
      )).rows[0];
      if (permission?.allowed !== true) throw Object.assign(new Error('forbidden'), { status: 403 });
    }
    // Восстановленные для правок смены не участвуют в выборе основной линии:
    // линия — одна, restored-смены существуют параллельно и возвращаются отдельно.
    const shifts = (await client.query(
      "SELECT shift_id, is_active, payload FROM shifts WHERE workspace_id=$1 AND (is_active=true OR payload->>'closing'='true') AND payload->>'restored' IS DISTINCT FROM 'true' ORDER BY shift_id LIMIT 2",
      [workspaceId]
    )).rows;
    // Never guess which shift owns the line if the imported data is inconsistent.
    if (shifts.length > 1) throw Object.assign(new Error('multiple-active-shifts'), { status: 409 });
    const shift = shifts[0];
    const restoredShifts = [];
    for (const row of (await client.query(
      "SELECT shift_id, is_active, payload FROM shifts WHERE workspace_id=$1 AND (is_active=true OR payload->>'closing'='true') AND payload->>'restored'='true' ORDER BY shift_id",
      [workspaceId]
    )).rows) {
      const logs = (await client.query(
        'SELECT log_id, truck_id, payload FROM line_logs WHERE workspace_id=$1 AND shift_id=$2 ORDER BY log_id',
        [workspaceId, row.shift_id]
      )).rows.map(r => ({ ...r.payload, id: r.log_id, truckId: r.truck_id, shiftId: row.shift_id }));
      restoredShifts.push({ shift: { ...row.payload, id: row.shift_id, isActive: row.is_active }, logs });
    }
    const trucks = (await client.query(
      "SELECT truck_id, payload FROM line_trucks WHERE workspace_id=$1 AND payload->>'deleted' IS DISTINCT FROM 'true' ORDER BY truck_id", [workspaceId]
    )).rows.map(row => ({ ...row.payload, id: row.truck_id }));
    let statuses = [], logs = [];
    if (shift) {
      statuses = (await client.query(
        'SELECT truck_id, payload FROM line_truck_statuses WHERE workspace_id=$1 AND shift_id=$2 ORDER BY truck_id',
        [workspaceId, shift.shift_id]
      )).rows.map(row => ({ ...row.payload, id: row.truck_id, shiftId: shift.shift_id }));
      logs = (await client.query(
        'SELECT log_id, truck_id, payload FROM line_logs WHERE workspace_id=$1 AND shift_id=$2 ORDER BY log_id',
        [workspaceId, shift.shift_id]
      )).rows.map(row => ({ ...row.payload, id: row.log_id, truckId: row.truck_id, shiftId: shift.shift_id }));
    }
    const workspace = (await client.query('SELECT cycle_minutes FROM workspaces WHERE id=$1', [workspaceId])).rows[0];
    if (!workspace) throw Object.assign(new Error('workspace-not-ready'), { status: 409 });
    // Хозяин смены (решение владельца 01.12.2026). Колонки появились в 035,
    // поэтому спрашиваем схему: на старой базе остаётся автор смены из payload.
    // Без этого клиент не смог бы отличить своего хозяина от чужого и включил бы
    // расширенные права не в той смене.
    let owner = null;
    if (shift && await hasShiftOwnerColumns(client)) {
      const row = (await client.query(
        'SELECT owner_uid, owner_name_snapshot FROM shifts WHERE workspace_id=$1 AND shift_id=$2',
        [workspaceId, shift.shift_id],
      )).rows[0];
      if (row && typeof row.owner_uid === 'string' && row.owner_uid) {
        owner = { ownerUid: row.owner_uid, ownerName: row.owner_name_snapshot || null };
      }
    }
    await client.query('COMMIT');
    return {
      format: 'samosval-line-snapshot', version: 1, workspaceId,
      source: 'ubuntu',
      shift: shift ? { ...shift.payload, id: shift.shift_id, isActive: shift.is_active, ...(owner || {}) } : null,
      restoredShifts, trucks, statuses, logs, cycleMinutes: workspace.cycle_minutes
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
