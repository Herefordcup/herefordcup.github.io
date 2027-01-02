import { correctionHold, holdUnconfirmed, newerTexasHole, readAfterConflict, refused, uncertainWrite } from './score-correction-state.js?v=cup-scoring-1';
import { validateSegments } from './formats.js?v=cup-rules-2027-1';
import { createCupPlanTee, individualCupNines, newCupPlanEntryError } from './cup-side-plan.js?v=cup-play-1';
import { createLegacyRoundSetup } from './cup-legacy-setup.js?v=cup-play-1';
import { bindCupNine, cupNineError, cupPlanApplies, cupPlanHelp, newCupNine, singleNineBounds } from './match-planning.js?v=cup-rules-2027-1';
import { onFileHandicap } from './profile-handicap.js?v=weekend-flow-1';
import { installCompetitionTools, readCompetitionPlayers, readCompetitionSummary } from './competition-hub.js?v=draft-handoff-1';
import { readWeekendTarget, checkWeekendTarget, openWeekendTarget, verifyRetainedTarget, verifyNativeTarget, pinAdminData, adminCompetitionRoutes, unavailable } from './weekend-admin-target.js?v=skills-result-1';
import { selectActiveTournament } from './member.js?v=member-role-1';
import { createTournamentActivation } from './admin-activation.js?v=cup-weekend-2';
import { isFirstVenueOnly, scrambleLocalStart, scrambleLockReason } from './texas-scramble-planner.js?v=cup-play-1';
import { isCup2027, allowedCupTee, hasTexasRating, isCupFriday } from './cup-2027-rules.js?v=cup-rules-2027-1';
import { applyMemberCardVisibility, createMutationGate, easternDateTimeInput, easternDateTimeToIso, filterActiveMemberships, isEditionOrganizer, isPublishedArchive, moveFocusFromFilteredCard, optionalNumber, renameMatchPlanPayload, segmentPlayerFromMembership, segmentPlayerOptions, tournamentCompletionReadiness, tournamentTeamLabel } from './admin-helpers.js?v=competition-2027-1';
import { summarizeLegacyLedger } from './legacy-ledger.js?v=legacy-ledger-2';
import { deriveSegmentResult, matchStrokeRule } from './match-results.js?v=cup-rules-2027-1';
import { formatMatchStatus } from './scoring.js';
import { createScorecardList, readScorecardRounds, sameSubmittedHole } from './admin-scorecard.js?v=cup-scoring-1';
import { createCorrectionEditor, isSharedSegment, renderTeamCorrectionAudits, submittedEntries, teamValue } from './team-correction-editor.js?v=cup-scoring-1';
import {
  completeTournamentArchive,
  correctHoleScore,
  correctTeamScoreEntry,
  denyTournamentMembership,
  deleteTournamentMembership,
  deleteLegacyPhoto,
  deleteLegacyResult,
  getCurrentSession,
  getSupabase,
  generateMatchCommentary,
  finalizeMatchResults,
  loadAdminData,
  loadCorrectionMatch,
  loadTournamentMatchPlans,
  loadMatchResultAudits,
  loadTeamCorrectionAudits,
  loadMembershipRosterData,
  loadPlayerData,
  saveCommentarySettings,
  saveCourseWithTee,
  saveLegacyEdition,
  saveLegacyResult,
  saveMatchPlan,
  saveTexasScramblePlan,
  setCupTexasVenue,
  saveTournamentRule,
  setTournamentMemberHandicap,
  setTournamentMemberRole,
  setTournamentMemberTeam,
  setTournamentMembershipStatus,
  uploadLegacyPhoto,
  updateCommentaryStatus,
  updateCommentaryText,
} from './supabase.js?v=cup-scoring-1';

const courseForm = document.querySelector('#courseForm');
const holesContainer = document.querySelector('#adminHoles');
const courseMessage = document.querySelector('#adminMessage');
const matchPlanForm = document.querySelector('#matchPlanForm');
const matchPlanExisting = document.querySelector('#matchPlanExisting');
const matchPlanState = document.querySelector('#matchPlanState');
const matchPlanSubmit = matchPlanForm.querySelector('button[type="submit"]');
const matchPlanMessage = document.querySelector('#matchPlanMessage');
const segmentRows = document.querySelector('#segmentRows');
const segmentTemplate = document.querySelector('#segmentTemplate');
const cupPlanTee = createCupPlanTee(matchPlanForm, getSupabase);
const legacyRoundSetup = createLegacyRoundSetup(document.querySelector('#legacyRoundSetup'), { getClient:getSupabase, getSession:getCurrentSession,
  context: () => editingMatch && !matchPlanSaving && !sideSetupRequested && !structureEdited && !matchPlanReadOnlyReason()
    && matchPlanExisting.value === editingMatch.id && openedPlanEdition?.id === activeTournamentId() && editingMatch.tournament_id === activeTournamentId()
    ? {actor:session.user.id, tournament:planTournament(), match:editingMatch, memberships:adminData.memberships,
       course:adminData.courses.find(c => c.id === editingMatch.course_id)} : null });
const texasScrambleForm = document.querySelector('#texasScrambleForm');
const texasScrambleTournament = document.querySelector('#texasScrambleTournament');
const texasScrambleSavedSession = document.querySelector('#texasScrambleSavedSession');
const texasScrambleCourse = document.querySelector('#texasScrambleCourse');
const texasScrambleTee = document.querySelector('#texasScrambleTee');
const texasScrambleSquads = document.querySelector('#texasScrambleSquads');
const texasScrambleMessage = document.querySelector('#texasScrambleMessage');
const ruleForm = document.querySelector('#ruleForm');
const ruleExisting = document.querySelector('#ruleExisting');
const ruleSortOrder = document.querySelector('#ruleSortOrder');
const rulePublishedList = document.querySelector('#rulePublishedList');
const commentarySettingsForm = document.querySelector('#commentarySettingsForm');
const commentaryTournament = document.querySelector('#commentaryTournament');
const scoreCorrectionForm = document.querySelector('#scoreCorrectionForm');
const correctionEditor = createCorrectionEditor(scoreCorrectionForm);
const correctionRound = document.querySelector('#correctionRound');
const scoreCorrectionDialog = document.querySelector('#scoreCorrectionDialog');
const openScoreCorrection = document.querySelector('#openScoreCorrection');
const resultFinalizationForm = document.querySelector('#resultFinalizationForm');
const resultMatch = document.querySelector('#resultMatch');
const resultSegmentRows = document.querySelector('#resultSegmentRows');
const resultAuditHistory = document.querySelector('#resultTransitions');
const teamCorrectionHistory = document.querySelector('#teamCorrectionHistory');
const scorecardHistory = document.querySelector('#scorecardHistory');
const scorecardMore = document.querySelector('#scorecardMore');
const resultMessage = document.querySelector('#resultMessage');
const scorecardList = createScorecardList(document.querySelector('#scorecardCard'), document.querySelector('#scorecardCaption'), document.querySelector('#scorecardHoles'),
  (target, trigger) => openSelectedHole(target, trigger));
const tournamentCompletionForm = document.querySelector('#tournamentCompletionForm');
const completionTournament = document.querySelector('#completionTournament');
const completionReadiness = document.querySelector('#completionReadiness');
const completionConfirmation = document.querySelector('#completionConfirmation');
const adminContent = document.querySelector('#adminContent');
const membershipMessage = document.querySelector('#membershipMessage');
const membershipManagement = document.querySelector('#membershipManagement');
const refreshMembershipsButton = document.querySelector('#refreshMemberships');
const activeMemberCount = document.querySelector('#activeMemberCount');
const activeMemberSearch = document.querySelector('#activeMemberSearch');
const activeMemberTeamFilter = document.querySelector('#activeMemberTeamFilter');
const activeMemberRoleFilter = document.querySelector('#activeMemberRoleFilter');
const activeMemberFilterEmpty = document.querySelector('#activeMemberFilterEmpty');
const legacyEditionForm = document.querySelector('#legacyEditionForm');
const legacyEditionSelect = document.querySelector('#legacyEditionSelect');
const legacyResultForm = document.querySelector('#legacyResultForm');
const legacyPhotoForm = document.querySelector('#legacyPhotoForm');
const legacyTabs = [...document.querySelectorAll('[data-legacy-tab]')];
const legacyPanels = [...document.querySelectorAll('[data-legacy-panel]')];
const membershipMutationGate = createMutationGate(membershipManagement);
const defaultPars = [4, 4, 3, 5, 4, 4, 3, 5, 4, 4, 4, 3, 5, 4, 4, 3, 5, 4];

let session;
let adminData;
let editingMatch = null;
let sideSetupRequested = false;
let openedPlanEdition;
let planDirty = false;
let structureEdited = false;
let nameOnlyAtOpen = false;
let matchPlanSaving = false;
let matchPlanNeedsReload = false;
const savedAssignments = new WeakMap();
const savedSegments = new WeakMap();
let membershipRosterRefreshPromise;
let correctionDialogTrigger;
let correctionOpenRequest = 0;
let teamHistoryRequest = 0;
let resultHistoryRequest = 0;
let scorecardView;
let openedHole;
let pendingHole;
const correctionReceipts = new WeakMap();
let holeEditor;
let openingHole = false;
const finalizingMatches = new Set();
let savingCorrection = false;
let globalAdministrator = false;
let linkedEditionId = null;
let pinnedEdition = null;
let completionEdition = null;
let scorecardEdition = null;
const resultDrafts = new Map();
const unverifiedScorecards = new Set();

function setMessage(target, text, isError = false) {
  target.textContent = text;
  target.style.color = isError ? '#9b1730' : '';
}

for (let hole = 1; hole <= 18; hole += 1) {
  const row = document.createElement('div');
  row.className = 'admin-hole';
  row.innerHTML = `<strong>${hole}</strong><label>Par<input name="hole-${hole}-par" type="number" min="3" max="6" value="${defaultPars[hole - 1]}" required></label><label>SI<input name="hole-${hole}-si" type="number" min="1" max="18" value="${hole}" required></label><label>Yards<input name="hole-${hole}-yards" type="number" min="50" max="750"></label>`;
  holesContainer.append(row);
}

function activeTournamentId() {
  return document.querySelector('#matchTournament').value;
}

function membersForTournament(tournamentId) {
  return adminData.memberships.filter(membership => membership.tournament_id === tournamentId && membership.status === 'active');
}

function populateSegmentPlayerSelect(playerSelect, selectedUserId = playerSelect.value) {
  const state = segmentPlayerOptions(membersForTournament(activeTournamentId()), selectedUserId);
  playerSelect.replaceChildren(...state.options.map(({ value, label, disabled }) => {
    const option = new Option(label, value);
    option.disabled = disabled;
    return option;
  }));
  playerSelect.value = state.selectedUserId;
  const saved = savedAssignments.get(playerSelect);
  if (saved && selectedUserId === saved.user_id) {
    // A saved side can differ from the player's current tournament team.
    const member = adminData.memberships.find(row => row.tournament_id === activeTournamentId() && row.user_id === saved.user_id);
    const option = [...playerSelect.options].find(item => item.value === selectedUserId) ?? new Option('', selectedUserId);
    option.textContent = `${member?.profiles?.display_name || saved.profiles?.display_name || 'Saved player'} · ${tournamentTeamLabel(saved.side)} (saved lineup)`;
    if (!option.parentNode) { option.disabled = true; playerSelect.add(option); }
    playerSelect.value = selectedUserId;
  }
}

function refreshSegmentPlayerOptions() {
  for (const playerSelect of segmentRows.querySelectorAll('[data-player-select]')) {
    populateSegmentPlayerSelect(playerSelect);
  }
}

function createPlayerSlot(slotNumber, saved) {
  const wrapper = document.createElement('div');
  wrapper.className = 'player-slot';
  const playerLabel = document.createElement('label');
  playerLabel.textContent = `Player ${slotNumber}`;
  const playerSelect = document.createElement('select');
  playerSelect.dataset.playerSelect = 'true';
  if (saved) savedAssignments.set(playerSelect, saved);
  populateSegmentPlayerSelect(playerSelect, saved?.user_id ?? '');
  playerLabel.append(playerSelect);
  wrapper.append(playerLabel);
  return wrapper;
}

function renumberSegments() {
  const cards = [...segmentRows.querySelectorAll('.segment-card')];
  const keepNumbers = cards.length === editingMatch?.match_segments.length && cards.every(card => savedSegments.has(card));
  cards.forEach((card, index) => {
    card.dataset.segmentNumber = keepNumbers ? savedSegments.get(card).segment_number : index + 1;
    card.querySelector('.segment-head strong').textContent = `Segment ${card.dataset.segmentNumber}`;
  });
}

const planTournament = () => adminData.tournaments.find(t => t.id === activeTournamentId());
const playingDate = () => matchPlanForm.elements.startsAt.value.slice(0,10) || planTournament()?.starts_on || '';
const editingCupPlan = () => cupPlanApplies(planTournament(), editingMatch);

function addSegment(segment) {
  const cupPlan = editingCupPlan();
  const starts = [...segmentRows.querySelectorAll('[name="startHole"]')].map(input => Number(input.value));
  const availableNine = [1, 10].find(start => !starts.includes(start));
  if (cupPlan && !segment && !availableNine) return;
  const insertFront = cupPlan && !segment && availableNine === 1;
  segment ??= cupPlan ? newCupNine(availableNine) : {};
  const card = segmentTemplate.content.firstElementChild.cloneNode(true);
  if (segment.id) savedSegments.set(card, segment);
  card.querySelector('[name="startHole"]').value = segment.start_hole ?? 1;
  card.querySelector('[name="endHole"]').value = segment.end_hole ?? 18;
  const format = card.querySelector('[name="format"]');
  if (segment.id && ![...format.options].some(option => option.value === segment.format)) {
    const historical = new Option(`${segment.format} (saved format)`, segment.format);
    historical.disabled = true;
    format.add(historical);
  }
  format.value = segment.format ?? 'fourball';
  card.querySelector('[name="scoringMode"]').value = segment.scoring_mode ?? 'net';
  card.querySelector('[name="entryMode"]').value = segment.entry_mode ?? 'individual_scores';
  if ('handicap_allowance' in segment) card.querySelector('[name="handicapAllowance"]').value = segment.handicap_allowance ?? '';
  const points = card.querySelector('[name="pointValue"]');
  if (segment.id) points.min = points.step = '0.01'; // Existing plans can contain hundredths, not just quarter points.
  points.value = segment.point_value ?? 1;
  if (cupPlan && !nameOnlyAtOpen) bindCupNine(card, availableNine ?? 1);
  const playerGrid = card.querySelector('.segment-player-grid');
  for (let slot = 1; slot <= 4; slot += 1) {
    playerGrid.append(createPlayerSlot(slot, segment.match_segment_players?.find(player => player.playing_order === slot)));
  }
  card.querySelector('.remove-segment').addEventListener('click', () => {
    planDirty = structureEdited = true;
    card.remove();
    renumberSegments();
    renderMatchPlanAccess();
  });
  if (insertFront) segmentRows.prepend(card); else segmentRows.append(card);
  renumberSegments();
}

function tournamentMatchPlans() {
  const squadIds = new Set(adminData.scrambleSessions.flatMap(session => session.texas_scramble_squads.map(squad => squad.match_id)));
  return adminData.matches.filter(match => match.tournament_id === activeTournamentId() && match.format !== 'scramble' && !squadIds.has(match.id));
}

function populateMatchPlanOptions(selectedId = '') {
  matchPlanExisting.replaceChildren(new Option('New match plan', ''),
    ...tournamentMatchPlans().map(match => new Option(`${match.name} · ${match.status}`, match.id)));
  matchPlanExisting.value = selectedId;
}

function openMatchPlan({ keepNewDetails = false } = {}) {
  editingMatch = tournamentMatchPlans().find(match => match.id === matchPlanExisting.value) ?? null;
  openedPlanEdition = planTournament();
  planDirty = structureEdited = false;
  sideSetupRequested = false;
  // Never turn a stale, editable draft into a rename-only payload when a score arrives elsewhere.
  nameOnlyAtOpen = matchHasSavedHoles(editingMatch) || Boolean(editingMatch?.cup_tee_id && matchHasRounds(editingMatch));
  const fields = matchPlanForm.elements;
  fields.startsAt.required = !editingMatch;
  if (!keepNewDetails) {
    fields.matchName.value = editingMatch?.name ?? '';
    fields.session.value = editingMatch?.session ?? '';
    fields.startsAt.value = easternDateTimeInput(editingMatch?.starts_at);
    fields.courseId.replaceChildren(new Option('Course TBA', ''), ...adminData.courses.map(course => new Option(course.name, course.id)));
    if (editingMatch?.course_id && !adminData.courses.some(course => course.id === editingMatch.course_id)) {
      fields.courseId.add(new Option(editingMatch.courses?.name || 'Saved course', editingMatch.course_id));
    }
    fields.courseId.value = editingMatch?.course_id ?? '';
  }
  segmentRows.replaceChildren();
  if (editingMatch) {
    [...editingMatch.match_segments].sort((a, b) => a.segment_number - b.segment_number).forEach(addSegment);
  } else if (editingCupPlan()) {
    [1, 10].map(newCupNine).forEach(addSegment);
  } else {
    addSegment({ start_hole: 1, end_hole: 9, format: 'fourball', point_value: 0.5 });
    addSegment({ start_hole: 10, end_hole: 18, format: 'foursomes', point_value: 0.5 });
  }
  setMessage(matchPlanMessage, '');
  renderMatchPlanAccess();
}

function matchHasRounds(match) {
  return match && (match.rounds?.length || adminData.rounds.some(r => r.match_id === match.id));
}

function matchHasSavedHoles(match) {
  if (!match) return false;
  const rounds = match.rounds ?? adminData.rounds.filter(round => round.match_id === match.id);
  return rounds.some(round => round.scores?.length)
    || match.match_segments.some(segment => segment.match_hole_outcomes?.length || segment.holes_played > 0 || segment.status === 'final' || Math.abs(segment.differential) > 0);
}

function matchPlanReadOnlyReason() {
  if (matchPlanNeedsReload) return 'Reload this page before editing the saved match again.';
  const tournament = adminData.tournaments.find(row => row.id === activeTournamentId());
  if (!tournament || !['setup', 'open', 'live'].includes(tournament.status)) return 'This tournament is closed. Match plans are read-only.';
  if (!canAdministerMatch({tournament_id:tournament.id})) return 'Only an administrator of this tournament can change its match plans.';
  if (adminData.legacyEditions.some(e => e.source_tournament_id === tournament.id)) return 'This tournament is archived. Match plans are read-only.';
  if (editingMatch) {
    const current = adminData.matches.find(row => row.id === editingMatch.id && row.tournament_id === tournament.id);
    if (!current) return 'This match is no longer available. Select another match plan.';
    if (!['scheduled', 'live'].includes(current.status)) return 'This match is closed. Its plan is read-only.';
  }
  return '';
}

function needsCupTee(nines) {
  return isCup2027(planTournament()) && (editingMatch?.cup_tee_id || sideSetupRequested || !editingMatch && individualCupNines(nines));
}

function syncCupPlanTee(reason, nines) {
  const fields = matchPlanForm.elements;
  const legacy = isCup2027(planTournament()) && editingMatch && !editingMatch.cup_tee_id && individualCupNines(editingMatch.match_segments);
  const canOptIn = legacy && individualCupNines(nines) && !reason && !nameOnlyAtOpen && !matchHasRounds(editingMatch);
  const setup = document.querySelector('#matchSetupTee');
  document.querySelector('#matchLegacySetup').hidden = !legacy;
  setup.hidden = !canOptIn;
  setup.disabled = !canOptIn || matchPlanSaving;
  setup.textContent = sideSetupRequested ? 'Keep original score entry' : 'Set up side scoring';
  document.querySelector('#matchLegacyHelp').textContent = sideSetupRequested ? 'Side scoring will start only when you save this plan.'
    : canOptIn ? 'This match keeps its original score entry unless you set up side scoring and save.' : 'This match keeps its original score entry.';
  for (const card of segmentRows.children) {
    // A bound card cannot silently switch back to another entry method.
    const sideOnly = Boolean(editingMatch?.cup_tee_id || sideSetupRequested);
    card.elements.format.querySelector('[value="foursomes"]').disabled = sideOnly;
    card.elements.entryMode.querySelector('[value="hole_outcomes"]').disabled = sideOnly;
  }
  const cupTee = needsCupTee(nines);
  const protectedPlan = nameOnlyAtOpen || reason && !matchPlanNeedsReload;
  const mode = !cupTee ? 'off' : protectedPlan ? (editingMatch?.cup_tee_id ? 'saved' : 'off') : 'choose';
  fields.courseId.required = mode === 'choose';
  if (fields.courseId.options[0]) fields.courseId.options[0].text = cupTee ? 'Choose a course' : 'Course TBA';
  cupPlanTee.sync({mode, tournament:planTournament(), match:editingMatch, course:adminData.courses.find(c => c.id === fields.courseId.value),
    day:playingDate(), disabled:matchPlanSaving || Boolean(reason) || nameOnlyAtOpen});
  return cupTee;
}

function renderMatchPlanAccess() {
  const reason = matchPlanReadOnlyReason();
  const locked = Boolean(reason) || nameOnlyAtOpen;
  const fields = matchPlanForm.elements;
  fields.tournamentId.disabled = matchPlanExisting.disabled = matchPlanSaving || matchPlanNeedsReload;
  fields.matchName.disabled = matchPlanSubmit.disabled = Boolean(reason) || matchPlanSaving;
  for (const control of [fields.session, fields.startsAt, fields.courseId, document.querySelector('#addSegment'), ...segmentRows.children]) {
    control.disabled = locked || matchPlanSaving;
  }
  const nines = [...segmentRows.children].map(card => ({format:card.elements.format.value, entry_mode:card.elements.entryMode.value}));
  const entryError = newCupPlanEntryError(planTournament(), editingMatch, nines);
  const sidePlan = syncCupPlanTee(reason, nines);
  legacyRoundSetup.sync();
  const legacyRestriction = !sidePlan && !globalAdministrator ? 'Saving the original scoring mode requires a global administrator.' : '';
  if (entryError || legacyRestriction) matchPlanSubmit.disabled = true;
  if (editingCupPlan() && segmentRows.children.length >= 2) document.querySelector('#addSegment').disabled = true;
  const nameOnlyNote = editingMatch?.cup_tee_id ? 'Only the match name can be changed after a round has started.'
    : 'Only the match name can be changed after play is recorded.';
  matchPlanState.textContent = reason || entryError || legacyRestriction || (nameOnlyAtOpen ? nameOnlyNote : editingCupPlan() ? cupPlanHelp : '');
}

function collectSegments() {
  return [...segmentRows.querySelectorAll('.segment-card')].map(card => {
    const players = [...card.querySelectorAll('[data-player-select]')].flatMap((select, playingIndex) => {
      const userId = select.value;
      if (!userId) return [];
      const saved = savedAssignments.get(select);
      if (saved?.user_id === userId) return [{ userId, team: saved.team, side: saved.side, playingOrder: saved.playing_order }];
      const membership = adminData.memberships.find(item => item.user_id === userId && item.tournament_id === activeTournamentId());
      const player = segmentPlayerFromMembership(membership, playingIndex + 1);
      if (!player) throw new Error('Every new assignment requires an active player on Blue or White.');
      return [player];
    });
    const scoringMode = card.querySelector('[name="scoringMode"]').value;
    return {
      segmentNumber: Number(card.dataset.segmentNumber),
      startHole: Number(card.querySelector('[name="startHole"]').value),
      endHole: Number(card.querySelector('[name="endHole"]').value),
      format: card.querySelector('[name="format"]').value,
      scoringMode,
      entryMode: card.querySelector('[name="entryMode"]').value,
      handicapAllowance: scoringMode === 'net' || savedSegments.get(card)?.scoring_mode === 'gross'
        ? optionalNumber(card.querySelector('[name="handicapAllowance"]').value) : null,
      pointValue: Number(card.querySelector('[name="pointValue"]').value),
      players,
    };
  });
}

function rpcSegments(segments) {
  // save_match_plan persists each independent lineup to match_segment_players atomically.
  return segments.map(segment => ({
    segment_number: segment.segmentNumber,
    start_hole: segment.startHole,
    end_hole: segment.endHole,
    format: segment.format,
    scoring_mode: segment.scoringMode,
    entry_mode: segment.entryMode,
    handicap_allowance: segment.handicapAllowance,
    point_value: segment.pointValue,
    players: segment.players.map(player => ({ user_id: player.userId, team: player.team, side: player.side, playing_order: player.playingOrder })),
  }));
}

const texasScramblePreset = [
  { label: 'Blue A', side: 'cardinal', squad_number: 1, squad_size: 4 },
  { label: 'Blue B', side: 'cardinal', squad_number: 2, squad_size: 4 },
  { label: 'White A', side: 'silver', squad_number: 1, squad_size: 4 },
  { label: 'White B', side: 'silver', squad_number: 2, squad_size: 4 },
];
let savingTexasScramble = false;
let scrambleDraftDirty = false;
let scrambleDraftVersion;
let hydratedScrambleTee;
const scrambleReadbackLocks = new Map();

function holdUnverifiedScramble(id) {
  scrambleReadbackLocks.set(id, 'Lineup is read-only until verified. Reload the page before editing.');
  if (![...texasScrambleSavedSession.options].some(o => o.value === id)) {
    texasScrambleSavedSession.add(new Option(texasScrambleForm.elements.name.value, id));
  }
  texasScrambleSavedSession.value = id;
}

function texasScrambleLock() {
  return scrambleReadbackLocks.get(texasScrambleSavedSession.value) || scrambleLockReason(adminData, texasScrambleTournament.value, texasScrambleSavedSession.value);
}

function syncTexasScrambleControls() {
  const reason = texasScrambleLock();
  const courseAvailable = adminData.courses.some(course => course.id === texasScrambleCourse.value);
  texasScrambleForm.setAttribute('aria-busy', String(savingTexasScramble));
  texasScrambleForm.querySelector('button[type="submit"]').textContent = texasScrambleSavedSession.value ? 'Update saved lineup' : 'Save Texas Scramble plan';
  for (const control of texasScrambleForm.querySelectorAll('input, select, button')) {
    const selector = control === texasScrambleTournament || control === texasScrambleSavedSession;
    control.disabled = savingTexasScramble || (!selector && Boolean(reason)) || (control === texasScrambleTee && !courseAvailable);
  }
  return reason;
}

function restoreScrambleChoice(select, value, unavailableLabel) {
  select.value = value ?? '';
  if (value && select.value !== value) {
    const option = new Option(unavailableLabel, value);
    option.disabled = true;
    select.add(option);
    select.value = value;
  }
}

function refreshTexasScramblePlayerChoices() {
  const selects = [...texasScrambleSquads.querySelectorAll('[data-scramble-player]')];
  const chosen = new Set(selects.map(select => select.value).filter(Boolean));
  for (const select of selects) {
    const selected = select.value;
    const previous = select.selectedOptions[0];
    const side = select.closest('[data-squad-side]').dataset.squadSide;
    const options = membersForTournament(texasScrambleTournament.value)
      .filter(membership => membership.team === side)
      .map(membership => {
        const option = new Option(membership.profiles?.display_name || 'Player', membership.user_id);
        option.disabled = chosen.has(membership.user_id) && membership.user_id !== selected;
        return option;
      });
    select.replaceChildren(new Option('Select player', ''), ...options);
    restoreScrambleChoice(select, selected, previous?.disabled ? previous.text : `${previous?.text || 'Saved player'} · unavailable on this side`);
  }
}

function renderTexasScrambleSquads(session) {
  texasScrambleSquads.replaceChildren();
  const squads = texasScrambleSavedSession.value
    ? [...(session?.texas_scramble_squads ?? [])].sort((a, b) => a.side.localeCompare(b.side) || a.squad_number - b.squad_number)
    : texasScramblePreset;
  for (const squad of squads) {
    const players = [...(squad.texas_scramble_squad_players ?? [])].sort((a, b) => a.playing_order - b.playing_order);
    const card = document.createElement('fieldset');
    card.className = 'segment-card scramble-squad-card';
    if (squad.id) card.dataset.squadId = squad.id;
    card.dataset.squadSide = squad.side;
    card.dataset.squadNumber = String(squad.squad_number);
    const legend = document.createElement('legend');
    legend.textContent = squad.label;
    const grid = document.createElement('div');
    grid.className = 'segment-player-grid';
    for (let slot = 1; slot <= squad.squad_size; slot += 1) {
      const label = document.createElement('label');
      label.textContent = `Player ${slot}`;
      const select = document.createElement('select');
      select.required = true;
      select.dataset.scramblePlayer = 'true';
      select.dataset.playingOrder = String(slot);
      const player = players[slot - 1];
      if (player) select.add(new Option(player.profiles?.display_name || 'Player', player.user_id));
      select.addEventListener('change', refreshTexasScramblePlayerChoices);
      label.append(select);
      grid.append(label);
    }
    card.append(legend, grid);
    texasScrambleSquads.append(card);
  }
  refreshTexasScramblePlayerChoices();
}

function collectTexasScramblePlan(tournamentId, session) {
  const data = new FormData(texasScrambleForm);
  const squads = [...texasScrambleSquads.querySelectorAll('[data-squad-side]')].map(card => ({
    label: card.querySelector('legend').textContent,
    side: card.dataset.squadSide,
    squad_number: Number(card.dataset.squadNumber),
    player_ids: [...card.querySelectorAll('[data-scramble-player]')].map(select => select.value),
  }));
  const ids = squads.flatMap(s => s.player_ids);
  if (!squads.length || ids.some(id => !id)) throw new Error('Select a player for every Texas Scramble slot.');
  if (new Set(ids).size !== ids.length) throw new Error('A player can appear in only one Texas Scramble squad.');
  if (squads.some(s => ![2, 4].includes(s.player_ids.length))) throw new Error('Each squad must have two or four players.');
  const members = membersForTournament(tournamentId);
  if (squads.some(s => s.player_ids.some(id => !members.some(m => m.user_id === id && m.team === s.side)))) {
    throw new Error('Replace unavailable players with active members of the matching Cup side.');
  }
  const courseId = texasScrambleCourse.value || null;
  const teeId = texasScrambleTee.value || null;
  const tournament = adminData.tournaments.find(t => t.id === tournamentId);
  const official = isCup2027(tournament);
  if (official && (!courseId || !teeId)) throw new Error('Choose the course and tee here before saving the Cup lineup.');
  const writeTee = !session || courseId !== hydratedScrambleTee.courseId || teeId !== hydratedScrambleTee.teeId;
  if (Boolean(courseId) !== Boolean(teeId)) throw new Error('Choose both course and tee or leave both for the players.');
  if (courseId && !adminData.courses.find(c => c.id === courseId)?.tees.some(t => t.id === teeId && ['M', 'U'].includes(t.rating_category))) {
    throw new Error('The saved course or tee is unavailable. Choose an available pair or leave both open.');
  }
  const localStart = data.get('startsAt');
  // An unchanged wall clock must retain seconds and the correct instant on a DST overlap.
  const startsAt = session && localStart === scrambleLocalStart(session.starts_at) ? session.starts_at : easternDateTimeToIso(localStart);
  if (official) {
    const changeRules = !session || Number(data.get('requiredTeeShots')) !== session.required_tee_shots;
    if (changeRules && Number(data.get('requiredTeeShots')) !== 4) throw new Error('The 2027 Texas Scramble requires four selected drives from every player.');
    if (teeId && (writeTee || startsAt !== session?.starts_at)) {
      const course = adminData.courses.find(c => c.id === courseId);
      const tee=course?.tees.find(t => t.id === teeId);
      if (!hasTexasRating(tee) || !allowedCupTee(tournament, tee, {whiteOnly:isCupFriday(startsAt)})) {
        throw new Error('Choose rated White tees for Friday Texas Scramble, or an eligible non-Blue tee on another day.');
      }
    }
  }
  return {
    session: {
      ...(session ? { id: session.id } : {}), tournament_id: tournamentId,
      name: data.get('name'), session_label: data.get('sessionLabel'), starts_at: startsAt,
      start_hole: session?.start_hole ?? 1, end_hole: session?.end_hole ?? 18,
      required_tee_shots: Number(data.get('requiredTeeShots')),
      ...(writeTee ? { course_id: courseId, tee_id: teeId } : {}),
    },
    squads,
  };
}

function populateTexasScrambleTees(teeId = '', { restore = false, suggest = false } = {}) {
  const course = adminData.courses.find(item => item.id === texasScrambleCourse.value);
  const tournament = adminData.tournaments.find(t => t.id === texasScrambleTournament.value);
  const when = texasScrambleForm.elements.startsAt.value;
  const whiteOnly = isCupFriday(when) || (!when && course?.name === 'Pinehurst No. 3');
  const official = isCup2027(tournament);
  const tees = (course?.tees ?? []).filter(tee => ['M', 'U'].includes(tee.rating_category) && (!official || hasTexasRating(tee)) && allowedCupTee(tournament, tee, {whiteOnly}));
  const blank = official && course && !tees.length ? (whiteOnly ? 'No rated White tee available' : 'No eligible rated tee available') : (official ? 'Select tee' : 'Players select tee');
  texasScrambleTee.replaceChildren(new Option(blank, ''), ...tees.map(tee => new Option(`${tee.name}${tee.rating === null || tee.slope === null ? ' · Rating pending' : ''}`, tee.id)));
  if (restore) {
    const previous = course?.tees?.find(t => t.id === teeId);
    restoreScrambleChoice(texasScrambleTee, teeId, previous ? `${previous.name} · saved tee (not eligible for a new plan)` : 'Saved tee (not in active catalog)');
  } else {
    texasScrambleTee.value = tees.some(t => t.id === teeId) ? teeId : (suggest && official && whiteOnly && tees.length === 1 ? tees[0].id : '');
  }
  texasScrambleTee.disabled = !course;
}

function selectedScrambleSession() {
  return adminData.scrambleSessions.find(row => row.tournament_id === texasScrambleTournament.value && row.id === texasScrambleSavedSession.value);
}

function populateScrambleCourseChoices(courseId, teeId) {
  const official = isCup2027(adminData.tournaments.find(t => t.id === texasScrambleTournament.value));
  texasScrambleCourse.required = texasScrambleTee.required = official;
  document.querySelector('#texasVenueHelp').textContent = !official
    ? 'If course and tee are left open, the first squad member to choose them locks that selection for every squad.'
    : selectedScrambleSession() && !selectedScrambleSession().tee_id
      ? 'Set only the course and tee to keep this lineup and its saved drive minimum.'
      : 'Choose the course and tee for every squad. Players open their assigned matchup without another setup step.';
  texasScrambleCourse.replaceChildren(new Option(official ? 'Select course' : 'Players select course', ''), ...adminData.courses.map(course => new Option(course.name, course.id)));
  restoreScrambleChoice(texasScrambleCourse, courseId, 'Saved course (not in active catalog)');
  populateTexasScrambleTees(teeId, {restore:true});
}

function hydrateTexasScramblePlanner() {
  const session = selectedScrambleSession();
  scrambleDraftDirty = false;
  scrambleDraftVersion = session?.updated_at;
  const fields = texasScrambleForm.elements;
  const isNew = !texasScrambleSavedSession.value;
  fields.name.value = session?.name ?? (isNew ? fields.name.defaultValue : '');
  fields.sessionLabel.value = session?.session_label ?? '';
  fields.startsAt.value = session ? scrambleLocalStart(session.starts_at) : '';
  const start = session?.start_hole ?? 1;
  const end = session?.end_hole ?? 18;
  const largestSquad = session ? Math.max(2, ...(session.texas_scramble_squads ?? []).map(s => s.squad_size)) : 4;
  const official = isCup2027(adminData.tournaments.find(t => t.id === texasScrambleTournament.value));
  fields.requiredTeeShots.readOnly = official && (isNew || session?.required_tee_shots === 4);
  fields.requiredTeeShots.min = official ? Math.min(4,session?.required_tee_shots ?? 4) : '0';
  fields.requiredTeeShots.max = official ? Math.max(4,session?.required_tee_shots ?? 4) : Math.floor((end - start + 1) / largestSquad);
  fields.requiredTeeShots.value = session?.required_tee_shots ?? (isNew ? (official ? '4' : fields.requiredTeeShots.defaultValue) : '');
  document.querySelector('#texasScrambleHoleRange').textContent = session || isNew ? `Holes ${start}–${end}.` : 'Hole range unavailable.';
  populateScrambleCourseChoices(session?.course_id, session?.tee_id);
  // A readback can refresh adminData without replacing this open draft.
  hydratedScrambleTee = { courseId: texasScrambleCourse.value || null, teeId: texasScrambleTee.value || null };
  renderTexasScrambleSquads(session);
  const reason = syncTexasScrambleControls();
  setMessage(texasScrambleMessage, reason);
}

function populateTexasScramblePlanner({ tournamentId = texasScrambleTournament.value, sessionId = texasScrambleSavedSession.value, preserveDraft = false } = {}) {
  texasScrambleTournament.replaceChildren(...adminData.tournaments.map(t => new Option(`${t.name} · ${t.edition_year}`, t.id)));
  if (tournamentId) texasScrambleTournament.value = tournamentId;
  const sessions = adminData.scrambleSessions.filter(row => row.tournament_id === texasScrambleTournament.value);
  texasScrambleSavedSession.replaceChildren(new Option('New lineup', ''), ...sessions.map(row => new Option(`${row.name} · ${row.session_label}`, row.id)));
  if (sessionId && !sessions.some(row => row.id === sessionId)) texasScrambleSavedSession.add(new Option('Saved lineup unavailable', sessionId));
  texasScrambleSavedSession.value = sessionId;
  if (preserveDraft && scrambleDraftDirty && !texasScrambleLock()) {
    if (scrambleDraftVersion === selectedScrambleSession()?.updated_at) {
      populateScrambleCourseChoices(texasScrambleCourse.value, texasScrambleTee.value);
      refreshTexasScramblePlayerChoices();
      syncTexasScrambleControls();
    } else {
      hydrateTexasScramblePlanner();
      setMessage(texasScrambleMessage, 'This lineup changed elsewhere. The latest saved lineup is shown.');
    }
    return;
  }
  hydrateTexasScramblePlanner();
}

async function reloadTexasScrambleData() {
  const latest = pinAdminData(await loadAdminData(),pinnedEdition);
  // Mounted roster controls close over membership objects. Refresh the planner and
  // its lock evidence, but leave other editors, their records and audit caches intact.
  for (const key of ['scrambleSessions', 'matches', 'tournaments', 'rounds', 'legacyEditions', 'courses']) {
    adminData[key] = latest[key];
  }
  scrambleReadbackLocks.clear();
}

function activateLegacyTab(tabName, { focus = false } = {}) {
  const activeIndex = legacyTabs.findIndex(tab => tab.dataset.legacyTab === tabName);
  if (activeIndex < 0) return;
  for (const tab of legacyTabs) {
    const selected = tab.dataset.legacyTab === tabName;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    tab.classList.toggle('is-active', selected);
  }
  for (const panel of legacyPanels) panel.hidden = panel.dataset.legacyPanel !== tabName;
  if (focus) legacyTabs[activeIndex].focus();
}

function populateLegacyChoices() {
  const editions = adminData.legacyEditions;
  const options = editions.map(edition => new Option(`${edition.edition_year} · ${edition.venue}`, edition.id));
  const selectedEdition = legacyEditionSelect.value;
  legacyEditionSelect.replaceChildren(new Option('Add a new edition', ''), ...options.map(option => option.cloneNode(true)));
  legacyEditionSelect.value = editions.some(edition => edition.id === selectedEdition) ? selectedEdition : '';
  for (const select of [document.querySelector('#legacyResultEdition'), document.querySelector('#legacyPhotoEdition')]) {
    const selected = select.value;
    select.replaceChildren(...options.map(option => option.cloneNode(true)));
    if (editions.some(edition => edition.id === selected)) select.value = selected;
  }
  renderLegacyResultList();
  renderLegacyPhotoList();
}

function pointText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—';
}

function renderLegacyReconciliation(edition = adminData.legacyEditions.find(item => item.id === legacyEditionSelect.value)) {
  const container = document.querySelector('#legacyReconciliation');
  container.replaceChildren();
  if (!edition) {
    container.textContent = 'Enter edition totals to preview reconciliation.';
    return;
  }
  const summary = summarizeLegacyLedger(edition);
  container.className = `legacy-reconciliation ${summary.reconciled ? 'is-reconciled' : 'is-unresolved'}`;
  const heading = document.createElement('strong');
  heading.textContent = summary.reconciled ? 'Final score reconciled' : 'Needs reconciliation';
  const metrics = document.createElement('dl');
  for (const [label, value] of [
    ['Expected', pointText(summary.expectedPoints)],
    ['Blue', pointText(summary.blueTotal)],
    ['White', pointText(summary.whiteTotal)],
    ['Recorded row awards', pointText(summary.rowAwardedPoints)],
    ['Unresolved', `${pointText(summary.unresolvedPoints)} points · ${summary.unresolvedRows} rows`],
    ['Overallocated', `${summary.overAllocatedRows.length} rows`],
  ]) {
    const term = document.createElement('dt');
    term.textContent = label;
    const description = document.createElement('dd');
    description.textContent = value;
    metrics.append(term, description);
  }
  container.append(heading, metrics);
  if (!summary.rowTotalsMatchEdition && summary.rowAwardedPoints !== null) {
    const note = document.createElement('p');
    note.textContent = `Row sums: Blue ${pointText(summary.rowBlueTotal)}, White ${pointText(summary.rowWhiteTotal)}. Edition totals are reported separately.`;
    container.append(note);
  }
}

function legacyEditionDraft() {
  const existing = adminData.legacyEditions.find(item => item.id === legacyEditionForm.elements.editionId.value);
  return {
    ...existing,
    expected_points: optionalNumber(legacyEditionForm.elements.expectedPoints.value),
    cardinal_total: optionalNumber(legacyEditionForm.elements.cardinalTotal.value),
    silver_total: optionalNumber(legacyEditionForm.elements.silverTotal.value),
    score_confidence: legacyEditionForm.elements.scoreConfidence.value,
    legacy_results: existing?.legacy_results ?? [],
  };
}

function renderLegacyResultList() {
  const container = document.querySelector('#legacyResultList');
  container.replaceChildren();
  const editionId = document.querySelector('#legacyResultEdition').value;
  const edition = adminData.legacyEditions.find(item => item.id === editionId);
  for (const result of [...(edition?.legacy_results ?? [])].sort((a, b) => a.sort_order - b.sort_order)) {
    const card = document.createElement('article');
    card.className = 'approval-card';
    const label = document.createElement('span');
    label.textContent = `${result.label}: ${result.result}`;
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'button';
    edit.textContent = 'Edit result';
    edit.addEventListener('click', () => {
      legacyResultForm.elements.resultId.value = result.id;
      legacyResultForm.elements.editionId.value = result.edition_id;
      legacyResultForm.elements.label.value = result.label;
      legacyResultForm.elements.cardinalEntry.value = result.cardinal_entry ?? '';
      legacyResultForm.elements.silverEntry.value = result.silver_entry ?? '';
      legacyResultForm.elements.result.value = result.result;
      legacyResultForm.elements.sortOrder.value = result.sort_order;
      legacyResultForm.elements.eventGroup.value = result.event_group ?? '';
      legacyResultForm.elements.formatLabel.value = result.format_label ?? '';
      legacyResultForm.elements.handicapAllowance.value = result.handicap_allowance ?? '';
      legacyResultForm.elements.pointsAvailable.value = result.points_available ?? '';
      legacyResultForm.elements.cardinalPoints.value = result.cardinal_points ?? '';
      legacyResultForm.elements.silverPoints.value = result.silver_points ?? '';
      legacyResultForm.elements.confidence.value = result.confidence ?? 'unresolved';
      legacyResultForm.elements.sourceNote.value = result.source_note ?? '';
      legacyResultForm.querySelector('button[type="submit"]').textContent = 'Update result';
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button';
    remove.textContent = 'Delete result';
    remove.addEventListener('click', async () => {
      if (!window.confirm('Delete this Legacy result?')) return;
      try {
        await deleteLegacyResult(result.id);
        edition.legacy_results = edition.legacy_results.filter(item => item.id !== result.id);
        renderLegacyResultList();
        renderLegacyReconciliation();
      } catch (error) {
        setMessage(document.querySelector('#legacyResultMessage'), error.message, true);
      }
    });
    card.append(label, edit, remove);
    container.append(card);
  }
}

function hydrateLegacyEdition() {
  const edition = adminData.legacyEditions.find(item => item.id === legacyEditionSelect.value);
  legacyEditionForm.reset();
  legacyEditionForm.elements.editionId.value = edition?.id ?? '';
  legacyEditionForm.elements.year.value = edition?.edition_year ?? '';
  legacyEditionForm.elements.venue.value = edition?.venue ?? '';
  legacyEditionForm.elements.destination.value = edition?.destination ?? '';
  legacyEditionForm.elements.status.value = edition?.status ?? 'completed';
  legacyEditionForm.elements.winnerName.value = edition?.winner_name ?? '';
  legacyEditionForm.elements.runnerUpName.value = edition?.runner_up_name ?? '';
  legacyEditionForm.elements.finalScore.value = edition?.final_score ?? '';
  legacyEditionForm.elements.story.value = edition?.story ?? '';
  legacyEditionForm.elements.expectedPoints.value = edition?.expected_points ?? '';
  legacyEditionForm.elements.cardinalTotal.value = edition?.cardinal_total ?? '';
  legacyEditionForm.elements.silverTotal.value = edition?.silver_total ?? '';
  legacyEditionForm.elements.scoreConfidence.value = edition?.score_confidence ?? 'unresolved';
  legacyEditionForm.elements.sourceNotes.value = edition?.source_notes ?? '';
  legacyEditionForm.elements.published.checked = edition?.published ?? false;
  renderLegacyReconciliation(edition);
}

function renderLegacyPhotoList() {
  const container = document.querySelector('#legacyPhotoList');
  container.replaceChildren();
  const editionId = document.querySelector('#legacyPhotoEdition').value;
  const edition = adminData.legacyEditions.find(item => item.id === editionId);
  for (const photo of edition?.legacy_photos ?? []) {
    const card = document.createElement('article');
    card.className = 'approval-card';
    const label = document.createElement('span');
    label.textContent = photo.caption || 'Legacy photo';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button';
    remove.textContent = 'Delete photo';
    remove.addEventListener('click', async () => {
      if (!window.confirm('Delete this Legacy photo?')) return;
      try {
        await deleteLegacyPhoto(photo);
        edition.legacy_photos = edition.legacy_photos.filter(item => item.id !== photo.id);
        renderLegacyPhotoList();
      } catch (error) {
        setMessage(document.querySelector('#legacyPhotoMessage'), error.message, true);
      }
    });
    card.append(label, remove);
    container.append(card);
  }
}

function membershipTournamentId() {
  if(linkedEditionId) return adminData.tournaments.some(t=>t.id===linkedEditionId && ['setup','open','live'].includes(t.status)) ? linkedEditionId : '';
  for (const status of ['live', 'open', 'setup']) {
    const tournament = adminData.tournaments.find(item => item.status === status);
    if (tournament) return tournament.id;
  }
  return '';
}

function applyActiveMemberFilters() {
  if (!adminData) return;
  const tournamentId = membershipTournamentId();
  if (!tournamentId) {
    activeMemberCount.textContent = '0 members';
    activeMemberFilterEmpty.hidden = true;
    return;
  }
  const activeMemberships = filterActiveMemberships(
    adminData.memberships.filter(membership => membership.tournament_id === tournamentId),
    {
      search: activeMemberSearch.value,
      team: activeMemberTeamFilter.value,
      role: activeMemberRoleFilter.value,
    },
  );
  const activeTotal = adminData.memberships.filter(membership =>
    membership.tournament_id === tournamentId && membership.status === 'active').length;
  const visibleIds = new Set(activeMemberships.map(membership => membership.user_id));
  applyMemberCardVisibility(document.querySelectorAll('#activeMembers [data-member-id]'), visibleIds);
  activeMemberCount.textContent = activeMemberships.length === activeTotal
    ? `${activeTotal} ${activeTotal === 1 ? 'member' : 'members'}`
    : `${activeMemberships.length} of ${activeTotal} members`;
  activeMemberFilterEmpty.hidden = activeTotal === 0 || activeMemberships.length > 0;
}

function renderMemberships() {
  const tournamentId = membershipTournamentId();
  const groups = {
    pending: document.querySelector('#pendingMembers'),
    active: document.querySelector('#activeMembers'),
  };
  if (!tournamentId) {
    for (const container of Object.values(groups)) container.replaceChildren();
    activeMemberCount.textContent = '0 members';
    activeMemberFilterEmpty.hidden = true;
    setMessage(membershipMessage, 'No current tournament is available for membership management.', true);
    refreshSegmentPlayerOptions();
    return;
  }
  const tournamentMemberships = adminData.memberships
    .filter(membership => membership.tournament_id === tournamentId);
  const activeMemberships = filterActiveMemberships(tournamentMemberships);

  for (const [status, container] of Object.entries(groups)) {
    container.replaceChildren();
    const memberships = status === 'active'
      ? activeMemberships
      : tournamentMemberships
        .filter(membership => membership.status === status)
        .sort((left, right) => (left.profiles?.display_name || '')
          .localeCompare(right.profiles?.display_name || '', undefined, { sensitivity: 'base' }));
    if (!memberships.length) {
      const empty = document.createElement('p');
      empty.className = 'empty-panel';
      empty.textContent = status === 'pending' ? 'No approval requests.' : 'No active members.';
      container.append(empty);
      continue;
    }
    for (const membership of memberships) {
      const card = document.createElement('article');
      card.className = 'membership-card';
      if (status === 'active') card.dataset.memberId = membership.user_id;
      const name = document.createElement('strong');
      name.textContent = membership.profiles?.display_name || 'Player';
      const details = document.createElement('p');
      const teamLabel = membership.team === 'cardinal' ? 'Blue' : membership.team === 'silver' ? 'White' : 'Team unassigned';
      details.textContent = `${membership.role} · ${teamLabel}`;
      const actions = document.createElement('div');
      if (status === 'active') {
        const roleControls = document.createElement('div');
        roleControls.className = 'membership-team';
        const roleSelectLabel = document.createElement('label');
        roleSelectLabel.textContent = 'Tournament role';
        const roleSelect = document.createElement('select');
        if (membership.role === 'captain') roleSelect.append(new Option('Captain', 'captain'));
        roleSelect.append(
          new Option('Player', 'player'),
          new Option('Admin', 'admin'),
        );
        roleSelect.value = membership.role;
        const roleDemotionProtected = membership.role === 'admin'
          && (membership.user_id === session.user.id || membership.profiles?.role === 'admin');
        if (roleDemotionProtected) {
          roleSelect.disabled = true;
          roleSelect.title = membership.user_id === session.user.id
            ? 'You cannot demote your own administrator membership.'
            : 'Global administrators cannot be demoted from tournament administration.';
        } else {
          roleSelect.addEventListener('change', async () => {
            const previousRole = membership.role;
            const requestedRole = roleSelect.value;
            if (requestedRole === previousRole) return;
            roleSelect.dataset.dirty = 'true';
            membershipMutationGate.begin();
            try {
              roleSelect.disabled = true;
              setMessage(membershipMessage, `Saving ${name.textContent}'s role…`);
              const saved = await setTournamentMemberRole({
                tournamentId,
                userId: membership.user_id,
                role: requestedRole,
              });
              membership.role = saved.role;
              roleSelect.value = saved.role;
              renderMemberships();
              setMessage(membershipMessage, `${name.textContent}'s tournament role is now ${saved.role === 'admin' ? 'Admin' : 'Player'}.`);
            } catch (error) {
              roleSelect.value = previousRole;
              setMessage(membershipMessage, error.message, true);
            } finally {
              roleSelect.dataset.dirty = 'false';
              membershipMutationGate.end();
              roleSelect.disabled = false;
            }
          });
        }
        roleSelectLabel.append(roleSelect);
        roleControls.append(roleSelectLabel);
        actions.append(roleControls);

        const teamControls = document.createElement('div');
        teamControls.className = 'membership-team';
        const teamSelectLabel = document.createElement('label');
        teamSelectLabel.textContent = 'Tournament team';
        const teamSelect = document.createElement('select');
        teamSelect.append(
          new Option('Unassigned', ''),
          new Option('Blue', 'cardinal'),
          new Option('White', 'silver'),
        );
        teamSelect.value = membership.team ?? '';
        teamSelect.addEventListener('change', async () => {
          const previousTeam = membership.team ?? '';
          const requestedTeam = teamSelect.value;
          if (requestedTeam === previousTeam) return;
          teamSelect.dataset.dirty = 'true';
          membershipMutationGate.begin();
          try {
            teamSelect.disabled = true;
            setMessage(membershipMessage, `Saving ${name.textContent}'s team…`);
            const saved = await setTournamentMemberTeam({
              tournamentId,
              userId: membership.user_id,
              team: requestedTeam,
            });
            membership.team = saved.team;
            refreshSegmentPlayerOptions();
            teamSelect.value = saved.team ?? '';
            const savedTeamLabel = saved.team === 'cardinal' ? 'Blue' : saved.team === 'silver' ? 'White' : 'Team unassigned';
            details.textContent = `${membership.role} · ${savedTeamLabel}`;
            applyActiveMemberFilters();
            if (card.hidden) membershipMutationGate.whenIdle(() => moveFocusFromFilteredCard(card, activeMemberSearch));
            setMessage(membershipMessage, `${name.textContent}'s team is now ${savedTeamLabel}.`);
          } catch (error) {
            teamSelect.value = previousTeam;
            setMessage(membershipMessage, error.message, true);
          } finally {
            teamSelect.dataset.dirty = 'false';
            membershipMutationGate.end();
            teamSelect.disabled = false;
          }
        });
        teamSelectLabel.append(teamSelect);
        teamControls.append(teamSelectLabel);
        actions.append(teamControls);

        const handicapLabel = document.createElement('label');
        handicapLabel.className = 'membership-handicap';
        handicapLabel.textContent = 'Handicap index';
        const handicapInput = document.createElement('input');
        handicapInput.type = 'number';
        handicapInput.min = '-10';
        handicapInput.max = '54';
        handicapInput.step = '0.1';
        handicapInput.required = true;
        handicapInput.value = onFileHandicap(membership.profiles) ?? '';
        handicapInput.addEventListener('input', () => {
          handicapInput.dataset.dirty = 'true';
        });
        handicapLabel.append(handicapInput);
        const saveHandicap = document.createElement('button');
        saveHandicap.type = 'button';
        saveHandicap.className = 'button';
        saveHandicap.textContent = 'Save handicap';
        saveHandicap.addEventListener('click', async () => {
          if (!handicapInput.reportValidity()) return;
          const handicapIndex = Number(handicapInput.value);
          if (!Number.isFinite(handicapIndex) || Math.round(handicapIndex * 10) !== handicapIndex * 10) {
            setMessage(membershipMessage, 'Enter a handicap index with one decimal place between -10.0 and 54.0.', true);
            return;
          }
          membershipMutationGate.begin();
          try {
            saveHandicap.disabled = true;
            handicapInput.disabled = true;
            setMessage(membershipMessage, `Saving ${name.textContent}'s handicap…`);
            const saved = await setTournamentMemberHandicap({
              tournamentId,
              userId: membership.user_id,
              handicapIndex,
            });
            membership.profiles = {
              ...membership.profiles,
              handicap_index: Number(saved.handicap_index),
              handicap_needs_entry: false,
            };
            legacyRoundSetup.indexChanged(tournamentId, membership.user_id, membership.profiles.handicap_index);
            handicapInput.value = membership.profiles.handicap_index.toFixed(1);
            handicapInput.dataset.dirty = 'false';
            setMessage(membershipMessage, `${name.textContent}'s handicap is now ${handicapInput.value}.`);
          } catch (error) {
            setMessage(membershipMessage, error.message, true);
          } finally {
            membershipMutationGate.end();
            saveHandicap.disabled = false;
            handicapInput.disabled = false;
          }
        });
        actions.append(handicapLabel, saveHandicap);
      }
      const action = document.createElement('button');
      action.type = 'button';
      action.className = status === 'pending' ? 'button button-primary' : 'button';
      action.textContent = status === 'pending' ? 'Approve' : 'Delete';
      if (status === 'active' && membership.user_id === session.user.id) {
        action.disabled = true;
        action.title = 'You cannot delete your own administrator membership.';
      } else if (status === 'active' && membership.profiles?.role === 'admin') {
        action.disabled = true;
        action.title = 'Global administrators cannot be deleted from tournament access.';
      }
      action.addEventListener('click', async () => {
        const deleting = status === 'active';
        const reason = deleting
          ? window.prompt(`Why are you deleting ${name.textContent}'s tournament membership? Their login and profile will remain, and a future request will require approval again.`)
          : 'Approved by administrator';
        if (!reason?.trim()) return;
        membershipMutationGate.begin();
        try {
          for (const button of actions.querySelectorAll('button')) button.disabled = true;
          setMessage(membershipMessage, `${action.textContent} in progress…`);
          if (deleting) {
            await deleteTournamentMembership({
              tournamentId,
              userId: membership.user_id,
              reason: reason.trim(),
            });
            adminData.memberships = adminData.memberships.filter(item =>
              item.tournament_id !== tournamentId || item.user_id !== membership.user_id);
          } else {
            const saved = await setTournamentMembershipStatus({
              tournamentId,
              userId: membership.user_id,
              status: 'active',
              reason: reason.trim(),
            });
            adminData.memberships = adminData.memberships.map(item =>
              item.tournament_id === tournamentId && item.user_id === membership.user_id
                ? { ...item, ...saved }
                : item);
          }
          renderMemberships();
          setMessage(membershipMessage, deleting
            ? `${name.textContent}'s tournament membership was deleted.`
            : `${name.textContent} is now active.`);
        } catch (error) {
          for (const button of actions.querySelectorAll('button')) button.disabled = false;
          setMessage(membershipMessage, error.message, true);
        } finally {
          membershipMutationGate.end();
        }
      });
      actions.append(action);
      if (status === 'pending') {
        const deny = document.createElement('button');
        deny.type = 'button';
        deny.className = 'button';
        deny.textContent = 'Deny';
        deny.addEventListener('click', async () => {
          if (!window.confirm(`Deny this membership request from ${name.textContent}? Their login and profile will remain.`)) return;
          membershipMutationGate.begin();
          try {
            for (const button of actions.querySelectorAll('button')) button.disabled = true;
            setMessage(membershipMessage, 'Deny in progress…');
            await denyTournamentMembership({
              tournamentId,
              userId: membership.user_id,
              reason: 'Denied by administrator',
            });
            adminData.memberships = adminData.memberships.filter(item =>
              item.tournament_id !== tournamentId || item.user_id !== membership.user_id);
            renderMemberships();
            setMessage(membershipMessage, `${name.textContent}'s request was denied. Their login and profile remain, and a future request can be reviewed again.`);
          } catch (error) {
            for (const button of actions.querySelectorAll('button')) button.disabled = false;
            setMessage(membershipMessage, error.message, true);
          } finally {
            membershipMutationGate.end();
          }
        });
        actions.append(deny);
      }
      card.append(name, details, actions);
      container.append(card);
    }
  }
  applyActiveMemberFilters();
  refreshSegmentPlayerOptions();
}

activeMemberSearch.addEventListener('input', applyActiveMemberFilters);
activeMemberTeamFilter.addEventListener('change', applyActiveMemberFilters);
activeMemberRoleFilter.addEventListener('change', applyActiveMemberFilters);

async function refreshMembershipRoster() {
  if (!adminData) return;
  if (membershipRosterRefreshPromise) return membershipRosterRefreshPromise;
  if (membershipMutationGate.active) {
    setMessage(membershipMessage, 'Wait for the current membership change to finish before refreshing.');
    return;
  }
  if (membershipManagement.querySelector('[data-dirty="true"]')) {
    setMessage(membershipMessage, 'Save the team or handicap edit before refreshing membership requests.', true);
    return;
  }
  refreshMembershipsButton.disabled = true;
  membershipManagement.inert = true;
  setMessage(membershipMessage, 'Refreshing membership requests…');
  membershipRosterRefreshPromise = (async () => {
    const freshData = await loadMembershipRosterData();
    if (pinnedEdition) Object.assign(freshData,pinAdminData(freshData,pinnedEdition));
    adminData.tournaments = freshData.tournaments;
    adminData.memberships = freshData.memberships;
    syncScorecardAccess();
    renderMatchPlanAccess();
    refreshSegmentPlayerOptions();
    renderMemberships();
    setMessage(membershipMessage, 'Membership requests refreshed.');
  })();
  try {
    return await membershipRosterRefreshPromise;
  } catch (error) {
    setMessage(membershipMessage, error.message, true);
  } finally {
    membershipRosterRefreshPromise = null;
    membershipManagement.inert = false;
    refreshMembershipsButton.disabled = false;
  }
}

refreshMembershipsButton.addEventListener('click', refreshMembershipRoster);
window.addEventListener('focus', () => {
  if (!document.hidden && !document.activeElement?.closest('#membershipManagement')) refreshMembershipRoster();
});

function renderRuleEditor(selectedRuleId = '') {
  const tournamentId = document.querySelector('#ruleTournament').value;
  const rules = adminData.rules
    .filter(rule => rule.tournament_id === tournamentId && rule.active)
    .sort((a, b) => Number(a.sort_order) - Number(b.sort_order)
      || a.created_at.localeCompare(b.created_at)
      || a.id.localeCompare(b.id));
  const selectedRule = rules.find(rule => rule.id === selectedRuleId) ?? null;

  rulePublishedList.replaceChildren();
  if (!rules.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-panel';
    empty.textContent = 'No rules are currently published.';
    rulePublishedList.append(empty);
  } else {
    rules.forEach((rule, index) => {
      const card = document.createElement('article');
      card.className = 'approval-card';
      const title = document.createElement('strong');
      title.textContent = `${index + 1}. ${rule.title}`;
      const body = document.createElement('span');
      body.textContent = rule.body;
      card.append(title, body);
      rulePublishedList.append(card);
    });
  }

  ruleExisting.replaceChildren(
    new Option('Add a new rule', ''),
    ...rules.map((rule, index) => new Option(`${index + 1}. ${rule.title}`, rule.id)),
  );
  ruleExisting.value = selectedRule?.id ?? '';

  const remainingRules = rules.filter(rule => rule.id !== selectedRule?.id);
  const positions = Array.from({ length: remainingRules.length + 1 }, (_, index) => {
    const position = index + 1;
    const label = position === 1
      ? '1 — First'
      : `${position} — After “${remainingRules[position - 2].title}”`;
    return new Option(label, String(position));
  });
  ruleSortOrder.replaceChildren(...positions);

  ruleForm.elements.ruleId.value = selectedRule?.id ?? '';
  ruleForm.elements.title.value = selectedRule?.title ?? '';
  ruleForm.elements.body.value = selectedRule?.body ?? '';
  const currentPosition = selectedRule ? rules.findIndex(rule => rule.id === selectedRule.id) + 1 : positions.length;
  ruleSortOrder.value = String(currentPosition);
  ruleForm.querySelector('button[type="submit"]').textContent = selectedRule ? 'Update rule' : 'Publish rule';
}

function completionPhrase(tournament) {
  return `COMPLETE ${tournament.edition_year} HEREFORD CUP`;
}

let completionCompetition;
const completingTournaments = new Set();
const completionFeedback = new Map(); // Keep a late receipt or warning with its source, never the current picker.
const unknownPublication = 'No matching publication receipt. The request may have completed. Select Refresh competition status before trying again.';
function applyPublishedArchive(tournament, row) {
  const source = adminData.tournaments.find(t => t.id === tournament.id);
  if (source) source.status = 'complete';
  const edition = adminData.legacyEditions.find(e => e.id === row.id);
  if (edition) Object.assign(edition, row); // The receipt has no nested results/photos; preserve them until readback.
  else adminData.legacyEditions.push(row);
  if (texasScrambleTournament.value === tournament.id) setMessage(texasScrambleMessage, syncTexasScrambleControls());
}

// Archive replay used to refresh every open form. Preserve the selected Texas lineup's play lock without replacing other editions or drafts.
async function refreshOpenLineupLock(tournamentId, id) {
  const selected = () => id && !savingTexasScramble && texasScrambleTournament.value === tournamentId && texasScrambleSavedSession.value === id;
  if (!selected()) return;
  try {
    const latest = await loadAdminData();
    if (!selected()) return;
    const matchesSelection = s => s.tournament_id === tournamentId && s.id === id;
    const reason = scrambleLockReason(latest, tournamentId, id);
    if (reason) scrambleReadbackLocks.set(id, reason); else scrambleReadbackLocks.delete(id);
    adminData.scrambleSessions = [...adminData.scrambleSessions.filter(s => !matchesSelection(s)), ...latest.scrambleSessions.filter(matchesSelection)];
    populateTexasScramblePlanner({ preserveDraft: true });
  } catch {
    if (selected()) { holdUnverifiedScramble(id); setMessage(texasScrambleMessage, syncTexasScrambleControls(), true); }
  }
}

async function readCompletionBack(tournament, feedback, client) {
  try {
    client ??= await getSupabase();
    const [source, edition] = await Promise.all([
      client.from('tournaments').select('id,edition_year,status').eq('id', tournament.id).maybeSingle(),
      client.from('legacy_editions').select('*,legacy_results(*),legacy_photos(*)').eq('source_tournament_id', tournament.id).maybeSingle(),
    ]);
    if (completionFeedback.get(tournament.id) !== feedback || !feedback.needsRead) return;
    if (source.error || edition.error || source.data?.id !== tournament.id || source.data.edition_year !== tournament.edition_year) throw new Error('Unverified tournament');
    if (source.data.status === 'complete' && isPublishedArchive(tournament, edition.data, feedback.expectedId, adminData.legacyEditions)) {
      applyPublishedArchive(tournament, edition.data);
      populateLegacyChoices();
      if (legacyEditionSelect.value === edition.data.id) hydrateLegacyEdition();
      // Publication is independently visible; only a replay receipt verifies archive integrity.
      feedback.text = feedback.success ?? 'Past Trips publication confirmed for this tournament. You can now verify the completed archive.';
    } else if (feedback.uncertain && !feedback.replay && ['open','live'].includes(source.data.status) && edition.data === null) {
      feedback.text = 'No published archive was found for this open tournament. Review the results and retype the confirmation to try again.';
    } else throw new Error('Unverified archive');
    if (feedback.uncertain && completionTournament.value === tournament.id) completionConfirmation.value = '';
    Object.assign(feedback, { needsRead: false, uncertain: false, warning: false });
  } catch {
    if (feedback.needsRead) {
      feedback.text = feedback.success ? `${feedback.success} Archive details could not be refreshed. Select Refresh competition status to check again.` : unknownPublication;
      feedback.warning = true;
    }
  }
}

function completionState(tournament, summary = completionCompetition) {
  if (tournament) {
    if (summary?.id !== tournament.id || summary.state === 'loading') return { ready: false, text: 'Checking organizer access and competition results…' };
    if (summary.state === 'denied') return { ready: false, text: 'Only an administrator of this tournament can publish or verify its archive.' };
    if (summary.state !== 'ready') return { ready: false, text: `${summary.authorized ? 'Competition results' : 'Organizer access'} could not be verified. Select Refresh competition status to retry.` };
    if (completionFeedback.get(tournament.id)?.uncertain) return { ready: false, text: 'Publication has not been confirmed. Refresh competition status before continuing.' };
  }
  return tournamentCompletionReadiness({ tournament, matches: adminData.matches, editions: adminData.legacyEditions, competition: summary?.data });
}

async function refreshCompletionCompetition() {
  const id = completionTournament.value;
  if (!id || !adminData || adminContent.hidden) return;
  const check = { id, state: 'loading', data: null };
  completionCompetition = check;
  renderTournamentCompletion();
  try {
    const client = await getSupabase();
    check.authorized = await isEditionOrganizer(client, id);
    const tournament = adminData.tournaments.find(t => t.id === id);
    const feedback = completionFeedback.get(id);
    if (check.authorized && feedback?.needsRead) await readCompletionBack(tournament, feedback, client);
    if (check.authorized && tournament?.status !== 'complete') {
      check.data = await readCompetitionSummary(client, id);
    }
    if (check.data?.event_count && !check.data.pending_count && !check.data.blue && !check.data.white
        && !adminData.matches.some(match => match.tournament_id === id)) {
      // Only a zero-point, extras-only edition is ambiguous. A real no-award
      // tied nine has a source row; a cancelled or exhibition-only contest does not.
      const reads = await Promise.all(['pair_scramble_cup_rows','skills_cup_rows'].map(name =>
        client.from(name).select('source_id').eq('tournament_id', id).limit(1)));
      if (reads.some(r => r.error || !Array.isArray(r.data))) throw new Error('Result rows unavailable.');
      check.data.hasResults = reads.some(r => r.data.length > 0);
    }
    check.state = check.authorized ? 'ready' : 'denied';
  } catch { check.state = 'unavailable'; }
  if (completionCompetition === check && completionTournament.value === id) renderTournamentCompletion();
  return check;
}

function renderTournamentCompletion() {
  const selectedId = completionTournament.value;
  const tournaments = adminData.tournaments.filter(tournament => (!completionEdition || completionEdition === tournament.id) && ['open', 'live', 'complete'].includes(tournament.status));
  completionTournament.replaceChildren(
    new Option('Select a tournament', ''),
    ...tournaments.map(tournament => new Option(`${tournament.name} · ${tournament.edition_year} · ${tournament.status}`, tournament.id)),
  );
  completionTournament.value = tournaments.some(tournament => tournament.id === selectedId)
    ? selectedId
    : (tournaments.find(tournament => tournament.status !== 'complete')?.id ?? tournaments[0]?.id ?? '');
  const tournament = tournaments.find(item => item.id === completionTournament.value);
  const readiness = completionState(tournament);
  completionReadiness.textContent = readiness.ready && tournament
    ? `${readiness.text} Type ${completionPhrase(tournament)} exactly to continue.`
    : readiness.text;
  completionConfirmation.placeholder = tournament ? completionPhrase(tournament) : '';
  const submitButton = tournamentCompletionForm.querySelector('button[type="submit"]');
  tournamentCompletionForm.setAttribute('aria-busy', String(completingTournaments.has(tournament?.id)));
  submitButton.textContent = tournament?.status === 'complete' ? 'Verify completed archive' : 'Complete tournament and publish Past Trips';
  submitButton.disabled = completingTournaments.has(tournament?.id) || !readiness.ready || completionConfirmation.value.trim() !== (tournament ? completionPhrase(tournament) : '');
  const feedback = completionFeedback.get(tournament?.id);
  setMessage(document.querySelector('#completionMessage'), feedback?.text ?? '', feedback?.warning);
}

function populateResultMatchChoices() {
  const selectedResultMatchId = resultMatch.value;
  resultMatch.replaceChildren(
    new Option('Select a match', ''),
    ...adminData.matches.filter(match => (!scorecardEdition || match.tournament_id===scorecardEdition) && ['scheduled', 'live', 'final'].includes(match.status)).map(match => new Option(match.name, match.id)),
  );
  if ([...resultMatch.options].some(option => option.value === selectedResultMatchId)) {
    resultMatch.value = selectedResultMatchId;
    syncScorecardAccess();
    return; // Keep the surviving match's result and correction drafts mounted.
  }
  if (scoreCorrectionDialog.hasAttribute('open') && correctionEditor.matchId === selectedResultMatchId) closeScoreCorrectionDialog();
  resultMatch.dispatchEvent(new Event('change'));
  setMessage(document.querySelector('#resultMessage'), 'The selected match is no longer available. Select another match for results or corrections.');
}

function populateAdminChoices() {
  const planTournamentId = activeTournamentId();
  const tournamentSelects = ['#matchTournament', '#ruleTournament', '#commentaryTournament'].map(selector => document.querySelector(selector));
  for (const select of tournamentSelects) {
    const choices = select === matchPlanForm.elements.tournamentId
      ? adminData.tournaments.filter(t => canAdministerMatch({tournament_id:t.id})) : adminData.tournaments;
    select.replaceChildren(...choices.map(tournament => new Option(`${tournament.name} · ${tournament.edition_year}`, tournament.id)));
  }
  if (planTournamentId) matchPlanForm.elements.tournamentId.value = planTournamentId;
  if (!matchPlanSaving && !matchPlanNeedsReload) {
    populateMatchPlanOptions(matchPlanExisting.value);
    renderMatchPlanAccess();
  }
  renderRuleEditor();
  populateTexasScramblePlanner({ preserveDraft: true });
  const commentaryMatch = document.querySelector('#commentaryMatch');
  commentaryMatch.replaceChildren(
    new Option('Select a finalized match', ''),
    ...adminData.matches.filter(match => match.status === 'final').map(match => new Option(match.name, match.id)),
  );
  populateResultMatchChoices();
  populateLegacyChoices();
  renderTournamentCompletion();
}

function canAdministerMatch(match) {
  return match && (globalAdministrator || match.tournament_id && adminData.memberships.some(member => member.tournament_id === match.tournament_id
    && member.user_id === session.user.id && member.status === 'active' && member.role === 'admin'));
}

function correctionRestriction(match) {
  if (!match) return '';
  if (unverifiedScorecards.has(match.id)) return 'This scorecard could not be verified. Reopen its exact link before editing.';
  if (!canAdministerMatch(match)) return 'Only an administrator of this tournament can correct its scores.';
  if (!['scheduled', 'live', 'final'].includes(match.status)) return 'This match is closed to corrections.';
  if (!match.tournament_id) return ''; // A global administrator can still correct a pre-edition match.
  const status = adminData.tournaments.find(item => item.id === match.tournament_id)?.status;
  if (!['setup', 'open', 'live'].includes(status) || (match.tournaments && !['setup', 'open', 'live'].includes(match.tournaments.status))
    || adminData.legacyEditions.some(edition => edition.source_tournament_id === match.tournament_id)) {
    return 'This tournament is closed to corrections. Submitted scores are read-only.';
  }
  return '';
}

function updateCorrectionAccess(match) {
  const reason = correctionRestriction(listedScorecardMatch()) || correctionRestriction(match);
  if (scorecardView) scorecardView.restriction = reason;
  openScoreCorrection.disabled = !match || Boolean(reason);
  scorecardMore.hidden = openScoreCorrection.disabled;
  document.querySelector('#selectedScorecard').hidden = !canAdministerMatch(match);
  setMessage(resultMessage, reason);
  return reason;
}

function syncScorecardAccess() {
  const view = scorecardView;
  const match = listedScorecardMatch();
  if (!view?.matchId || match?.id !== view.matchId) return;
  if ((correctionRestriction(match) || correctionRestriction(view.detail)) !== view.restriction) {
    resultMatch.dispatchEvent(new Event('change'));
  } else if (view.listed !== match) {
    // The planner replaced its snapshot; keep its and the manual result's drafts mounted.
    view.listed = match;
    renderSubmittedHoles();
    if (match.match_segments?.some(isSharedSegment)) void loadSharedSnapshot(view);
  }
}

function populateCorrectionRounds(matchId) {
  const rounds = adminData.rounds.filter(round => round.match_id === matchId);
  correctionRound.replaceChildren(
    new Option('Select a player round', ''),
    ...rounds.map(round => new Option(
      `${round.profiles?.display_name || 'Player'} · ${round.courses?.name || 'Course'} · ${round.tees?.name || 'Tee'}`,
      round.id,
    )),
  );
  return rounds.length;
}

function hydrateCommentarySettings() {
  const settings = adminData.settings.find(item => item.tournament_id === commentaryTournament.value);
  commentarySettingsForm.elements.enabled.checked = settings?.enabled ?? false;
  commentarySettingsForm.elements.tone.value = settings?.tone ?? 'savage';
  commentarySettingsForm.elements.timing.value = settings?.timing ?? 'post_match';
  commentarySettingsForm.elements.maxCharacters.value = settings?.max_characters ?? 600;
}

function isManualFoursomes(segment) {
  return segment.format === 'foursomes' && (segment.entry_mode == null || segment.entry_mode === 'individual_scores');
}

function requiresManualTeamResult(match) {
  return ['scheduled', 'live'].includes(match?.status)
    && match.match_segments?.some(segment => isManualFoursomes(segment) && segment.status !== 'final');
}

function resultSnapshotLabel(audit, prefix, segment) {
  const status = audit[`${prefix}_status`];
  if (!status) return 'Not previously logged';
  if (status !== 'final') return status.charAt(0).toUpperCase() + status.slice(1);
  const differential = Number(audit[`${prefix}_differential`] ?? 0);
  const holesPlayed = Number(audit[`${prefix}_holes_played`] ?? 0);
  const totalHoles = segment ? Number(segment.end_hole) - Number(segment.start_hole) + 1 : 18;
  return formatMatchStatus({ differential, holesPlayed }, totalHoles);
}

function renderResultAuditHistory() {
  resultAuditHistory.replaceChildren();
  const match = adminData.matches.find(item => item.id === resultMatch.value);
  if (!match) {
    const empty = document.createElement('p');
    empty.className = 'empty-panel';
    empty.textContent = 'Select a match to view its authoritative result history.';
    resultAuditHistory.append(empty);
    return;
  }

  const audits = (adminData.resultAudits ?? []).filter(audit => audit.match_id === match.id);
  if (!audits.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-panel';
    empty.textContent = 'No authoritative result changes have been logged for this match.';
    resultAuditHistory.append(empty);
    return;
  }

  const actionLabels = {
    baseline: 'Audit baseline',
    finalized: 'Result finalized',
    recalculated: 'Result recalculated',
  };
  for (const audit of audits) {
    const segment = match.match_segments?.find(item => item.id === audit.segment_id);
    const card = document.createElement('article');
    card.className = 'result-audit-entry';

    const heading = document.createElement('div');
    heading.className = 'result-audit-entry-head';
    const title = document.createElement('strong');
    const segmentLabel = segment
      ? `Holes ${segment.start_hole}–${segment.end_hole} · ${segment.format.replaceAll('_', ' ')}`
      : 'Archived segment';
    title.textContent = `${actionLabels[audit.action] ?? 'Result updated'} · ${segmentLabel}`;
    const timestamp = document.createElement('time');
    timestamp.dateTime = audit.changed_at;
    timestamp.textContent = new Date(audit.changed_at).toLocaleString();
    heading.append(title, timestamp);

    const transition = document.createElement('p');
    transition.className = 'result-audit-transition';
    const before = resultSnapshotLabel(audit, 'old', segment);
    const after = resultSnapshotLabel(audit, 'new', segment);
    transition.textContent = audit.action === 'baseline' ? after : `${before} → ${after}`;

    const reason = document.createElement('p');
    reason.textContent = audit.change_reason;
    const actor = document.createElement('small');
    actor.textContent = audit.actor_display_name
      ? `Changed by ${audit.actor_display_name}`
      : audit.changed_by
        ? 'Changed by an administrator (name unavailable)'
        : audit.action === 'baseline' ? 'System baseline' : 'System-authorized update';

    card.append(heading, transition, reason, actor);
    resultAuditHistory.append(card);
  }
}

async function refreshResultAuditHistory(matchId) {
  const request = ++resultHistoryRequest;
  const latest = await loadMatchResultAudits(matchId);
  if (request !== resultHistoryRequest || resultMatch.value !== matchId || !canAdministerMatch(listedScorecardMatch())) return;
  adminData.resultAudits = [
    ...(adminData.resultAudits ?? []).filter(audit => audit.match_id !== matchId),
    ...latest,
  ];
  renderResultAuditHistory();
}

async function refreshTeamCorrectionHistory(match) {
  const request = ++teamHistoryRequest;
  const panel = document.querySelector('#teamCorrectionLog');
  panel.hidden = !match?.match_segments?.some(isSharedSegment) || !canAdministerMatch(match);
  teamCorrectionHistory.replaceChildren();
  if (panel.hidden) return '';
  teamCorrectionHistory.textContent = 'Loading shared score corrections…';
  try {
    const audits = await loadTeamCorrectionAudits(match.id);
    if (request !== teamHistoryRequest || resultMatch.value !== match.id) return '';
    const squads = match.correctionSquads ?? adminData.scrambleSessions.flatMap(session => session.texas_scramble_squads);
    renderTeamCorrectionAudits(teamCorrectionHistory, audits.filter(row => row.match_id === match.id), squads.filter(squad => squad.match_id === match.id));
    return '';
  } catch (error) {
    if (request !== teamHistoryRequest || resultMatch.value !== match.id) return '';
    const warning = `Team correction history refresh failed: ${error.message}`;
    teamCorrectionHistory.textContent = warning;
    return warning;
  }
}

function renderResultSegments(keepManualInputs = false) {
  const match = currentScorecardMatch();
  const drafts = scorecardView?.manualDrafts;
  const inputs = new Map();
  if (keepManualInputs) for (const input of resultSegmentRows.querySelectorAll('input[type=number]')) {
    inputs.set(`${input.closest('[data-segment-id]').dataset.segmentId}:${input.name}`,input);
  }
  const manual = requiresManualTeamResult(match) && !correctionRestriction(match) && !correctionRestriction(listedScorecardMatch());
  const rows = [];
  let ready = Boolean(match?.match_segments?.length);
  for (const segment of match?.match_segments ?? []) {
    const card = document.createElement('fieldset');
    card.className = 'scorecard-result';
    card.dataset.segmentId = segment.id;
    const legend = document.createElement('legend');
    legend.textContent = `Holes ${segment.start_hole}–${segment.end_hole} · ${segment.format} · ${segment.scoring_mode} · ${segment.point_value} pts`;
    card.append(legend);
    const total = segment.end_hole - segment.start_hole + 1;
    const derived = deriveSegmentResult({ segment, rounds: adminData.rounds });
    const recorded = segment.status === 'final';
    const needsInput = !recorded && isManualFoursomes(segment) && manual;
    const settled = recorded || derived.mode === 'automatic';
    card.dataset.resultReady = String(Boolean(settled || needsInput));
    if (!settled && !needsInput) ready = false;
    const title = document.createElement('strong');
    const note = document.createElement('small');
    if (settled) {
      const differential = recorded ? Number(segment.differential) : derived.differential;
      const holesPlayed = recorded ? Number(segment.holes_played) : derived.holes_played;
      title.textContent = recorded && segment.format !== 'scramble' ? formatMatchStatus({ differential, holesPlayed }, total) : derived.label;
      note.textContent = isManualFoursomes(segment) ? 'Recorded Foursomes result.' : isSharedSegment(segment)
        ? 'Official result from the submitted shared scorecard.' : 'Calculated automatically from submitted hole-by-hole scores.';
      for (const [name, value] of [['differential', differential], ['holesPlayed', holesPlayed]]) {
        const input = document.createElement('input');
        Object.assign(input, { name, value, type: 'hidden' });
        card.append(input);
      }
    } else if (needsInput) {
      const fields = document.createElement('div');
      fields.className = 'scorecard-manual';
      for (const [label, name, min, value] of [ ['Match-play differential (Blue + / White −)', 'differential', -total, segment.differential ?? 0],
        ['Holes played', 'holesPlayed', 1, segment.holes_played || total] ]) {
        const wrapper = document.createElement('label');
        wrapper.textContent = label;
        const key = `${segment.id}:${name}`;
        const input = inputs.get(key) ?? document.createElement('input');
        Object.assign(input, { name, type: 'number', required: true, min, max: total, value: drafts?.get(key) ?? value });
        if (!inputs.has(key)) input.addEventListener('input', () => drafts.set(key, input.value));
        wrapper.append(input);
        fields.append(wrapper);
      }
      card.append(fields);
      note.textContent = derived.reason;
    } else {
      title.textContent = isSharedSegment(segment) ? 'Waiting for shared entries' : 'Waiting for completed scorecards';
      note.textContent = derived.reason;
    }
    const rule = matchStrokeRule(segment);
    if (rule) note.append(` ${rule}`);
    card.append(title, ' ', note);
    rows.push(card);
  }
  resultSegmentRows.replaceChildren(...rows);
  const submitButton = resultFinalizationForm.querySelector('button[type="submit"]');
  submitButton.hidden = !manual;
  submitButton.disabled = !manual || !ready || finalizingMatches.has(match?.id);
}

function renderCommentaryApprovals(changedId) {
  const container = document.querySelector('#commentaryApprovalList');
  // A score edit can regenerate one recap while an unrelated draft is still mounted.
  if (!changedId) container.replaceChildren();
  const previous = changedId && [...container.children].find(el => el.dataset.commentaryId === changedId);
  const manageable = adminData.commentaries.filter(commentary => ['draft', 'approved'].includes(commentary.status));
  if (!manageable.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-panel';
    empty.textContent = 'No commentary is waiting for review.';
    container.append(empty);
    return;
  }
  for (const commentary of manageable) {
    if (changedId && commentary.id !== changedId) continue;
    const card = document.createElement('article');
    card.dataset.commentaryId = commentary.id;
    card.className = 'approval-card';
    const title = document.createElement('strong');
    title.textContent = `${commentary.matches?.name || 'Match commentary'} · ${commentary.status}`;
    const copy = document.createElement('textarea');
    copy.value = commentary.commentary;
    copy.maxLength = 2000;
    copy.rows = 4;
    copy.readOnly = true;
    copy.setAttribute('aria-label', `Edit commentary for ${commentary.matches?.name || 'match'}`);
    const actions = document.createElement('div');
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'button';
    edit.textContent = 'Edit';
    edit.addEventListener('click', async () => {
      if (copy.readOnly) {
        copy.readOnly = false;
        copy.focus();
        edit.textContent = 'Save edit';
        return;
      }
      const saved = await updateCommentaryText({ commentaryId: commentary.id, commentary: copy.value });
      adminData.commentaries = adminData.commentaries.map(item => item.id === commentary.id ? { ...item, ...saved } : item);
      renderCommentaryApprovals();
    });
    actions.append(edit);
    const statuses = commentary.status === 'draft' ? [['Approve', 'approved'], ['Hide', 'hidden']] : [['Hide', 'hidden']];
    for (const [label, status] of statuses) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = status === 'approved' ? 'button button-primary' : 'button';
      button.textContent = label;
      button.addEventListener('click', async () => {
        const saved = await updateCommentaryStatus({ commentaryId: commentary.id, status });
        adminData.commentaries = adminData.commentaries.map(item => item.id === commentary.id ? { ...item, ...saved } : item);
        renderCommentaryApprovals();
      });
      actions.append(button);
    }
    card.append(title, copy, actions);
    if (!changedId) container.append(card);
    else if (previous) previous.replaceWith(card);
    else { container.querySelector('.empty-panel')?.remove(); container.prepend(card); }
  }
}

function upsertCommentaryById(commentaries, commentary) {
  return [commentary, ...commentaries.filter(item => item.id !== commentary.id)];
}

for (const tab of legacyTabs) {
  tab.addEventListener('click', () => activateLegacyTab(tab.dataset.legacyTab));
  tab.addEventListener('keydown', event => {
    const currentIndex = legacyTabs.indexOf(tab);
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % legacyTabs.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + legacyTabs.length) % legacyTabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = legacyTabs.length - 1;
    else return;
    event.preventDefault();
    activateLegacyTab(legacyTabs[nextIndex].dataset.legacyTab, { focus: true });
  });
}
activateLegacyTab('edition');

courseForm.addEventListener('submit', async event => {
  event.preventDefault();
  setMessage(courseMessage, 'Saving…');
  try {
    const data = new FormData(courseForm);
    const holes = Array.from({ length: 18 }, (_, index) => ({ hole_number: index + 1, par: data.get(`hole-${index + 1}-par`), stroke_index: data.get(`hole-${index + 1}-si`), yardage: data.get(`hole-${index + 1}-yards`) }));
    if (new Set(holes.map(hole => Number(hole.stroke_index))).size !== 18) throw new Error('Each stroke index from 1 through 18 must be used once.');
    await saveCourseWithTee({ userId: session.user.id, course: { name: data.get('courseName'), location: data.get('location') }, tee: { name: data.get('teeName'), rating: optionalNumber(data.get('rating')), slope: optionalNumber(data.get('slope')), par: data.get('par'), yardage: data.get('yardage') }, holes });
    setMessage(courseMessage, 'Course and tee saved.');
    courseForm.reset();
  } catch (error) { setMessage(courseMessage, error.message, true); }
});

document.querySelector('#addSegment').addEventListener('click', () => { planDirty = structureEdited = true; addSegment(); renderMatchPlanAccess(); });
document.querySelector('#matchSetupTee').addEventListener('click', ({currentTarget}) => {
  if (currentTarget.disabled || currentTarget.hidden) return;
  sideSetupRequested = !sideSetupRequested;
  planDirty = true;
  renderMatchPlanAccess();
});
matchPlanForm.addEventListener('input', ({target}) => {
  if (target === matchPlanExisting || target === matchPlanForm.elements.tournamentId) return;
  planDirty = true;
  if (target !== matchPlanForm.elements.matchName) structureEdited = true;
});
matchPlanForm.addEventListener('change', ({target}) => {
  if (target.matches('#matchCourse, [name=format], [name=entryMode]')) renderMatchPlanAccess();
});
matchPlanForm.elements.startsAt.addEventListener('input', renderMatchPlanAccess);
function allowPlanSwitch(picker, previous) {
  if (picker.value === previous) return false;
  if (matchPlanSaving || matchPlanNeedsReload || planDirty && (isCup2027(openedPlanEdition) || isCup2027(planTournament()))
    && !confirm('Discard the unsaved changes to this match plan?')) {
    picker.value = previous;
    return false;
  }
  return true;
}
matchPlanExisting.addEventListener('change', () => {
  if (allowPlanSwitch(matchPlanExisting, editingMatch?.id ?? '')) openMatchPlan();
});
matchPlanForm.elements.tournamentId.addEventListener('change', ({currentTarget}) => {
  if (!allowPlanSwitch(currentTarget, openedPlanEdition?.id ?? '')) return;
  const keepNewDetails = !editingMatch && !matchPlanExisting.value && !isCup2027(openedPlanEdition) && !isCup2027(planTournament());
  populateMatchPlanOptions();
  openMatchPlan({ keepNewDetails });
});

function editableMatchPlanPayload() {
  const fields = matchPlanForm.elements;
  const segments = collectSegments();
  const nativeSegments = rpcSegments(segments);
  const cupError = newCupPlanEntryError(planTournament(), editingMatch, nativeSegments) || (editingCupPlan() || sideSetupRequested) && cupNineError(segments);
  if (cupError) throw new Error(cupError);
  const errors = validateSegments(segments, singleNineBounds(planTournament(), segments));
  if (errors.length) throw new Error(errors[0]);
  const startsAt = fields.startsAt.value;
  return { match: {
    ...(editingMatch && { id: editingMatch.id }), name: fields.matchName.value, session: fields.session.value,
    starts_at: editingMatch && startsAt === easternDateTimeInput(editingMatch.starts_at)
      ? editingMatch.starts_at : (startsAt ? easternDateTimeToIso(startsAt) : null),
    course_id: fields.courseId.value || null, tournament_id: activeTournamentId(), status: editingMatch?.status ?? 'scheduled',
  }, segments: nativeSegments };
}

matchPlanForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (matchPlanSaving || matchPlanNeedsReload) return;
  matchPlanSaving = true;
  renderMatchPlanAccess();
  let renameBound = false;
  let awaitingCupReceipt = false;
  try {
    const fields = matchPlanForm.elements;
    const tournamentId = activeTournamentId();
    const readOnlyReason = matchPlanReadOnlyReason();
    if (readOnlyReason) throw new Error(readOnlyReason);
    if (tournamentId !== openedPlanEdition?.id || matchPlanExisting.value !== (editingMatch?.id ?? '') || (editingMatch && editingMatch.tournament_id !== tournamentId)) {
      throw new Error('Select the match plan again before saving.');
    }
    const renameOnly = nameOnlyAtOpen || isCup2027(openedPlanEdition) && editingMatch && !sideSetupRequested && !structureEdited;
    renameBound = Boolean(renameOnly && isCup2027(openedPlanEdition) && editingMatch?.cup_tee_id);
    const payload = renameBound
      ? { match: { intent: 'rename', id: editingMatch.id, tournament_id: tournamentId, name: fields.matchName.value.trim() }, segments: [] }
      : renameOnly ? renameMatchPlanPayload(editingMatch, fields.matchName.value) : editableMatchPlanPayload();
    if (renameBound) awaitingCupReceipt = true;
    else if (needsCupTee(payload.segments)) {
      if (!individualCupNines(payload.segments)) throw new Error('Side scoring requires individual gross scores on every Singles or Best Ball nine.');
      payload.cupTeeId = cupPlanTee.checkedId(tournamentId, payload.match.course_id, playingDate());
      if (sideSetupRequested) payload.match.enable_side_scoring = true;
      awaitingCupReceipt = true;
    } else if (!globalAdministrator) throw new Error('Saving the original scoring mode requires a global administrator.');
    setMessage(matchPlanMessage, 'Saving…');
    const savedId = await saveMatchPlan(payload);
    awaitingCupReceipt = false;
    // The write has committed. A failed readback must never leave an insert-ready form behind.
    matchPlanNeedsReload = true;
    if (!savedId || (editingMatch && savedId !== editingMatch.id)) throw new Error('The server did not return the expected match ID.');
    if (!editingMatch) {
      matchPlanExisting.add(new Option(fields.matchName.value, savedId));
      matchPlanExisting.value = savedId;
    }
    const refreshed = await loadTournamentMatchPlans(tournamentId);
    adminData.matches = [...adminData.matches.filter(match => match.tournament_id !== tournamentId), ...refreshed];
    const saved = tournamentMatchPlans().find(match => match.id === savedId);
    if (!saved) throw new Error('The saved match is not in the refreshed plans.');
    if (renameBound) {
      if (saved.name !== payload.match.name || !saved.course_id || !saved.cup_tee_id) throw new Error('The refreshed name or scorecard binding does not match.');
    } else if (isCup2027(planTournament()) && ((saved.cup_tee_id ?? null) !== (payload.cupTeeId ?? null)
      || payload.cupTeeId && saved.course_id !== payload.match.course_id)) throw new Error('The saved course and tee do not match this plan. Reload before editing.');
    populateMatchPlanOptions(savedId);
    openMatchPlan();
    populateResultMatchChoices();
    matchPlanNeedsReload = false;
    setMessage(matchPlanMessage, 'Match plan saved.');
  } catch (error) {
    const uncertain = awaitingCupReceipt && !/^(P000[12]|42501|22[0-9A-Z]{3}|23[0-9A-Z]{3})$/.test(error?.code ?? '');
    if (uncertain) matchPlanNeedsReload = true;
    if (renameBound && matchPlanNeedsReload) {
      setMessage(matchPlanMessage, `The rename could not be verified. Reload and reopen the match plan. ${error.message}`, true);
    } else if (uncertain) {
      setMessage(matchPlanMessage, 'The match plan may have saved. Reload and check the match list before trying again.', true);
    } else setMessage(matchPlanMessage, matchPlanNeedsReload ? `Match plan saved, but it could not be reloaded: ${error.message}` : error.message, true);
  } finally {
    matchPlanSaving = false;
    renderMatchPlanAccess();
  }
});

texasScrambleCourse.addEventListener('change', () => populateTexasScrambleTees('', {suggest:true}));
texasScrambleForm.elements.startsAt.addEventListener('input', () => {
  if (isCup2027(adminData?.tournaments.find(t => t.id === texasScrambleTournament.value))) populateTexasScrambleTees(texasScrambleTee.value);
});
texasScrambleForm.addEventListener('input', ({ target }) => {
  if (target !== texasScrambleTournament && target !== texasScrambleSavedSession) scrambleDraftDirty = true;
});
texasScrambleTournament.addEventListener('change', () => populateTexasScramblePlanner({ sessionId: '' }));
texasScrambleSavedSession.addEventListener('change', hydrateTexasScramblePlanner);
texasScrambleForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (savingTexasScramble) return;
  const tournamentId = texasScrambleTournament.value;
  const session = selectedScrambleSession();
  let savedId, venueRequest;
  try {
    const reason = texasScrambleLock();
    if (reason) throw new Error(reason);
    const plan = collectTexasScramblePlan(tournamentId, session);
    const official = isCup2027(adminData.tournaments.find(t => t.id === tournamentId));
    const firstVenue = official && isFirstVenueOnly(session, plan);
    if (official && !firstVenue && plan.session.required_tee_shots !== 4) throw new Error('A rebuilt Cup lineup requires four drives per player. To keep the saved drive rule, change only its first course and tee.');
    savingTexasScramble = true;
    syncTexasScrambleControls();
    setMessage(texasScrambleMessage, 'Saving…');
    const matchesVenue = s => s?.id === session.id && s.tournament_id === tournamentId && s.status === 'live'
      && s.course_id === plan.session.course_id && s.tee_id === plan.session.tee_id && s.required_tee_shots === plan.session.required_tee_shots;
    if (firstVenue) {
      venueRequest = {tournamentId,sessionId:session.id,expectedUpdatedAt:scrambleDraftVersion,courseId:plan.session.course_id,teeId:plan.session.tee_id};
      if (!matchesVenue(await setCupTexasVenue(venueRequest))) throw new Error('Unexpected venue receipt.');
      savedId = session.id;
    } else savedId = await saveTexasScramblePlan(plan);
    await reloadTexasScrambleData();
    if (firstVenue && !matchesVenue(adminData.scrambleSessions.find(s => s.id === savedId))) throw new Error('The saved venue could not be verified.');
    populateTexasScramblePlanner({ tournamentId, sessionId: savedId });
    populateResultMatchChoices();
    setMessage(texasScrambleMessage, `Texas Scramble plan saved. ${texasScrambleLock() || 'Players will see their assigned squad in Play.'}`);
  } catch (error) {
    if (savedId) {
      holdUnverifiedScramble(savedId);
      setMessage(texasScrambleMessage, `Texas Scramble plan saved, but readback failed. Reload the page before editing: ${error.message}`, true);
      return;
    }
    if (venueRequest) {
      holdUnverifiedScramble(session.id);
      setMessage(texasScrambleMessage, 'The venue change could not be confirmed. Reload and check the lineup before trying again.', true);
      return;
    }
    if (savingTexasScramble && session) {
      // Play can start between opening the editor and acquiring the RPC's lock.
      try {
        await reloadTexasScrambleData();
        if (texasScrambleLock()) {
          populateTexasScramblePlanner({ tournamentId, sessionId: session.id });
          return;
        }
      } catch (refreshError) {
        holdUnverifiedScramble(session.id);
        setMessage(texasScrambleMessage, `${error.message}. Reload to verify the lineup: ${refreshError.message}`, true);
        return;
      }
    }
    setMessage(texasScrambleMessage, error.message, true);
  } finally {
    savingTexasScramble = false;
    syncTexasScrambleControls();
  }
});

function listedScorecardMatch() {
  return adminData?.matches.find(match => match.id === resultMatch.value);
}

function currentScorecardMatch() {
  const listed = listedScorecardMatch();
  if (!canAdministerMatch(listed)) return null;
  return scorecardView?.detail?.id === listed.id ? scorecardView.detail : listed;
}

function renderSubmittedHoles(message) {
  let match = currentScorecardMatch();
  if (match && unverifiedScorecards.has(match.id)) return scorecardList.render(null,[],false,correctionRestriction(match));
  const allowEdit = match && !correctionRestriction(match) && !correctionRestriction(listedScorecardMatch());
  if (match && !allowEdit && !scorecardView.detail && match.match_segments?.some(isSharedSegment)) {
    // Closed editions keep their existing read boundary. Never describe a partial snapshot as an empty card.
    match = { ...match, correctionSquads: adminData.scrambleSessions.flatMap(s => s.texas_scramble_squads) };
    message ??= 'This scorecard is read-only.';
  }
  scorecardList.render(match, adminData.rounds, allowEdit, message);
}

function sameScorecardView(view, target) {
  return Boolean(view && view === scorecardView && target.matchId === resultMatch.value && canAdministerMatch(listedScorecardMatch()));
}

function updateResultDependents(match) {
  const recap = document.querySelector('#commentaryMatch');
  if (match.status === 'final' && ![...recap.options].some(o => o.value === match.id)) recap.add(new Option(match.name, match.id));
  renderTournamentCompletion();
}

function canEditHole(target) {
  if (adminContent.hidden || adminContent.inert) return false;
  if (!sameScorecardView(openedHole?.view, target) || !sameSubmittedHole(openedHole.target, target)
    || !scorecardList.has(target) || correctionRestriction(listedScorecardMatch()) || correctionRestriction(currentScorecardMatch())) return false;
  if (target.kind === 'individual') {
    const round = adminData.rounds.find(r => r.id === target.roundId && r.match_id === target.matchId);
    return Boolean(round?.scores?.some(row => sameSubmittedHole(target, { ...target, row })));
  }
  return submittedEntries(currentScorecardMatch()).some(({ type, row }) => sameSubmittedHole(target, { ...target, kind: type, row }));
}

async function saveSelectedHole(api, payload) {
  const target = openedHole?.target;
  const exact = target && (api === correctHoleScore ? target.kind === 'individual' && target.roundId === payload.roundId
    && target.row.id === payload.expectedScoreId && target.row.hole_number === Number(payload.holeNumber) && !payload.deleteScore
    : target.kind === payload.targetType && target.row.id === payload.targetId
      && (target.kind !== 'texas_scramble_hole' || target.row.revision === payload.expectedRevision));
  if (!exact || pendingHole || openedHole.sent || !canEditHole(target)) throw new Error('Reopen the submitted hole on the current scorecard.');
  pendingHole = openedHole;
  try {
    const result = await api(payload);
    pendingHole.sent = true;
    if (result && typeof result === 'object') correctionReceipts.set(result, pendingHole);
    return result;
  } finally { pendingHole = null; }
}

async function openSelectedHole(entry, trigger) {
  if (openingHole || pendingHole || savingCorrection || scoreCorrectionDialog.open) return;
  const { id, hole_number, gross_score, tee_shot_player_id, winner } = entry.row;
  const row = { id, hole_number };
  if (entry.kind === 'match_hole_outcome') row.winner = winner;
  else row.gross_score = gross_score;
  if (entry.kind === 'texas_scramble_hole') Object.assign(row, { tee_shot_player_id, squad_id: entry.row.squad_id, revision: entry.row.revision });
  const target = { ...entry, row };
  openedHole = { view: scorecardView, target };
  if (!canEditHole(target)) return;
  openingHole = true;
  try {
    if (!holeEditor) {
      const { createHoleEditor } = await import('./scorecard-hole-editor.js?v=cup-scoring-1');
      holeEditor = createHoleEditor({ canEdit: canEditHole,
        correctHoleScore: payload => saveSelectedHole(correctHoleScore, payload),
        correctTeamScoreEntry: payload => saveSelectedHole(correctTeamScoreEntry, payload),
        onStale: (target, isOpen) => refreshTexasConflict(target, openedHole?.view, isOpen),
        async onSaved(target, result) {
          // The modal can reject a mismatched receipt rather than call onSaved.
          // Bind readback to this write without keeping other holes locked.
          const receipt = correctionReceipts.get(result);
          correctionReceipts.delete(result);
          const view = sameSubmittedHole(receipt?.target, target) ? receipt.view : null;
          return (await refreshSavedHole(target, result, view, { rpcWarnings: false })).warnings.join(' ');
        },
        notify(message, isError, target) {
          if (sameSubmittedHole(openedHole?.target, target) && sameScorecardView(openedHole.view, target)) setMessage(resultMessage, message, isError);
        },
      });
    }
    if (canEditHole(target) && trigger.isConnected) holeEditor.open(target, trigger);
  } catch (error) {
    if (sameScorecardView(openedHole?.view, target)) setMessage(resultMessage, `Could not open the hole editor: ${error.message}`, true);
  } finally { openingHole = false; }
}

function installScoreResult(view, match, latest) {
  view.detail = latest;
  match.status = latest.status;
  updateResultDependents(match);
  for (const segment of latest.match_segments ?? []) {
    const stored = match.match_segments?.find(s => s.id === segment.id);
    if (stored) for (const field of ['status', 'differential', 'holes_played', 'point_value', 'match_stroke_cap']) stored[field] = segment[field];
  }
}

// Read-only: no repeat correction, commentary generation or new audit on a conflict.
async function refreshTexasConflict(target, view, isOpen) {
  if (!sameScorecardView(view, target)) return;
  const match = listedScorecardMatch();
  const version = view.snapshotVersion;
  const edit = openedHole, userId = session.user.id;
  // More options stays busy; only the compact editor can close during this read.
  const current = () => (!isOpen || (isOpen() && openedHole === edit)) && session.user.id === userId
    && sameScorecardView(view, target) && view.snapshotVersion === version && listedScorecardMatch() === match;
  const [latest, client] = await Promise.all([loadCorrectionMatch(match.id), getSupabase()]);
  if (!current()) return;
  const [actor, allowed] = await Promise.all([getCurrentSession(), isEditionOrganizer(client, match.tournament_id)]);
  if (!current() || (isOpen && !canEditHole(target))) return;
  if (!allowed || actor?.user?.id !== userId || latest.id !== match.id || latest.tournament_id !== match.tournament_id
      || correctionRestriction(latest) || correctionRestriction(listedScorecardMatch())) {
    holdScorecard(match.id);
    return;
  }
  const entry = submittedEntries(latest).find(e => e.type === target.kind && e.row.id === target.row.id);
  if (!newerTexasHole(target.row, entry?.row) || !entry.players.some(p => p.user_id === entry.row.tee_shot_player_id)) return;
  installScoreResult(view, match, latest);
  view.error = '';
  renderSubmittedHoles();
  renderResultSegments(true);
  if (scorecardHistory.open) {
    void refreshTeamCorrectionHistory(latest);
    void refreshResultAuditHistory(match.id).catch(() => {
      if (current() && view.detail === latest) resultAuditHistory.textContent = 'Close and reopen history to refresh.';
    });
  }
  return entry.row;
}

// The correction RPC has already committed. A readback, history or recap failure is only a warning.
async function refreshSavedHole(target, result, view, { deletion = false, rpcWarnings = true } = {}) {
  const { matchId } = target;
  const match = adminData.matches.find(m => m.id === matchId);
  const team = target.kind !== 'individual';
  const visible = () => sameScorecardView(view, target);
  const warnings = [];
  if (rpcWarnings && result.auditWarning) warnings.push(result.auditWarning);
  if (rpcWarnings && result.completion_warning) warnings.push(`Individual scorecards need review: ${result.completion_warning}`);
  let status = team ? 'Team correction saved and audited.' : result.audit?.action ? `Correction saved and audited (${result.audit.action}).` : 'Correction saved and audited.';
  if (!canAdministerMatch(match)) return { status, warnings };
  let latest = view?.detail?.id === matchId ? view.detail : match;
  const findTeamEntry = m => submittedEntries(m).find(e => e.type === target.kind && e.row.id === target.row.id);
  if (visible()) {
    if (team) {
      const entry = findTeamEntry(latest);
      if (entry && result.id === entry.row.id) Object.assign(entry.row, result);
    } else {
      const round = adminData.rounds.find(r => r.id === target.roundId && r.match_id === matchId);
      if (round) {
        round.scores = round.scores.filter(s => s.hole_number !== target.row.hole_number);
        if (!deletion && result.score) round.scores.push(result.score);
      }
    }
  }
  try {
    // Legacy live deletion is not a match-result mutation. Keep that path round-only.
    const [readMatch, rounds] = await Promise.all([
      deletion ? latest : loadCorrectionMatch(matchId),
      team ? null : getSupabase().then(client => readScorecardRounds(client, matchId)),
    ]);
    if (readMatch.id !== matchId || readMatch.tournament_id !== match.tournament_id) throw new Error('Unexpected match in readback');
    if (target.kind === 'texas_scramble_hole' && !newerTexasHole(target.row, findTeamEntry(readMatch)?.row, result)) {
      throw new Error('The readback did not include the saved correction');
    }
    latest = readMatch;
    if (visible()) {
      if (rounds) adminData.rounds = [...adminData.rounds.filter(r => r.match_id !== matchId), ...rounds];
      installScoreResult(view, match, latest);
      if (team && !findTeamEntry(latest)) throw new Error('The submitted entry is no longer available');
      if (!team && !deletion && !rounds.some(r => r.id === target.roundId && r.scores.some(s => s.id === result.score?.id))) {
        throw new Error('The submitted score is no longer available');
      }
    }
  } catch (error) { warnings.push(`Score/result refresh failed: ${error.message}. Reopen the scorecard to retry.`); }
  if (team) {
    const entry = findTeamEntry(latest);
    if (entry) status += ` ${entry.label}: ${teamValue(entry.type, entry.row, entry.players)}.`;
  } else if (latest.status === 'final') status = 'Score corrected and result recalculated.';
  if (visible()) {
    updateCorrectionAccess(latest);
    renderSubmittedHoles();
    renderResultSegments();
  }
  if (latest.status === 'final' && adminData.settings.find(s => s.tournament_id === match.tournament_id)?.enabled) {
    try {
      const commentary = await generateMatchCommentary(matchId, { regenerate: true });
      adminData.commentaries = upsertCommentaryById(adminData.commentaries, commentary);
      renderCommentaryApprovals(commentary.id);
      status = team ? `${status} Commentary regenerated.` : 'Score corrected, result recalculated, and commentary regenerated.';
    } catch (error) { warnings.push(`Commentary regeneration failed: ${error.message}`); }
  }
  if (visible()) {
    const teamHistory = team ? refreshTeamCorrectionHistory(latest) : '';
    try { await refreshResultAuditHistory(matchId); }
    catch (historyError) {
      const warning = `History refresh failed: ${historyError.message}`;
      if (visible()) resultAuditHistory.textContent = warning;
      warnings.push(warning);
    }
    const teamWarning = await teamHistory;
    if (teamWarning) warnings.push(teamWarning);
  }
  return { status, warnings };
}

function loadSharedSnapshot(view) {
  const match = listedScorecardMatch();
  if (!match || !view || match.id !== view.matchId || correctionRestriction(match)) return;
  if (view.loading) return view.loading;
  const version = view.snapshotVersion;
  view.error = '';
  view.loading = (async () => {
    try {
      const latest = await loadCorrectionMatch(match.id);
      if (scorecardView !== view || view.snapshotVersion !== version || !canAdministerMatch(listedScorecardMatch())) return;
      if (latest.id !== match.id || latest.tournament_id !== match.tournament_id) throw new Error('The selected match changed.');
      view.detail = latest;
      updateCorrectionAccess(latest);
      renderSubmittedHoles();
      renderResultSegments();
    } catch (error) {
      if (scorecardView !== view || view.snapshotVersion !== version) return;
      view.error = `Could not load submitted team entries: ${error.message}. Reopen to retry.`;
      renderSubmittedHoles(view.error);
      setMessage(resultMessage, view.error, true);
    } finally { if (view.snapshotVersion === version) view.loading = null; }
  })();
  return view.loading;
}

function selectResultMatch(detail = null) {
  correctionOpenRequest++;
  resultHistoryRequest++;
  teamHistoryRequest++;
  openedHole = null;
  if (scoreCorrectionDialog.open) closeScoreCorrectionDialog();
  scorecardHistory.open = scorecardMore.open = false;
  resultAuditHistory.replaceChildren();
  teamCorrectionHistory.replaceChildren();
  document.querySelector('#teamCorrectionLog').hidden = true;
  const match = listedScorecardMatch();
  if (match && !resultDrafts.has(match.id)) resultDrafts.set(match.id,new Map());
  scorecardView = { matchId: match?.id, listed: match, detail, manualDrafts: resultDrafts.get(match?.id) };
  const restricted = updateCorrectionAccess(match);
  renderResultSegments();
  renderSubmittedHoles();
  if (!canAdministerMatch(match)) return;
  if (!detail && !restricted && match.match_segments?.some(isSharedSegment)) {
    setMessage(resultMessage, 'Loading submitted team entries…');
    void loadSharedSnapshot(scorecardView);
  }
}
resultMatch.addEventListener('change', () => selectResultMatch());

function scorecardSaving(id) {
  return finalizingMatches.has(id) || pendingHole?.target.matchId===id || (savingCorrection && correctionEditor.matchId===id)
    || (openedHole?.target.matchId===id && document.querySelector('#holeEditDialog form[aria-busy=true]'));
}

function holdScorecard(id) {
  unverifiedScorecards.add(id);
  if (resultMatch.value===id) {
    updateCorrectionAccess(listedScorecardMatch()); renderSubmittedHoles(); renderResultSegments();
  }
}

// Install only this verified record. Do not refresh the planners, the other scorecards, or an
// already-open correction dialog. Reuse this match's view, row triggers, result drafts and history.
function installRetainedScorecard({match,rounds,squads}) {
  const index = adminData.matches.findIndex(m=>m.id===match.id);
  if ((index>=0 && adminData.matches[index].tournament_id!==match.tournament_id) || !canAdministerMatch(match) || scorecardSaving(match.id)) throw unavailable();
  const others = adminData.rounds.filter(r=>r.match_id!==match.id);
  if (rounds.some(r=>others.some(other=>other.id===r.id))) throw unavailable();
  if (index<0) adminData.matches.push(match); else adminData.matches[index]=match;
  adminData.rounds = [...others,...rounds];
  unverifiedScorecards.delete(match.id);
  const option = [...resultMatch.options].find(o=>o.value===match.id);
  if (option) option.textContent=match.name; else resultMatch.add(new Option(match.name,match.id));
  const detail = {...match,correctionSquads:squads};
  if (resultMatch.value!==match.id || scorecardView?.matchId!==match.id) {
    resultMatch.value=match.id; selectResultMatch(detail);
  } else {
    Object.assign(scorecardView,{listed:match,detail,error:'',loading:null,snapshotVersion:(scorecardView.snapshotVersion ?? 0)+1});
    updateCorrectionAccess(detail); renderSubmittedHoles(); renderResultSegments(true);
  }
}

scorecardHistory.addEventListener('toggle', async () => {
  const match = currentScorecardMatch();
  const view = scorecardView;
  if (!scorecardHistory.open || !match) return;
  resultAuditHistory.textContent = 'Loading authoritative result history…';
  void refreshTeamCorrectionHistory(match);
  try {
    await refreshResultAuditHistory(match.id);
  } catch (error) {
    if (scorecardView === view) resultAuditHistory.textContent = `History refresh failed: ${error.message}`;
  }
});
resultFinalizationForm.addEventListener('submit', async event => {
  event.preventDefault();
  const matchId = resultMatch.value;
  if (!matchId || finalizingMatches.has(matchId)) return;
  const view = scorecardView;
  const selected = () => sameScorecardView(view, { matchId });
  const announce = (text, failed) => { if (selected()) setMessage(resultMessage, text, failed); };
  try {
    const match = currentScorecardMatch();
    const restriction = correctionRestriction(listedScorecardMatch()) || correctionRestriction(match);
    if (restriction) throw new Error(restriction);
    if (!requiresManualTeamResult(match)) throw new Error('Select a match with an unfinished manual Foursomes segment.');
    const resultCards = [...resultSegmentRows.querySelectorAll('[data-segment-id]')];
    if (resultCards.some(card => card.dataset.resultReady !== 'true')) {
      throw new Error('All assigned players must submit every score before this match can be finalized.');
    }
    const segmentResults = resultCards.map(card => ({
      segment_id: card.dataset.segmentId,
      differential: Number(card.querySelector('[name="differential"]').value),
      holes_played: Number(card.querySelector('[name="holesPlayed"]').value),
      status: 'final',
    }));
    if (!matchId || !segmentResults.length) throw new Error('Select a planned match with segments.');
    finalizingMatches.add(matchId);
    resultFinalizationForm.querySelector('button[type="submit"]').disabled = true;
    announce('Validating rounds and finalizing…');
    await finalizeMatchResults({ matchId, segmentResults });
    const finalized = adminData.matches.find(match => match.id === matchId);
    finalized.status = 'final';
    for (const savedResult of segmentResults) {
      const segment = finalized.match_segments?.find(item => item.id === savedResult.segment_id);
      if (segment) Object.assign(segment, savedResult);
    }
    updateResultDependents(finalized);
    if (selected()) {
      if (view.detail) {
        view.detail.status = 'final';
        for (const segment of view.detail.match_segments) Object.assign(segment, segmentResults.find(r => r.segment_id === segment.id));
      }
      renderResultSegments();
    }
    let historyWarning = '';
    try {
      if (selected()) await refreshResultAuditHistory(matchId);
    } catch (historyError) {
      historyWarning = ` History refresh failed: ${historyError.message}`;
    }
    const finalizationMessage = text => `${text}${historyWarning}`;

    const commentarySettings = adminData.settings.find(item => item.tournament_id === finalized.tournament_id);
    if (commentarySettings?.enabled) {
      try {
        announce('Match finalized. Generating commentary…');
        const commentary = await generateMatchCommentary(matchId);
        adminData.commentaries = upsertCommentaryById(adminData.commentaries, commentary);
        renderCommentaryApprovals(commentary.id);
        announce(finalizationMessage(commentary.status === 'approved'
          ? 'Match finalized. Commentary generated and published.'
          : 'Match finalized. Commentary generated and awaiting approval.'), Boolean(historyWarning));
      } catch (commentaryError) {
        announce(finalizationMessage(`Match finalized, but automatic commentary failed: ${commentaryError.message}. Use Generate match recap to retry.`), true);
      }
      return;
    }

    announce(finalizationMessage('Match finalized. Cup points and official statistics are now available.'), Boolean(historyWarning));
  } catch (error) { announce(error.message, true); }
  finally {
    finalizingMatches.delete(matchId);
    if (selected() && requiresManualTeamResult(currentScorecardMatch())) {
      const allReady = [...resultSegmentRows.children].every(card => card.dataset.resultReady === 'true');
      resultFinalizationForm.querySelector('button[type="submit"]').disabled = !allReady;
    }
  }
});

completionTournament.addEventListener('change', () => {
  completionConfirmation.value = '';
  void refreshCompletionCompetition();
  renderTournamentCompletion();
});
document.querySelector('#refreshCompetitionReadiness').addEventListener('click', refreshCompletionCompetition);
function refreshVisibleCompletion() {
  if (!document.hidden && !adminContent.hidden && tournamentCompletionForm.checkVisibility() && !completingTournaments.has(completionTournament.value)) void refreshCompletionCompetition();
}
new MutationObserver(refreshVisibleCompletion).observe(adminContent, { attributes: true, attributeFilter: ['hidden','data-admin-route'] });
document.addEventListener('visibilitychange', refreshVisibleCompletion);
window.addEventListener('focus', refreshVisibleCompletion);
completionConfirmation.addEventListener('input', renderTournamentCompletion);
tournamentCompletionForm.addEventListener('submit', async event => {
  event.preventDefault();
  const tournament = adminData.tournaments.find(item => item.id === completionTournament.value);
  if (!tournament || completingTournaments.has(tournament.id) || completionFeedback.get(tournament.id)?.uncertain) return;
  const selected = () => completionTournament.value === tournament.id;
  completingTournaments.add(tournament.id);
  try {
    const confirmation = completionConfirmation.value.trim();
    if (confirmation !== completionPhrase(tournament)) throw new Error('Type the confirmation phrase exactly.');
    const check = await refreshCompletionCompetition();
    if (!selected() || check !== completionCompetition || completionConfirmation.value.trim() !== confirmation) throw new Error('The selected edition or confirmation changed. Review it again.');
    const readiness = completionState(tournament);
    if (!readiness.ready) throw new Error(readiness.text);
    const replay = tournament.status === 'complete';
    const lineupTournament = texasScrambleTournament.value, lineupId = texasScrambleSavedSession.value;
    const expectedId = adminData.legacyEditions.find(e => e.edition_year === tournament.edition_year)?.id;
    completionFeedback.set(tournament.id, { text: replay ? 'Verifying the completed archive…' : 'Completing tournament and publishing Past Trips…' });
    renderTournamentCompletion();
    let row;
    try {
      const reply = await completeTournamentArchive(tournament.id);
      row = Array.isArray(reply) && reply.length === 1 ? reply[0] : reply;
      if (!isPublishedArchive(tournament, row, expectedId, adminData.legacyEditions)) throw new Error('Unexpected receipt');
    } catch (error) {
      // Known transaction refusals are safe to retry. Network/gateway failures and unbound receipts are not.
      if (/^(P000[12]|22\w{3}|23\w{3}|42501)$/.test(error?.code ?? '')) {
        completionFeedback.set(tournament.id, { text: error.message, warning: true });
        if (selected()) await refreshCompletionCompetition();
      } else {
        completionFeedback.set(tournament.id, { text: unknownPublication, expectedId, replay, uncertain: true, needsRead: true, warning: true });
        if (selected()) completionConfirmation.value = '';
      }
      return;
    }
    const success = replay ? 'Completed tournament archive verified without changes.' : 'Tournament completed and Past Trips published.';
    const feedback = { text: success, success, expectedId: row.id, needsRead: true };
    completionFeedback.set(tournament.id, feedback);
    if (selected()) completionConfirmation.value = '';
    applyPublishedArchive(tournament, row);
    renderTournamentCompletion();
    await Promise.all([readCompletionBack(tournament, feedback), refreshOpenLineupLock(lineupTournament, lineupId)]);
  } catch (error) {
    const feedback = completionFeedback.get(tournament.id);
    if (feedback?.success) Object.assign(feedback, { text: `${feedback.success} ${error.message}`, warning: true });
    else completionFeedback.set(tournament.id, { text: error.message, warning: true });
  } finally {
    completingTournaments.delete(tournament.id);
    renderTournamentCompletion();
  }
});

document.querySelector('#ruleTournament').addEventListener('change', () => renderRuleEditor());
ruleExisting.addEventListener('change', () => renderRuleEditor(ruleExisting.value));

ruleForm.addEventListener('submit', async event => {
  event.preventDefault();
  const data = new FormData(ruleForm);
  const message = document.querySelector('#ruleMessage');
  const submitButton = ruleForm.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  try {
    const tournamentId = data.get('tournamentId');
    const ruleId = data.get('ruleId');
    const savedRules = await saveTournamentRule({
      ruleId,
      tournamentId,
      title: data.get('title'),
      body: data.get('body'),
      sortOrder: data.get('sortOrder'),
    });
    adminData.rules = [
      ...adminData.rules.filter(rule => rule.tournament_id !== tournamentId),
      ...savedRules,
    ];
    renderRuleEditor(ruleId);
    setMessage(message, 'Rule saved in the selected display position.');
  } catch (error) {
    setMessage(message, error.message, true);
  } finally {
    submitButton.disabled = false;
  }
});

legacyEditionSelect.addEventListener('change', hydrateLegacyEdition);
legacyEditionForm.addEventListener('input', () => renderLegacyReconciliation(legacyEditionDraft()));
document.querySelector('#legacyResultEdition').addEventListener('change', renderLegacyResultList);
document.querySelector('#legacyPhotoEdition').addEventListener('change', renderLegacyPhotoList);

legacyEditionForm.addEventListener('submit', async event => {
  event.preventDefault();
  const data = new FormData(legacyEditionForm);
  const message = document.querySelector('#legacyEditionMessage');
  try {
    setMessage(message, 'Saving…');
    const existing = adminData.legacyEditions.find(item => item.id === data.get('editionId'));
    const scoreConfidence = data.get('scoreConfidence');
    const published = data.get('published') === 'on';
    const expectedPoints = optionalNumber(data.get('expectedPoints'));
    const cardinalTotal = optionalNumber(data.get('cardinalTotal'));
    const silverTotal = optionalNumber(data.get('silverTotal'));
    const summary = summarizeLegacyLedger({
      expected_points: expectedPoints,
      cardinal_total: cardinalTotal,
      silver_total: silverTotal,
      score_confidence: scoreConfidence,
      legacy_results: existing?.legacy_results ?? [],
    });
    if (scoreConfidence === 'confirmed' && published && !summary.reconciled) {
      throw new Error('A confirmed edition cannot be published until expected, Blue, and White totals reconcile without overallocated rows.');
    }
    const saved = await saveLegacyEdition({
      id: data.get('editionId') || null,
      year: data.get('year'),
      venue: data.get('venue'),
      destination: data.get('destination'),
      status: data.get('status'),
      winnerName: data.get('winnerName'),
      runnerUpName: data.get('runnerUpName'),
      finalScore: data.get('finalScore'),
      story: data.get('story'),
      published,
      expectedPoints,
      cardinalTotal,
      silverTotal,
      scoreConfidence,
      sourceNotes: data.get('sourceNotes'),
    });
    const edition = {
      ...saved,
      legacy_results: existing?.legacy_results ?? [],
      legacy_photos: existing?.legacy_photos ?? [],
    };
    adminData.legacyEditions = [...adminData.legacyEditions.filter(item => item.id !== saved.id), edition]
      .sort((left, right) => left.edition_year - right.edition_year);
    populateLegacyChoices();
    legacyEditionSelect.value = saved.id;
    hydrateLegacyEdition();
    setMessage(message, saved.published ? 'Legacy edition saved and published.' : 'Legacy edition saved as hidden.');
  } catch (error) { setMessage(message, error.message, true); }
});

legacyResultForm.addEventListener('submit', async event => {
  event.preventDefault();
  const data = new FormData(legacyResultForm);
  const message = document.querySelector('#legacyResultMessage');
  try {
    const saved = await saveLegacyResult({
      id: data.get('resultId') || null,
      editionId: data.get('editionId'),
      label: data.get('label'),
      cardinalEntry: data.get('cardinalEntry'),
      silverEntry: data.get('silverEntry'),
      result: data.get('result'),
      sortOrder: data.get('sortOrder'),
      eventGroup: data.get('eventGroup'),
      formatLabel: data.get('formatLabel'),
      handicapAllowance: data.get('handicapAllowance'),
      pointsAvailable: optionalNumber(data.get('pointsAvailable')),
      cardinalPoints: optionalNumber(data.get('cardinalPoints')),
      silverPoints: optionalNumber(data.get('silverPoints')),
      confidence: data.get('confidence'),
      sourceNote: data.get('sourceNote'),
    });
    const edition = adminData.legacyEditions.find(item => item.id === saved.edition_id);
    edition.legacy_results = [...edition.legacy_results.filter(item => item.id !== saved.id), saved];
    legacyResultForm.reset();
    legacyResultForm.elements.resultId.value = '';
    document.querySelector('#legacyResultEdition').value = saved.edition_id;
    legacyResultForm.querySelector('button[type="submit"]').textContent = 'Save result';
    renderLegacyResultList();
    renderLegacyReconciliation();
    setMessage(message, data.get('resultId') ? 'Legacy result updated.' : 'Legacy result added.');
  } catch (error) { setMessage(message, error.message, true); }
});

legacyPhotoForm.addEventListener('submit', async event => {
  event.preventDefault();
  const data = new FormData(legacyPhotoForm);
  const message = document.querySelector('#legacyPhotoMessage');
  try {
    setMessage(message, 'Uploading…');
    const saved = await uploadLegacyPhoto({
      editionId: data.get('editionId'),
      file: document.querySelector('#legacyPhotoFile').files[0],
      caption: data.get('caption'),
      sortOrder: data.get('sortOrder'),
    });
    const edition = adminData.legacyEditions.find(item => item.id === saved.edition_id);
    edition.legacy_photos.push(saved);
    legacyPhotoForm.reset();
    document.querySelector('#legacyPhotoEdition').value = saved.edition_id;
    renderLegacyPhotoList();
    setMessage(message, 'Legacy photo uploaded.');
  } catch (error) { setMessage(message, error.message, true); }
});

function restoreCorrectionDialogFocus() {
  document.removeEventListener('keydown', handleCorrectionDialogKeydown);
  correctionDialogTrigger?.focus();
  correctionDialogTrigger = null;
}

function closeScoreCorrectionDialog() {
  if (savingCorrection) return;
  if (typeof scoreCorrectionDialog.close === 'function' && scoreCorrectionDialog.open) {
    scoreCorrectionDialog.close();
    return;
  }
  scoreCorrectionDialog.removeAttribute('open');
  scoreCorrectionDialog.removeAttribute('role');
  scoreCorrectionDialog.removeAttribute('aria-modal');
  restoreCorrectionDialogFocus();
}

function handleCorrectionDialogKeydown(event) {
  if (!scoreCorrectionDialog.hasAttribute('open')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeScoreCorrectionDialog();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = [...scoreCorrectionDialog.querySelectorAll('button, select, input, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter(control => !control.matches(':disabled') && !control.closest('[hidden]'));
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

openScoreCorrection.addEventListener('click', async event => {
  if (savingCorrection || scoreCorrectionDialog.hasAttribute('open')) return;
  const request = ++correctionOpenRequest;
  const trigger = event.currentTarget;
  const matchId = resultMatch.value;
  if (!matchId) {
    setMessage(document.querySelector('#resultMessage'), 'Select a match before editing a submitted score.', true);
    resultMatch.focus();
    return;
  }
  const view = scorecardView;
  let match = listedScorecardMatch();
  if (!match || updateCorrectionAccess(match)) return;
  if (match.match_segments?.some(isSharedSegment) && !view.detail) {
    setMessage(resultMessage, 'Loading submitted team entries…');
    await loadSharedSnapshot(view);
    if (request !== correctionOpenRequest || scorecardView !== view) return;
  }
  match = currentScorecardMatch();
  if (!match || updateCorrectionAccess(match)) return;
  correctionEditor.prepare(match, populateCorrectionRounds(matchId), view.error);
  document.querySelector('#correctionMatchLabel').textContent = match.name;
  correctionDialogTrigger = trigger;
  if (typeof scoreCorrectionDialog.showModal === 'function') scoreCorrectionDialog.showModal();
  else {
    scoreCorrectionDialog.setAttribute('open', '');
    scoreCorrectionDialog.setAttribute('role', 'dialog');
    scoreCorrectionDialog.setAttribute('aria-modal', 'true');
    document.addEventListener('keydown', handleCorrectionDialogKeydown);
  }
  correctionEditor.focus();
});

scoreCorrectionDialog.addEventListener('close', restoreCorrectionDialogFocus);
scoreCorrectionDialog.addEventListener('cancel', event => { if (savingCorrection) event.preventDefault(); });

document.querySelector('#closeScoreCorrection').addEventListener('click', closeScoreCorrectionDialog);

document.querySelector('#correctionDelete').addEventListener('change', event => {
  const scoreInput = document.querySelector('#correctionScore');
  scoreInput.disabled = event.target.checked;
  scoreInput.required = !event.target.checked;
});

function setCorrectionBusy(busy) {
  savingCorrection = busy;
  scoreCorrectionForm.inert = busy;
  resultMatch.disabled = busy;
  document.querySelector('#closeScoreCorrection').disabled = busy;
  scoreCorrectionForm.querySelector('button[type="submit"]').disabled = busy;
}

scoreCorrectionForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (savingCorrection || !scoreCorrectionDialog.hasAttribute('open') || scoreCorrectionForm.querySelector('button[type=submit]').disabled) return;
  const message = document.querySelector('#correctionMessage');
  const matchId = resultMatch.value;
  const match = adminData.matches.find(item => item.id === matchId);
  if (!match || correctionEditor.matchId !== matchId) {
    setMessage(message, 'Close this dialog and select the match again.', true);
    return;
  }
  const restriction = correctionRestriction(match) || correctionRestriction(currentScorecardMatch());
  if (restriction) {
    setMessage(message, restriction, true);
    return;
  }
  const team = correctionEditor.team;
  const view = scorecardView;
  let committed = false, target, reviewOnly = false, sent = false;
  setCorrectionBusy(true);
  setMessage(message, 'Saving audited correction…');
  try {
    let result, deletion = false;
    if (team) {
      const { type, row, label, players } = correctionEditor.entry;
      target = { matchId, kind: type, row, label, players: players?.map(p => ({ id: p.user_id })) };
      const hold = correctionHold(target);
      if (hold) { setMessage(message, hold, true); return; }
      const payload = correctionEditor.payload();
      sent = true;
      result = await correctTeamScoreEntry(payload);
    } else {
      const round = adminData.rounds.find(item => item.id === correctionRound.value && item.match_id === matchId);
      if (!round) throw new Error('Select a player round from the chosen match.');
      const holeNumber = Number(document.querySelector('#correctionHole').value);
      deletion = match.status !== 'final' && document.querySelector('#correctionDelete').checked;
      target = { kind: 'individual', matchId, roundId: round.id, row: { hole_number: holeNumber } };
      result = await correctHoleScore({
        roundId: round.id, holeNumber, deleteScore: deletion,
        grossScore: deletion ? null : document.querySelector('#correctionScore').value,
        reason: document.querySelector('#correctionReason').value,
      });
    }
    committed = true;
    const { status, warnings } = await refreshSavedHole(target, result, view, { deletion });
    if (sameScorecardView(view, target)) {
      const summary = [status, ...warnings].join(' ');
      setMessage(resultMessage, summary, Boolean(warnings.length));
      setMessage(message, summary, Boolean(warnings.length));
      if (team) correctionEditor.prepare(currentScorecardMatch(), populateCorrectionRounds(matchId));
    }
  } catch (error) {
    if (!committed) {
      if (sent && target.kind === 'texas_scramble_hole' && !refused(error)) {
        reviewOnly = true;
        if (error?.code === 'HC066') {
          const conflict = await readAfterConflict(target, t => refreshTexasConflict(t, view));
          if (conflict.row) correctionEditor.prepare(currentScorecardMatch(), populateCorrectionRounds(matchId));
          setMessage(message, conflict.message, true);
        } else {
          holdUnconfirmed(target);
          setMessage(message, uncertainWrite, true);
        }
      } else setMessage(message, error.message, true);
      return;
    }
    if (scorecardView === view) setMessage(resultMessage, `Correction saved and audited. Refresh failed: ${error.message}`, true);
  } finally {
    setCorrectionBusy(false);
    if (reviewOnly) {
      document.querySelector('#correctionReason').value = '';
      for (const control of scoreCorrectionForm.querySelectorAll('#teamCorrectionFields, #correctionMode, #correctionReason, button[type=submit]')) control.disabled = true;
      document.querySelector('#closeScoreCorrection').focus();
    }
  }
  if (team) document.querySelector('#correctionReason').value = '';
  else scoreCorrectionForm.reset();
  closeScoreCorrectionDialog();
});

commentaryTournament.addEventListener('change', hydrateCommentarySettings);

commentarySettingsForm.addEventListener('submit', async event => {
  event.preventDefault();
  const data = new FormData(commentarySettingsForm);
  try {
    const saved = await saveCommentarySettings({ tournamentId: data.get('tournamentId'), enabled: data.get('enabled') === 'on', tone: data.get('tone'), timing: data.get('timing'), maxCharacters: data.get('maxCharacters'), userId: session.user.id });
    adminData.settings = [...adminData.settings.filter(item => item.tournament_id !== saved.tournament_id), saved];
    setMessage(document.querySelector('#commentaryMessage'), 'Commentary settings saved.');
  } catch (error) { setMessage(document.querySelector('#commentaryMessage'), error.message, true); }
});

document.querySelector('#generateCommentary').addEventListener('click', async () => {
  const matchId = document.querySelector('#commentaryMatch').value;
  const message = document.querySelector('#commentaryMessage');
  if (!matchId) {
    setMessage(message, 'Select a finalized match first.', true);
    return;
  }
  try {
    setMessage(message, 'Generating and validating recap…');
    const commentary = await generateMatchCommentary(matchId, { regenerate: true });
    adminData.commentaries = upsertCommentaryById(adminData.commentaries, commentary);
    renderCommentaryApprovals();
    setMessage(message, commentary.status === 'approved' ? 'Commentary generated and published.' : 'Commentary generated and awaiting approval.');
  } catch (error) { setMessage(message, error.message, true); }
});

const adminStatus = document.querySelector('#adminStatus');
function refuseRoute(error) {
  adminContent.hidden = true;
  setMessage(adminStatus,error.message,true);
  if (session && location.search) {
    const home = document.createElement('a'); home.href=pinnedEdition ? `admin.html?edition=${pinnedEdition}` : 'admin.html'; home.textContent='Return to Admin Home';
    adminStatus.append(' ',home);
  }
}

function bindEditionControls(route,target) {
  const edition = target?.edition || pinnedEdition;
  if (['roster','requests','members','all'].includes(route)) {
    const previous = membershipTournamentId();
    const before = linkedEditionId; linkedEditionId = edition;
    if (previous !== membershipTournamentId()) {
      if (membershipManagement.querySelector('[data-dirty=true]') && !confirm('Discard the unsaved roster edits and open a different edition?')) {
        linkedEditionId=before; throw new Error('Your roster edits were kept. Go back to return to the previous edition.');
      }
      renderMemberships();
    }
    if (target?.member && [...document.querySelectorAll('#activeMembers [data-member-id]')].some(card=>card.dataset.memberId===target.member && card.hidden)) {
      activeMemberSearch.value=''; activeMemberTeamFilter.selectedIndex=activeMemberRoleFilter.selectedIndex=0; applyActiveMemberFilters();
    }
  }
  if (['scorecards','all'].includes(route) && scorecardEdition!==edition) {
    scorecardEdition=edition; populateResultMatchChoices();
  }
  if (['completion','all'].includes(route) && completionEdition!==edition) {
    if (edition && completionTournament.value!==edition && completionConfirmation.value) {
      if (!confirm('Clear the confirmation for the previous tournament and open this edition?')) throw new Error('Your confirmation was kept. Go back to the previous edition.');
      completionConfirmation.value='';
    }
    completionEdition=edition; renderTournamentCompletion();
  }
  if (target?.tool==='completion' && completionTournament.value!==edition) throw unavailable();
}

async function start() {
  try {
    session = await getCurrentSession();
    if (!session) throw new Error('Sign in through the player portal first.');
    const initialUrl=location.href, target=readWeekendTarget(location.search);
    const playerData = await loadPlayerData(session.user.id,{adminEdition:target?.edition});
    globalAdministrator = playerData.profile.role === 'admin';
    if (target) {
      if (!await isEditionOrganizer(await getSupabase(),target.edition)) throw unavailable();
      pinnedEdition = linkedEditionId = target.edition;
    } else if (!globalAdministrator && !playerData.memberships.some(membership => membership.status === 'active' && membership.role === 'admin')) {
      throw new Error('This page is limited to the tournament administrator.');
    }
    adminData = pinAdminData(await loadAdminData(),pinnedEdition);
    if (target) checkWeekendTarget(target,adminData);
    populateAdminChoices();
    renderMemberships();
    hydrateLegacyEdition();
    hydrateCommentarySettings();
    openMatchPlan();
    renderCommentaryApprovals();

    let competitionEdition=pinnedEdition, pending, appliedUrl, focusCheck=0;
    async function verifyActor(client,edition) {
      const [actor,allowed] = await Promise.all([getCurrentSession(),isEditionOrganizer(client,edition)]);
      if (actor?.user?.id!==session.user.id || !allowed) throw unavailable();
    }
    function competitionTournament() {
      const memberships = globalAdministrator ? adminData.tournaments.map(tournaments=>({status:'active',tournaments})) : playerData.memberships.filter(m=>m.role==='admin');
      return competitionEdition ? checkWeekendTarget({edition:competitionEdition},adminData) : selectActiveTournament(memberships);
    }
    const showActivation = createTournamentActivation(document.querySelector('#tournamentActivation'), {
      getTournament:competitionTournament, getClient:getSupabase, actor:session.user.id, verifyActor,
      onVerified(row) {
        // Refresh only the matching status and Finish choices, never remount a dirty editor.
        const trip = adminData.tournaments.find(t => t.id === row.id && t.edition_year === row.edition_year);
        if (trip && ['setup','open','live'].includes(trip.status)) {
          trip.status = row.status;
          trip.updated_at = row.updated_at;
          // A concurrent roster read can have updated trip.status but not the picker.
          renderTournamentCompletion();
        }
      },
    });
    const openCompetition = adminCompetitionRoutes(adminContent,async () => {
      const tournament = competitionTournament();
      return tournament && {userId:session.user.id,tournament,courses:playerData.courses || adminData.courses,client:await getSupabase()};
    },installCompetitionTools,readCompetitionPlayers,refuseRoute,verifyActor);

    async function applyRoute(focusRoute,initial=false) {
      pending?.abort();
      appliedUrl=null; ++focusCheck; adminContent.inert=false;
      const request=new AbortController(); pending=request;
      const href=location.href, current=()=>!request.signal.aborted && href===location.href;
      const pickerFocused=document.activeElement?.id==='adminTool';
      let nativePanel, client, retainedId, snapshot;
      function refuse(error) {
        if (retainedId && !scorecardSaving(retainedId)) holdScorecard(retainedId);
        refuseRoute(error);
      }
      const deadline=setTimeout(()=>{if(current()){request.abort();refuse(unavailable());}},15_000);
      function revealPanel() {
        if (nativePanel) {nativePanel.inert=false;nativePanel.style.visibility='';}
      }
      try {
        const to=readWeekendTarget(location.search), route=adminContent.dataset.adminRoute || 'all';
        if (to && route!==to.tool) throw unavailable(); // An exact link needs its matching workspace, not the all-tools fallback.
        const edition=to?.edition || pinnedEdition;
        if (edition) {
          adminContent.hidden=true;
          if (pinnedEdition && edition!==pinnedEdition) throw unavailable();
          setMessage(adminStatus,'Checking organizer access…');
          client=await getSupabase();
          if (!initial && to) {
            retainedId=to.match;
            if (retainedId) {
              if (scorecardSaving(retainedId)) throw new Error('This scorecard is being saved. Return to this link after the save finishes.');
              await verifyActor(client,edition); // Authorize before reading any submitted scores.
              if (!current()) return;
            }
            snapshot=await verifyRetainedTarget(client,to,{scorecard:Boolean(retainedId)});
          }
          if (!current()) return;
          await verifyActor(client,edition); // A slow record or startup read can outlive the account's role.
          if (!to && ['courses','legacy','all'].includes(route)) {
            // A successful edition check is not a grant for the global workspaces.
            const profile=globalAdministrator && await client.from('profiles').select('id,role').eq('id',session.user.id).maybeSingle();
            if (profile?.error || profile?.data?.id!==session.user.id || profile.data.role!=='admin') throw new Error('These tools require a global administrator. Return to this edition’s Admin Home.');
          }
          if (to && !snapshot) checkWeekendTarget(to,adminData);
        }
        if (!current()) return;
        bindEditionControls(route,to);
        if (snapshot) installRetainedScorecard(snapshot);
        competitionEdition=edition;
        const label=document.querySelector('#adminEditionScope');
        if (label) {
          const scoped=to && adminData.tournaments.find(t=>t.id===edition);
          label.hidden=!scoped;
          label.textContent=scoped ? `${scoped.name} · ${scoped.edition_year}` : '';
        }
        if (to?.pair || to?.contest) {
          nativePanel=adminContent.querySelector(`[data-competition-admin="${route}"]`);
          nativePanel.inert=true; nativePanel.style.visibility='hidden';
          request.signal.addEventListener('abort',revealPanel,{once:true});
        }
        adminContent.hidden = false;
        if (pickerFocused) document.querySelector('#adminTool')?.focus();
        focusRoute?.();
        openWeekendTarget(adminContent,to);
        setMessage(adminStatus,nativePanel ? 'Checking the linked item…' : '');
        const nativeControl=await openCompetition(route,to,request.signal);
        if (!current()) return;
        if (nativePanel) {
          await verifyActor(client,edition);
          if (!current()) return;
          revealPanel(); nativeControl?.focus(); setMessage(adminStatus,'');
        }
        appliedUrl=href;
        if (route === 'tournament' || route === 'attention') showActivation(request.signal);
      } catch (error) {if (current()) refuse(error);}
      finally {
        clearTimeout(deadline);
        request.signal.removeEventListener('abort',revealPanel);
        if (pending===request) revealPanel();
      }
    }
    adminContent.addEventListener('hereford:admin-route',e=>{e.preventDefault();void applyRoute(e.detail.focusRoute);});
    window.addEventListener('pageshow',e=>{if(e.persisted)void applyRoute();});
    window.addEventListener('focus',async () => {
      const href=location.href;
      if (appliedUrl!==href || adminContent.hidden || document.hidden) return;
      const to=readWeekendTarget(location.search);
      if (!to || !(to.member || to.match || to.pair || to.contest)) return;
      // Check the editor in place: no change event, rerender, or discarded input on tab return.
      const ticket=++focusCheck, focused=document.activeElement;
      const current=()=>ticket===focusCheck && appliedUrl===href && location.href===href;
      adminContent.inert=true;
      const deadline=setTimeout(()=>{if(current()){++focusCheck;adminContent.inert=false;refuseRoute(unavailable());}},15_000);
      try {
        const client=await getSupabase();
        await verifyRetainedTarget(client,to);
        if (to.pair || to.contest) await verifyNativeTarget(client,to,to.contest && adminContent.querySelector('[data-competition-slot=skills]'));
        await verifyActor(client,to.edition);
      } catch(error) {if(current())refuseRoute(error);}
      finally {
        clearTimeout(deadline);
        if(current()) {
          adminContent.inert=false;
          if(!adminContent.hidden && focused?.isConnected && document.activeElement===document.body) focused.focus({preventScroll:true});
        }
      }
    });
    // The browser can traverse while a correction dialog is still open. Keep its draft, but
    // do not submit an old editor under the new address while waiting for the dialog to close.
    adminContent.addEventListener('submit',e=>{if(adminContent.hidden || adminContent.inert || appliedUrl!==location.href){e.preventDefault();e.stopImmediatePropagation();}},true);
    const rememberSelection=(key,value,remove=[])=>{
      const u=new URL(location.href);
      if (value) u.searchParams.set(key,value); else u.searchParams.delete(key);
      for(const field of remove)u.searchParams.delete(field);
      if(u.href!==location.href){history.pushState({adminFrom:adminContent.dataset.adminRoute},'',u);appliedUrl=u.href;}
    };
    adminContent.addEventListener('change',e=>{
      if (!e.bubbles || adminContent.hidden) return;
      const to=readWeekendTarget(location.search), field=e.target;
      if (to?.match && field===resultMatch) rememberSelection('match',field.value);
      const key=to?.pair && field.matches('[data-competition-slot=pairs] [name=match]') ? 'pair'
        : to?.contest && field.matches('[data-competition-slot=skills] [name=contest_kind]') ? 'contest' : null;
      if (!key) return;
      if (field.value===to[key] || !allowEditorChange(field)) {
        field.value=to[key]; e.stopImmediatePropagation(); return;
      }
      // An outcome that has not been posted has no existing-record bookmark.
      // Remain in the current edition's skills workspace when choosing one.
      const unsavedContest=key==='contest' && field.selectedOptions[0]?.dataset.skillsUnrecorded==='true';
      rememberSelection(key,unsavedContest ? null : field.value,key==='pair' ? ['nine'] : []);
    },true);
    function allowEditorChange(control) {
      const slot=control.closest('[data-competition-slot]');
      if (!slot?.querySelector('form[data-route-edited=true]')) return true;
      if (!confirm('Discard the unsaved changes in this editor and open the selected item?')) return false;
      slot.querySelector('form[data-skills=outcome][data-route-edited=true]')?.reset();
      return true;
    }
    adminContent.addEventListener('click',e=>{
      const to=readWeekendTarget(location.search), action=e.target.closest('[data-pair-action]')?.dataset.pairAction;
      if (!to?.pair || !['nine-1','nine-2','new','edit-plan'].includes(action)) return;
      if (e.target.closest('[data-pair-action]').getAttribute('aria-pressed')==='true' || !allowEditorChange(e.target)) {
        e.preventDefault(); e.stopImmediatePropagation(); return;
      }
      if (action.startsWith('nine-')) rememberSelection('nine',action.slice(-1));
      else rememberSelection('pair',null,['nine']);
    },true);
    adminContent.addEventListener('focusin',e=>{
      const member=e.target.closest('[data-member-id]')?.dataset.memberId;
      const to=member && readWeekendTarget(location.search);
      if(to?.member && to.member!==member)rememberSelection('member',member);
    });
    await applyRoute(null,initialUrl===location.href);
  } catch (error) {refuseRoute(error);}
}

start();
