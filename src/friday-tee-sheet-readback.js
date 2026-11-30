import { matchesReview } from './friday-tee-sheet-model.js?v=cup-rules-2027-1';

// The saved sheet and any received receipt were validated by readSheet for this edition.
export function verifiedAttempt(sheet,attempt) {
  const expected=s=>s && s.id===attempt.requestId && s.draft_version===attempt.version && matchesReview(s,attempt.payload);
  if (!expected(sheet)) return false;
  if (!attempt.receipt) return !attempt.receivedReply; // No reply: independent GET proved this exact request.
  return expected(attempt.receipt) && attempt.receipt.groups.every((g,i)=>g.card_id===sheet.groups[i].card_id);
}
