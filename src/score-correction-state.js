// Both Admin dialogs must respect the same hold. Missing a response is different
// from a known rollback: only the latter can be resolved by a newer row in place.
const holds = new Map();
const key = target => `${target.kind}:${target.row.id}`;
export const uncertainWrite = 'This correction might have saved. Refresh the page and check this hole before trying again.';
const changed = 'This hole changed. Your edit was not saved.';
const refresh = `${changed} Refresh the scorecard before editing this hole.`;
const refusalCodes = new Set(['P0001', '22023', '22P02', '23502', '23503', '23505', '23514']);
export const refused = error => refusalCodes.has(error?.code) && typeof error.message === 'string' && error.message.trim() !== '';

export function holdUnconfirmed(target) {
  holds.set(key(target), { message: uncertainWrite });
}

export function correctionHold(target) {
  const hold = holds.get(key(target));
  if (target.kind === 'texas_scramble_hole') {
    const { revision } = target.row;
    if (!Number.isSafeInteger(revision) || revision < 1) return 'Refresh the page before editing this hole.';
    if (revision > hold?.staleRevision) return '';
  }
  return hold?.message ?? '';
}

// A stale read is not a way to unlock a rejected edit. After a success, accept
// the exact receipt or a later correction by another organizer, never an older one.
export function newerTexasHole(opened, row, receipt) {
  return Boolean(opened.squad_id && row?.id === opened.id && row.squad_id === opened.squad_id
    && row.hole_number === opened.hole_number && Number.isSafeInteger(row.revision) && row.revision > opened.revision
    && Number.isInteger(row.gross_score) && row.gross_score >= 1 && row.gross_score <= 30 && row.tee_shot_player_id
    && (!receipt || row.revision > receipt.revision || (row.revision === receipt.revision
      && row.gross_score === receipt.gross_score && row.tee_shot_player_id === receipt.tee_shot_player_id)));
}

export async function readAfterConflict(target, readLatest) {
  holds.set(key(target), { staleRevision: target.row.revision, message: refresh });
  try {
    const row = await readLatest(target);
    if (newerTexasHole(target.row, row) && target.players.some(player => player.id === row.tee_shot_player_id)) {
      return { row, message: `${changed} Check the updated score and tee shot. Close and reopen the hole to edit it.` };
    }
  } catch { /* The refused write stays refused even when the read is offline. */ }
  return { message: refresh };
}
