import { courseHandicapForTee, scoreIndividualHoleForSegment } from './golf.js?v=cup-rules-2027-1';
import { formatMatchStatus, matchPoints } from './scoring.js';
import { allowedCupTee, hasTexasRating, isCupFriday, isCup2027 as uses2027TeeRules } from './cup-2027-rules.js?v=cup-rules-2027-1';
import { assignedRoundScoringMode, formatSegmentLabel, individualEntryBlockReason, segmentHoleCount } from './formats.js?v=cup-rules-2027-1';
import { summarizeLeagueStats, summarizePlayerStats } from './stats.js';
import { matchStrokeRule, playerMatchStrokes } from './match-results.js?v=cup-rules-2027-1';
import { assertRoundAssignment, holeNumbersForRound, mergePersistedScores, unsavedScoreRows } from './round-entry.js?v=round-holes-1';
import { commentaryForMatch, formatHomeDate, formatHomeDateRange, formatMatchupPlayers, orderHomeMatches } from './home.js?v=itinerary-1';
import { renderMemberItinerary } from './member-itinerary.js?v=portal-itinerary-days-1';
import { installWeekendNext } from './weekend-next.js?v=cup-play-1';
import { installCupMatchups } from './cup-matchups.js?v=skills-result-1';
import { initialCupResults, nativeCupPoints, readCupResults } from './cup-standings.js?v=cup-play-1';
import { readWeekendMatch } from './weekend-next-cards.js?v=cup-play-1';
import { installCompetitionTools, readCompetitionSummary } from './competition-hub.js?v=skills-result-1';
import { avatarInitials, normalizeProfileInput, playerDisplayName, profileAvatarUrl, validateProfilePhoto } from './profile.js?v=player-name-1';
import { onFileHandicap } from './profile-handicap.js?v=weekend-flow-1';
import {
  assignedSegmentsForPlayer,
  membershipAccessTransition,
  playerDirectoryEntries,
  segmentRelationships,
  selectActiveTournament,
} from './member.js?v=member-role-1';
import { hasSupabaseConfig } from './config.js';
import {
  canSetNewPassword,
  completeMatchIfReady,
  correctHoleScore,
  correctTeamScoreEntry,
  generateMatchCommentary,
  getCurrentSession,
  getSupabase,
  hasActiveTournamentMembership,
  loadOwnTournamentMemberships,
  loadPlayerData,
  requestTournamentMembership,
  requestPasswordReset,
  removeProfilePhoto,
  saveNotificationPreferences,
  saveProfile,
  saveRound,
  selectTexasScrambleCourseTee,
  setNewPassword,
  signInWithEmail,
  signInWithGoogle,
  signOut,
  signUpWithEmail,
  submitMatchHoleOutcome,
  submitTexasScrambleHole,
  uploadProfilePhoto,
  validateAuthInput,
  waitForPasswordRecovery,
} from './supabase.js?v=draft-notifications-1';

const authView = document.querySelector('#authView');
const accessPendingView = document.querySelector('#accessPendingView');
const dashboardView = document.querySelector('#dashboardView');
const setupMessage = document.querySelector('#setupMessage');
const courseSelect = document.querySelector('#courseSelect');
const teeSelect = document.querySelector('#teeSelect');
const matchSelect = document.querySelector('#matchSelect');
const holeRangeSelect = document.querySelector('#holeRangeSelect');
const handicapInput = document.querySelector('#handicapIndex');
const scorecard = document.querySelector('#scorecard');
const emptyScorecard = document.querySelector('#emptyScorecard');
const saveButton = document.querySelector('#saveRound');
const assignmentSummary = document.querySelector('#assignmentSummary');
const teamScorecard = document.querySelector('#teamScorecard');
const teamScorecardRows = document.querySelector('#teamScorecardRows');
const teeShotProgress = document.querySelector('#teeShotProgress');
const holeOutcomeScorecard = document.querySelector('#holeOutcomeScorecard');
const holeOutcomeRows = document.querySelector('#holeOutcomeRows');
const authForm = document.querySelector('#emailAuthForm');
const authMessage = document.querySelector('#authMessage');
const displayNameField = document.querySelector('#displayNameField');
const displayNameInput = document.querySelector('#displayName');
const emailInput = document.querySelector('#emailAddress');
const passwordInput = document.querySelector('#emailPassword');
const forgotPasswordButton = document.querySelector('#forgotPassword');
const authSubmitButton = document.querySelector('#emailAuthSubmit');
const signInModeButton = document.querySelector('#authModeSignIn');
const signUpModeButton = document.querySelector('#authModeSignUp');
const authModeSelector = document.querySelector('#authModeSelector');
const emailAddressField = document.querySelector('#emailAddressField');
const authDivider = document.querySelector('#authDivider');
const providerAccess = document.querySelector('#providerAccess');
const authAccessNote = document.querySelector('#authAccessNote');
const authTitle = document.querySelector('#authTitle');
const authIntro = document.querySelector('#authIntro');
const profileSetupDialog = document.querySelector('#profileSetupDialog');
const profileSetupForm = document.querySelector('#profileSetupForm');
const profileDisplayName = document.querySelector('#profileDisplayName');
const profileHandicap = document.querySelector('#profileHandicap');
const profilePhotoInput = document.querySelector('#profilePhotoInput');
const profilePhotoRemove = document.querySelector('#profilePhotoRemove');
const profileSetupMessage = document.querySelector('#profileSetupMessage');
const notificationPreferencesForm = document.querySelector('#notificationPreferencesForm');
const notificationPreferencesMessage = document.querySelector('#notificationPreferencesMessage');
const notificationPhone = document.querySelector('#notificationPhone');
const notificationPhoneOtp = document.querySelector('#notificationPhoneOtp');
const notificationPhoneState = document.querySelector('#notificationPhoneState');
const notificationSmsAvailability = document.querySelector('#notificationSmsAvailability');

async function requestNotificationPhoneVerification(phone) {
  const normalized = String(phone ?? '').replace(/[\s().-]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(normalized)) throw new Error('Enter a phone number with country code, such as +1 555 123 4567.');
  const { error } = await (await getSupabase()).auth.updateUser({ phone: normalized });
  if (error) throw error;
}

async function confirmNotificationPhoneVerification({ phone, token }) {
  const normalized = String(phone ?? '').replace(/[\s().-]/g, '');
  const code = String(token ?? '').trim();
  if (!/^\+[1-9]\d{7,14}$/.test(normalized) || !/^\d{4,8}$/.test(code)) throw new Error('Enter the phone number and verification code.');
  const { error } = await (await getSupabase()).auth.verifyOtp({ phone: normalized, token: code, type: 'phone_change' });
  if (error) throw error;
}

let session;
let playerData;
let cupPlay;
let selectedTee;
let existingRound;
let scoreIndexEdited = false;
let authMode = 'signin';
let recoveryVerified = false;
let membershipRefreshPromise;
let editableTournamentId = null;
let holeEditor;
let openCorrection;
let cardVersion = 0;
const unavailableEntries = new Set();
let scores = Array.from({ length: 18 }, (_, index) => ({ hole_number: index + 1, gross_score: null }));

const weekendNext = installWeekendNext(document.querySelector('#weekendNext'), {
  getClient: getSupabase, getSession: getCurrentSession, onDisplay: renderLiveMatch,
  context() {
    const userId = session?.user?.id, edition = playerData?.tournament?.id;
    if (!userId || playerData?.profile?.id !== userId || dashboardView.hidden) return null;
    const member = edition && currentTournament(playerData.tournament.status) && playerData.memberships.find(m => m.status === 'active' && m.tournaments?.id === edition);
    const globalOrganizer = playerData.profile.role === 'admin';
    return { snapshot: playerData, edition, userId, member: Boolean(member), organizer: globalOrganizer || member?.role === 'admin',
      globalOrganizer, pointsOnly:Boolean(member && uses2027TeeRules(playerData.tournament)), hasItinerary: playerData.events.some(e => e.starts_at) };
  },
  async open(next, current) {
    const organizerTool = next.route === 'setup' ? 'draft' : next.route === 'friday' ? 'friday' : null;
    const cupTarget = cupPlay && (next.route === 'match' || next.route === 'pairs');
    if ((pendingScoreWrites || cupPlay?.isBusy()) && (organizerTool || next.route === 'match' || cupTarget)) return 'Let your current scorecard finish saving, then open the next step.';
    if (organizerTool) {
      const task = organizerTool === 'draft' ? 'draft setup' : 'Friday pairings';
      if ((!portalTouched && !hasHoleDrafts() && !cupPlay?.hasDraft()) || window.confirm(`Leave the portal for ${task}? Unsaved portal entries will be lost.`)) {
        window.location.assign(`admin.html?tool=${organizerTool}&edition=${encodeURIComponent(next.edition)}`);
      }
      return;
    }
    if (next.route === 'itinerary') {
      const title = document.querySelector('#homeScheduleTitle');
      title.tabIndex = -1; title.focus(); title.scrollIntoView({ block: 'center' });
      return;
    }
    if (next.route === 'cup') { showMemberView('cup'); dashboardView.querySelector('[data-competition-member="draft"] summary').focus(); return; }
    if (cupTarget) { showMemberView('score', false, next); return; }
    if (next.route === 'match') return openWeekendMatch(next, current);
    if (next.route === 'draft' || next.route === 'pairs') {
      const pairs = next.route === 'pairs';
      const disclosure = dashboardView.querySelector(`[data-competition-member="${next.route}"]`);
      const slot = disclosure.querySelector('[data-competition-slot]');
      if (pairs) { slot.dataset.flowEdition = next.edition; slot.dataset.flowPair = next.cardId; }
      showMemberView(pairs ? 'score' : 'cup');
      disclosure.open = true;
      disclosure.querySelector('summary').focus();
      if (pairs) { slot.dispatchEvent(new CustomEvent('hereford:pair-target')); return; }
      // An already-mounted board keeps its saved choices. Its existing Refresh
      // control rereads the turn; opening a new disclosure mounts it normally.
      const refresh = disclosure.querySelector('[data-competition-slot] > .competition-tool > button');
      if (refresh?.textContent === 'Refresh') refresh.click();
    }
  },
});

let portalTouched = false;
let pendingScoreWrites = 0;
function trackScoreSave(action) {
  return async event => {
    const trigger = event.currentTarget, matchId = matchSelect.value;
    if (cupPlay && (pendingScoreWrites || !trigger.isConnected || !trigger.checkVisibility() || !cupPlay.isOpenNative(matchId))) return;
    ++pendingScoreWrites;
    try {
      if (!cupPlay || (await cupPlay.verifyNative(matchId) && trigger.isConnected && trigger.checkVisibility())) await action();
    } finally { --pendingScoreWrites; }
  };
}
dashboardView.addEventListener('input', () => { portalTouched = true; });
const cardFields = () => [scorecard, teamScorecard, holeOutcomeScorecard].filter(panel => !panel.hidden)
  .flatMap(panel => [...panel.querySelectorAll('[data-card-draft], [data-card-saved]')]);
const fieldKey = field => field?.dataset.cardDraft ?? field?.dataset.cardSaved;
const draftFields = () => cardFields().filter(field => field.dataset.cardDraft && field.value !== '');
const hasHoleDrafts = () => draftFields().length > 0;

// Rebuild from the ledger first. Only unsubmitted slots can retain drafts.
// If an unplayed hole has closed, its draft stays visible but disabled.
function redrawKeepingHoleDrafts(redraw) {
  const drafts = draftFields().map(field => [fieldKey(field), field.value]);
  const focusKey = fieldKey(document.activeElement);
  redraw();
  const fields = new Map(cardFields().map(field => [fieldKey(field), field]));
  const conflicts = new Set();
  for (const [key, value] of drafts) {
    const field = fields.get(key);
    if (field?.dataset.cardDraft) field.value = value;
    else if (field?.value !== value) conflicts.add(Number(key.split(':').at(-1)));
  }
  fields.get(focusKey)?.focus({ preventScroll: true });
  if (conflicts.size) {
    const holes = [...conflicts].sort((a, b) => a - b).join(', ');
    const subject = conflicts.size === 1 ? `Hole ${holes} is` : `Holes ${holes} are`;
    assignmentSummary.append(element('p', '', `${subject} now locked. The card shows the saved result. Your changes to ${conflicts.size === 1 ? 'that hole' : 'those holes'} were not submitted.`));
  }
}

const cardSetup = () => [courseSelect.value, teeSelect.value, holeRangeSelect.value].join('|');
let originalSetup = cardSetup();
let renderedBinding;
// Freeze the assignment the player actually edited, not its mutable ledger or
// a later playerData snapshot. Names and result totals do not identify a card.
function cardBinding(userId, match, segments, squad, round) {
  const lineup = rows => (rows ?? []).map(p => [p.user_id, p.side ?? p.team]).sort();
  const shared = squad?.texas_scramble_sessions;
  return JSON.stringify([userId, match.tournament_id, match.id, match.course_id, match.cup_tee_id, match.format, match.scoring_mode, lineup(match.match_players),
    round && [round.id, round.user_id, round.course_id, round.tee_id, round.course_handicap],
    squad && [squad.id, squad.side, squad.session_id, shared.id, shared.course_id, shared.tee_id, shared.start_hole, shared.end_hole,
      shared.required_tee_shots, lineup(squad.texas_scramble_squad_players)],
    assignedSegmentsForPlayer(segments, userId).map(s => [s.id, s.start_hole, s.end_hole, s.entry_mode, s.format, s.scoring_mode,
      s.handicap_allowance, s.match_stroke_cap, s.point_value, lineup(s.match_segment_players)]).sort()]);
}
function rememberCardBinding() {
  const match = playerData?.matches.find(m => m.id === matchSelect.value) ?? selectedMatch();
  renderedBinding = match && cardBinding(session.user.id, match, selectedMatchSegments(), selectedScrambleSquad(), existingRound);
}
const requestedCupRecaps = new Set();
async function cupSideCompleted(match, completion) {
  const snapshot = playerData, edition = snapshot?.tournament?.id, userId = session?.user?.id;
  if (match.tournament_id !== edition || !match.cup_tee_id || completion?.finalized !== true || completion.already_final !== false
      || completion.commentary_eligible !== true || requestedCupRecaps.has(match.id)) return;
  requestedCupRecaps.add(match.id); // The score RPC already settled this match. Do not finalize or request its recap twice.
  const recap = await generateMatchCommentary(match.id);
  if (!recap?.id || recap.match_id !== match.id) throw new Error('No matching recap returned.');
  if ((await getCurrentSession())?.user?.id !== userId || playerData !== snapshot || !cupScope() || playerData.tournament?.id !== edition || session?.user?.id !== userId) return;
  playerData.commentaries = playerData.commentaries.filter(item => item.id !== recap.id);
  if (recap.status === 'approved') playerData.commentaries.unshift(recap);
  renderRecentResults();
}

async function openWeekendMatch(target, current) {
  const { cardId } = target, userId = session.user.id;
  const fresh = await readWeekendMatch(await getSupabase(), target, userId);
  if (!current()) return;
  if ((await getCurrentSession())?.user?.id !== userId) throw new Error('Session changed');
  if (!current()) return;
  const same = matchSelect.value === cardId;
  const dirty = hasHoleDrafts() || cardSetup() !== originalSetup;
  const keepDraft = same && dirty && renderedBinding === cardBinding(userId, fresh.assignment.matches, fresh.segments, fresh.squad, fresh.rounds[0]);
  if (dirty && !keepDraft && !window.confirm(`Open the current ${fresh.assignment.matches.name} scorecard? Unsaved entries on your open card will be lost.`)) return;
  applyWeekendMatch(fresh, keepDraft);
  dashboardView.querySelector('[data-competition-member="pairs"]').open = false;
  showMemberView('score'); assignmentSummary.tabIndex = -1; assignmentSummary.focus();
}

function applyWeekendMatch(fresh, keepDraft) {
  // Even a stable submission ID can now contain a corrected score or driver.
  const cardId = fresh.assignment.matches.id;
  const belongs = row => row.match_id === cardId;
  const segmentIds = new Set([...playerData.segments.filter(belongs), ...fresh.segments].map(s => s.id));
  playerData.assignments = [...playerData.assignments.filter(r => r.matches?.id !== cardId), fresh.assignment];
  playerData.matches = [...playerData.matches.filter(m => m.id !== cardId), fresh.assignment.matches];
  playerData.segments = [...playerData.segments.filter(s => !belongs(s)), ...fresh.segments];
  playerData.rounds = [...playerData.rounds.filter(r => !belongs(r)), ...fresh.rounds];
  playerData.scrambleSquads = [...playerData.scrambleSquads.filter(s => !belongs(s)), ...(fresh.squad ? [fresh.squad] : [])];
  playerData.holeOutcomes = [...playerData.holeOutcomes.filter(o => !segmentIds.has(o.segment_id)), ...fresh.outcomes];
  if (keepDraft) {
    renderAssignmentSummary();
    redrawFromLedger(fresh.rounds[0]);
  } else {
    const option = [...matchSelect.options].find(o => o.value === cardId);
    if (!option) matchSelect.add(new Option(fresh.assignment.matches.name, cardId));
    matchSelect.value = cardId;
    matchSelect.dispatchEvent(new Event('change'));
  }
}

function showAuthMessage(message, isError = false) {
  authMessage.textContent = message;
  authMessage.classList.toggle('is-error', isError);
}

function setAuthMode(mode) {
  authMode = mode;
  const isSignUp = mode === 'signup';
  const isRecovery = mode === 'recovery';
  if (!isRecovery) recoveryVerified = false;
  authSubmitButton.disabled = isRecovery && !recoveryVerified;
  displayNameField.hidden = !isSignUp;
  displayNameInput.required = isSignUp;
  emailAddressField.hidden = isRecovery;
  emailInput.required = !isRecovery;
  passwordInput.autocomplete = isSignUp || isRecovery ? 'new-password' : 'current-password';
  forgotPasswordButton.hidden = isSignUp || isRecovery;
  authSubmitButton.textContent = isRecovery ? 'Set new password' : isSignUp ? 'Create account' : 'Sign in';
  authModeSelector.hidden = isRecovery;
  authDivider.hidden = isRecovery;
  providerAccess.hidden = isRecovery;
  authAccessNote.hidden = isRecovery;
  authTitle.innerHTML = isRecovery ? 'Set a new<br><em>password.</em>' : 'Your round.<br><em>Your team.</em>';
  authIntro.textContent = isRecovery
    ? 'Choose a new password with at least 8 characters.'
    : 'Sign in or create an account to join your team, follow every match, and keep your scores in one place.';
  signInModeButton.classList.toggle('is-active', !isSignUp);
  signUpModeButton.classList.toggle('is-active', isSignUp);
  signInModeButton.setAttribute('aria-selected', String(!isSignUp));
  signUpModeButton.setAttribute('aria-selected', String(isSignUp));
  showAuthMessage('');
}

function setSyncStatus(message, busy = false) {
  if (message === 'Synced' && standingsSync) { message = standingsSync; busy = true; }
  const element = document.querySelector('#syncStatus');
  element.lastChild.textContent = ` ${message}`;
  element.querySelector('i').style.background = busy ? '#d99a2b' : '#46b96a';
}

function showMessage(message, isError = false) {
  const element = document.querySelector('#saveMessage');
  element.textContent = message;
  element.style.color = isError ? '#9b1730' : '';
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatName(value = '') {
  return value.replace('fourball', 'Four-Ball').replace('foursomes', 'Foursomes')
    .replace('singles', 'Singles').replace('scramble', 'Scramble')
    .replace('shamble', 'Shamble').replace('chapman', 'Chapman');
}

function showMemberView(viewName, revisit = false, cupTarget = null) {
  if (viewName !== 'score' && !document.querySelector('#scoreView').hidden) cardVersion++;
  document.querySelectorAll('.member-view').forEach(view => {
    view.hidden = view.dataset.view !== viewName;
  });
  document.querySelectorAll('[data-member-view]').forEach(button => {
    const active = button.dataset.memberView === viewName;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-current', active ? 'page' : 'false');
  });
  if (viewName === 'score') void cupPlay?.visit(cupTarget);
  else cupPlay?.suspend();
  if (viewName === 'home' || (cupPlay && viewName === 'cup')) {
    // The initial Home already loaded its native rows. A return visit can see
    // settlement by another phone without fetching anybody's scorecard.
    void refreshCompetitionPoints({ native:cupPlay && (revisit || viewName === 'cup') });
  }
  if (viewName === 'home') weekendNext.visit(); else weekendNext.suspend();
  if (revisit) void refreshVisibleTeams();
}

function renderProfileAvatar() {
  const name = playerData?.profile?.display_name || session?.user?.user_metadata?.full_name || 'Golfer';
  const uploadedPath = playerData?.profile?.profile_photo_path;
  const avatarUrl = playerData?.profilePhotoUrls?.[uploadedPath] || profileAvatarUrl(session?.user?.user_metadata);
  profilePhotoRemove.hidden = !uploadedPath;
  document.querySelectorAll('[data-profile-avatar]').forEach(avatar => {
    avatar.replaceChildren();
    if (avatarUrl) {
      const image = document.createElement('img');
      image.src = avatarUrl;
      image.alt = '';
      image.referrerPolicy = 'no-referrer';
      avatar.append(image);
    } else {
      avatar.textContent = avatarInitials(name);
    }
  });
}

function openProfileSetup() {
  profileDisplayName.value = playerData.profile.display_name || session.user.user_metadata?.full_name || '';
  profileHandicap.value = onFileHandicap(playerData.profile) ?? '';
  profilePhotoInput.value = '';
  profileSetupMessage.textContent = '';
  profileSetupMessage.classList.remove('is-error');
  renderProfileAvatar();
  if (typeof profileSetupDialog.showModal === 'function') {
    if (!profileSetupDialog.open) profileSetupDialog.showModal();
  } else {
    profileSetupDialog.setAttribute('open', '');
  }
  profileDisplayName.focus();
}

function closeProfileSetup() {
  if (typeof profileSetupDialog.close === 'function' && profileSetupDialog.open) {
    profileSetupDialog.close();
  } else {
    profileSetupDialog.removeAttribute('open');
  }
}

async function saveMemberProfile(displayName, handicapIndex) {
  const userId=session.user.id;
  const saved=await saveProfile(userId, displayName, handicapIndex);
  if (session?.user?.id!==userId || playerData.profile.id!==userId) throw new Error('The signed-in player changed. Reload to check the saved profile.');
  teamRead++; // A roster read started before this save must not restore the old index.
  Object.assign(playerData.profile, saved);
  const mine = playerData.players.find(row => row.user_id === session.user.id);
  if (mine) mine.profiles = { ...mine.profiles, ...saved };
  renderHomeSummary();
  renderPlayers();
}

function renderHomeTeam(membership) {
  document.querySelector('#homeTeam').textContent = membership?.team === 'cardinal' ? 'Blue' : membership?.team === 'silver' ? 'White' : 'Unassigned';
}

function renderProfileHandicap() {
  const index = onFileHandicap(playerData.profile);
  document.querySelector('#homeHandicap').textContent = index ?? 'Not entered';
  handicapInput.placeholder = index === null ? 'Not entered' : '';
  if (!scoreIndexEdited && handicapInput.value !== String(index ?? '')) {
    handicapInput.value = index ?? '';
    updateCourseHandicap();
  }
}

function renderHomeSummary() {
  const tournament = playerData.tournament;
  const membership = playerData.players.find(row => row.user_id === session.user.id)
    ?? playerData.memberships.find(item => item.tournaments?.id === tournament?.id && item.status === 'active');
  document.querySelector('#homeSeason').textContent = tournament?.name
    ?? `${tournament?.edition_year ?? ''} Hereford Cup`.trim();
  const statusLabels = { setup: 'Preseason', open: 'Open', live: 'Live', complete: 'Complete', archived: 'Archived' };
  document.querySelector('#homeTournamentStatus').textContent = (statusLabels[tournament?.status] ?? 'Season').toUpperCase();
  renderProfileAvatar();
  renderProfileHandicap();
  renderHomeTeam(membership);
  document.querySelector('#homeRounds').textContent = summarizePlayerStats(playerData.statistics, session.user.id).rounds;
  const start = formatHomeDate(tournament?.starts_on, { year: 'numeric' });
  document.querySelector('#homeTournamentMeta').textContent = start
    ? `${start} · Your schedule, matches, and Cup standing.`
    : 'Your schedule, matches, and Cup standing in one place.';
  const tripRange = formatHomeDateRange(tournament?.starts_on, tournament?.ends_on);
  document.querySelector('#homeScheduleTitle').textContent = tripRange ? `${tripRange} itinerary` : 'Tournament itinerary';
}

function memberSegmentLabel(segment) {
  const label = formatSegmentLabel({ startHole: segment.start_hole, endHole: segment.end_hole, format: segment.format,
    scoringMode: segment.scoring_mode, handicapAllowance: segment.handicap_allowance, pointValue: segment.point_value });
  return matchStrokeRule(segment) ? `${label} · Match limit: one stroke per hole` : label;
}

function renderLiveMatch(next) {
  const texas = (next?.choices || [next]).filter(card => card?.kind === 'texas' && card.edition === playerData?.tournament?.id);
  if (texas.length) renderRecentResults(texas);
  const preview = document.querySelector('#matchPreview');
  const panel = document.querySelector('#liveMatchPanel');
  const match = next?.route === 'match' && next.edition === playerData?.tournament?.id && next.match?.id === next.cardId ? next.match : null;
  const live = match && next.underway;
  const label = document.querySelector('#liveMatchLabel');
  preview.replaceChildren();
  label.textContent = live ? 'LIVE NOW' : 'NEXT MATCH';
  panel.classList.toggle('is-live', Boolean(live));
  panel.hidden = !match || next.kind === 'texas'; // Texas partners and pair times are already on the main action.
  if (panel.hidden) return;
  preview.classList.remove('empty-panel');
  preview.append(element('strong', '', match.name));
  const course = match.courses?.name ?? 'Course to be announced';
  const date = formatHomeDate(match.starts_at, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  preview.append(element('span', '', [date && `${date} ET`, course, formatName(match.format), formatName(match.scoring_mode)].filter(Boolean).join(' · ')));
  const segments = assignedSegmentsForPlayer(match.match_segments, session.user.id);
  for (const segment of segments) {
    preview.append(element('span', '', memberSegmentLabel(segment)));
    const relationships = segmentRelationships(segment, session.user.id);
    if (relationships.partners.length) {
      preview.append(element('span', '', `Partner: ${relationships.partners.join(', ')}`));
    }
    preview.append(element('span', '', `Opponent${relationships.opponents.length === 1 ? '' : 's'}: ${relationships.opponents.join(', ') || 'TBA'}`));
  }
}

function sideVerdict(match, segment) {
  if (!cupPlay || resultStatus(match.id,'') || segment.format === 'scramble' || !(segment.point_value > 0) || segment.status !== 'final' || !segment.holes_played) return '';
  return formatMatchStatus({ differential:segment.differential, holesPlayed:segment.holes_played },
    segmentHoleCount({startHole:segment.start_hole, endHole:segment.end_hole}));
}

function renderRecentResults(currentTexas = []) {
  const container = document.querySelector('#recentResults');
  container.replaceChildren();
  const squads = new Map(playerData.scrambleSquads.map(s => [s.match_id, s]));
  const scoring = new Map(currentTexas.map(c => [c.cardId, c.underway]));
  const matches = orderHomeMatches(standingsMatches().map(match => {
    const squad = squads.get(match.id), players = match.match_players || [], side = players[0]?.team;
    // Other members can see a one-side scramble lineup, not necessarily its private shared scores.
    const oneSide = match.format === 'scramble' && ['cardinal','silver'].includes(side) && players.every(p => p.team === side);
    if (!squad && !oneSide) return match;
    const started = scoring.get(match.id) ?? squad?.texas_scramble_hole_scores?.some(h => h.id && h.squad_id === squad.id);
    const lockedTeeOnly = match.status === 'live' && !started;
    return { ...match, status: lockedTeeOnly ? 'scheduled' : match.status,
      teeTimeOnly: lockedTeeOnly && Date.parse(match.starts_at) <= Date.now(),
      partners: (squad?.texas_scramble_squad_players || players).map(p => p.profiles?.display_name).filter(Boolean).join(' & ') };
  })).slice(0, 6);
  if (!matches.length) {
    container.append(element('p', 'empty-panel', 'Matches will appear when pairings are published.'));
    return;
  }
  for (const match of matches) {
    const row = element('article', 'home-result-item');
    const meta = element('div', 'result-meta');
    const status = match.status === 'live' ? 'LIVE' : match.status === 'final' ? 'FINAL' : match.teeTimeOnly ? 'TEE TIME' : 'UP NEXT';
    meta.append(element('strong', match.status === 'live' ? 'is-live' : '', resultStatus(match.id,status)));
    const time = element('time', '', formatHomeDate(match.starts_at, { weekday: 'short' }).toUpperCase());
    if (match.starts_at) time.dateTime = match.starts_at;
    meta.append(time);
    const details = element('div', 'result-details');
    details.append(element('strong', '', match.name));
    const matchup = match.partners ?? formatMatchupPlayers(match.match_players);
    const context = [matchup, match.courses?.name, formatName(match.format)].filter(Boolean).join(' · ');
    details.append(element('span', '', context || 'Pairing details pending'));
    if (cupPlay) for (const nine of match.match_segments) {
      const verdict = sideVerdict(match,nine);
      if (verdict) details.append(element('span', '', `Holes ${nine.start_hole}–${nine.end_hole}: ${verdict}`));
    }
    const commentary = commentaryForMatch(playerData.commentaries, match.id);
    if (commentary) {
      const commentaryBlock = element('div', 'result-commentary');
      const provenance = commentary.ai_generated
        ? 'AI-generated'
        : 'Administrator edited';
      commentaryBlock.append(
        element('small', 'result-commentary-label', provenance),
        element('p', '', commentary.commentary),
      );
      details.append(commentaryBlock);
    }
    row.append(meta, details);
    container.append(row);
  }
}

let regularCupPoints = { cardinal: 0, silver: 0 };
let extraCupPoints;
let pointsRequest = 0;
let standingsSync = '', standingsNote = '';
let cupBoard;
let memberSkills;

function visibleCupSkills() {
  const scope = cupPlay && cupScope();
  return memberSkills && scope && memberSkills.edition === scope.edition && memberSkills.userId === scope.userId && memberSkills.visible() ? memberSkills : null;
}

// Join the mounted, read-only disclosure to the standings request. It never
// supplies points: the aggregate still comes from the edition's result ledger.
function bindCupSkills(view) {
  memberSkills = view;
  return () => { if (visibleCupSkills() === view) return refreshCompetitionPoints({ native:true }); };
}

async function readCupAwards(client, edition, skills, stillCurrent) {
  const totals = () => readCompetitionSummary(client, edition).catch(() => null);
  if (!skills) return { points:await totals() };

  // These RPCs have separate database snapshots. Bracket the total with the
  // contest revisions; if a Save/Reopen crossed it, retry that read just once.
  const read = () => skills.read().catch(() => null);
  let sheet = await read();
  for (let attempt = 0; attempt < 2 && await stillCurrent(); attempt++) {
    const points = await totals();
    if (!points || !sheet || !skills.visible() || !await stillCurrent()) return { points, sheet };
    const next = await read();
    if (!next || (next.contests.length === sheet.contests.length && next.contests.every((e,i) =>
      e.id === sheet.contests[i].id && e.revision === sheet.contests[i].revision))) return { points, sheet:next };
    sheet = next;
  }
  return { points:null, sheet }; // Still changing: show the known result, not a mismatched score.
}

function standingsBoard() {
  const scope = cupPlay && cupScope();
  if (!scope) return null;
  if (cupBoard?.snapshot !== playerData || cupBoard.edition !== scope.edition || cupBoard.userId !== scope.userId) {
    const matches = playerData.matches.filter(m => m.tournament_id === scope.edition);
    cupBoard = { snapshot:playerData, edition:scope.edition, userId:scope.userId,
      rows:initialCupResults(matches,playerData.segments), pending:new Map(), unavailable:new Set() };
  }
  return cupBoard;
}
function standingsMatches() {
  if (cupPlay) return [...(standingsBoard()?.rows.values() ?? [])];
  return playerData.matches.map(m => ({ ...m, match_segments:playerData.segments.filter(s => s.match_id === m.id) }));
}
function resultStatus(id, known) {
  const board = standingsBoard();
  if (board?.unavailable.has(id)) return 'RESULT UNAVAILABLE';
  return board?.pending.has(id) ? 'CHECKING RESULT' : known;
}

function standingsUnavailable() {
  extraCupPoints = null;
  standingsNote = cupPlay ? 'Cup standings unavailable. Reopen Home or Cup to retry.' : 'Cup totals unavailable. Reopen Home to retry.';
  standingsSync = cupPlay ? 'Standings unavailable' : '';
}

function nativeNineSettled(match) {
  if (cupPlay) void refreshCompetitionPoints({ settled:{ ...match, match_segments:playerData.segments.filter(s => s.match_id === match.id) } });
}

function displayCompetitionPoints() {
  const ready = !standingsNote && extraCupPoints && extraCupPoints.id === playerData?.tournament?.id && extraCupPoints.userId === session?.user?.id;
  const blue = ready ? regularCupPoints.cardinal + extraCupPoints.blue : '—';
  const white = ready ? regularCupPoints.silver + extraCupPoints.white : '—';
  const showCupStandings = cupPlay && cupScope();
  document.querySelector('#cupStandings').hidden = !showCupStandings;
  for (const selector of showCupStandings ? ['#cupScorePreview','#cupStandingsScore'] : ['#cupScorePreview']) {
    const [b,w] = document.querySelectorAll(`${selector} strong`);
    b.textContent = blue; w.textContent = white;
  }
  document.querySelector('#cupPointsStatus').textContent = standingsNote;
  document.querySelector('#cupStandingsStatus').textContent = standingsNote;
}

async function refreshCompetitionPoints({ native = false, settled } = {}) {
  const snapshot = playerData, id = snapshot?.tournament?.id, userId = session?.user?.id;
  if (!id) return;
  const board = standingsBoard();
  if (settled) {
    if (!board || settled.tournament_id !== id) return;
    board.pending.set(settled.id, settled);
    if (!board.rows.has(settled.id)) board.rows.set(settled.id, settled);
  }
  const request = ++pointsRequest;
  const current = () => request === pointsRequest && playerData === snapshot && snapshot.tournament?.id === id && session?.user?.id === userId;
  const skills = visibleCupSkills();
  skills?.checking();
  const showSkills = data => { if (skills && visibleCupSkills() === skills) skills.show(data); };
  const checkResults = board && (native || board.pending.size || board.unavailable.size);
  const stillCurrent = async () => {
    if (!current()) return false;
    if (cupPlay && ((await getCurrentSession())?.user?.id !== userId || !cupScope() || standingsBoard() !== board)) throw new Error('Playing account changed');
    return current();
  };
  if (checkResults) {
    standingsSync = 'Checking standings…'; standingsNote = 'Checking Cup standings…';
    if (settled) { renderCup(); renderRecentResults(); } else displayCompetitionPoints();
    setSyncStatus(standingsSync, true);
  }
  try {
    const client = await getSupabase();
    if (!await stillCurrent()) return;
    const [{points, sheet}, results] = await Promise.all([readCupAwards(client,id,skills,stillCurrent),
      checkResults ? readCupResults(client,id,board.rows,board.pending).catch(() => null) : null]);
    if (!await stillCurrent()) return;
    showSkills(sheet);
    const wasChecking = Boolean(standingsSync);
    standingsSync = ''; standingsNote = '';
    if (points && (!checkResults || results?.complete)) extraCupPoints = { id, userId, ...points }; else standingsUnavailable();
    if (checkResults) {
      if (results) {
        board.rows = results.rows; board.unavailable = results.unavailable;
        for (const key of board.pending.keys()) if (!board.unavailable.has(key)) board.pending.delete(key);
      } else {
        // A transport failure cannot revoke an unrelated verified final. Don't
        // present an old scheduled row (or the aggregate) as a current verdict.
        for (const m of board.rows.values()) if (m.status !== 'final' || board.pending.has(m.id)) board.unavailable.add(m.id);
      }
      renderCup(); renderRecentResults();
      if (settled && !document.querySelector('#homeView').hidden) weekendNext.visit();
    } else displayCompetitionPoints();
    if (wasChecking || standingsSync) setSyncStatus('Synced');
  } catch {
    if (!current()) return;
    showSkills(null);
    standingsUnavailable();
    if (standingsSync) setSyncStatus(standingsSync, true);
    if (board) {
      board.unavailable = new Set(board.rows.keys());
      renderCup(); renderRecentResults();
    } else displayCompetitionPoints();
  }
}

function renderCup() {
  const matchList = document.querySelector('#cupMatchList');
  matchList.replaceChildren();
  const matches = standingsMatches();
  if (!matches.length) {
    matchList.append(element('p', 'empty-panel', 'Pairings will appear after the administrator publishes them.'));
  }
  for (const match of matches) {
    const row = element('article', 'match-list-item');
    const details = element('div');
    details.append(element('strong', '', match.name));
    details.append(element('small', '', `${match.courses?.name ?? 'Course TBA'} · ${formatName(match.format)}`));
    for (const segment of match.match_segments) {
      details.append(element('small', '', memberSegmentLabel(segment)));
      const verdict = sideVerdict(match,segment);
      if (verdict) details.append(element('small', '', verdict));
      const names = (segment.match_segment_players ?? []).map(player => player.profiles?.display_name || 'Player');
      details.append(element('small', '', `Assignments: ${names.join(', ') || 'TBA'}`));
    }
    row.append(details, element('strong', '', resultStatus(match.id,match.status.toUpperCase())));
    matchList.append(row);
  }

  regularCupPoints = cupPlay ? nativeCupPoints(matches) : playerData.segments.reduce((sum, segment) => {
    const points = matchPoints(
      { differential: Number(segment.differential), holesPlayed: Number(segment.holes_played) },
      segmentHoleCount({ startHole: segment.start_hole, endHole: segment.end_hole }),
      Number(segment.point_value),
    );
    sum.cardinal += points.cardinal;
    sum.silver += points.silver;
    return sum;
  }, { cardinal: 0, silver: 0 });
  displayCompetitionPoints();
}

function appendStat(container, label, value) {
  const item = element('div', 'stat-item');
  item.append(element('small', '', label), element('strong', '', value ?? '—'));
  container.append(item);
}

function renderStats() {
  const league = summarizeLeagueStats(playerData.statistics);
  const mine = summarizePlayerStats(playerData.statistics, session.user.id);
  const leagueContainer = document.querySelector('#leagueStats');
  const playerContainer = document.querySelector('#playerStats');
  const homePlayerContainer = document.querySelector('#homePlayerStats');
  leagueContainer.replaceChildren();
  playerContainer.replaceChildren();
  homePlayerContainer.replaceChildren();
  appendStat(leagueContainer, 'ROUNDS', league.rounds);
  appendStat(leagueContainer, 'PLAYERS', league.players);
  appendStat(leagueContainer, 'HOLES', league.holes);
  appendStat(leagueContainer, 'AVG TO PAR', league.averageToPar);
  appendStat(playerContainer, 'ROUNDS', mine.rounds);
  appendStat(playerContainer, 'HOLES', mine.holes);
  appendStat(playerContainer, 'AVG GROSS', mine.averageGross);
  appendStat(playerContainer, 'BEST TO PAR', mine.bestToPar);
  appendStat(homePlayerContainer, 'OFFICIAL ROUNDS', mine.rounds);
  appendStat(homePlayerContainer, 'HOLES', mine.holes);
  appendStat(homePlayerContainer, 'BEST TO PAR', mine.bestToPar);
}

let teamRead = 0;
function teamViewVisible() {
  return !document.hidden && !dashboardView.hidden && (!document.querySelector('#homeView').hidden || !document.querySelector('#moreView').hidden);
}

async function refreshVisibleTeams() {
  const snapshot = playerData, id = snapshot?.tournament?.id, userId = session?.user.id;
  const current = () => id && userId && playerData === snapshot && snapshot.tournament?.id === id && session?.user.id === userId
    && teamViewVisible() && snapshot.memberships.some(m => m.tournaments?.id === id && m.status === 'active');
  if (!current()) return;
  const request = ++teamRead;
  try {
    const client = await getSupabase();
    const { data: roster, error } = await client.from('tournament_memberships')
      .select('user_id,status,role,team,profiles!tournament_memberships_user_id_fkey(display_name,handicap_index,handicap_needs_entry,profile_photo_path)')
      .eq('tournament_id', id).eq('status', 'active');
    if (error || !Array.isArray(roster) || request !== teamRead || !current()) return;
    const mine = roster.find(row => row.user_id === userId);
    if (!mine) return; // The existing own-membership monitor handles loss of access.
    renderHomeTeam(mine);
    const before = onFileHandicap(snapshot.profile), after = onFileHandicap(mine.profiles);
    if (mine.profiles && before !== after) {
      snapshot.profile.handicap_index = mine.profiles.handicap_index;
      snapshot.profile.handicap_needs_entry = mine.profiles.handicap_needs_entry === true;
      renderProfileHandicap();
    }
    const previous = new Map(snapshot.players.map(row => [row.user_id, row]));
    if (previous.size === roster.length && roster.every(row => {
      const old = previous.get(row.user_id);
      return old && old.team === row.team && onFileHandicap(old.profiles) === onFileHandicap(row.profiles);
    })) return;
    snapshot.players = roster;
    renderPlayers(); // Keep the signed photo URLs and all unrelated forms and scorecards.
  } catch { /* Keep the last snapshot on transport failure; the next visit retries. */ }
}

function renderPlayers() {
  const container = document.querySelector('#playersList');
  const memberships = playerData.players.map(row => ({ ...row,
    profiles: { ...row.profiles, handicap_index: onFileHandicap(row.profiles) },
  }));
  const players = playerDirectoryEntries(memberships, playerData.statistics);
  container.replaceChildren();
  if (!players.length) {
    container.append(element('p', 'empty-panel', 'Players will appear when the roster is published.'));
    return;
  }
  for (const player of players) {
    const card = element('article', `player-directory-card${player.userId === session.user.id ? ' is-you' : ''}`);
    const avatar = element('span', 'profile-avatar player-directory-avatar', avatarInitials(player.displayName));
    const photoUrl = playerData.profilePhotoUrls?.[player.photoPath];
    if (photoUrl) {
      const image = document.createElement('img');
      image.src = photoUrl;
      image.alt = '';
      image.referrerPolicy = 'no-referrer';
      avatar.replaceChildren(image);
    }
    avatar.setAttribute('aria-hidden', 'true');
    const identity = element('div', 'player-directory-identity');
    const nameRow = element('div', 'player-directory-name');
    nameRow.append(element('strong', '', player.displayName));
    if (player.userId === session.user.id) nameRow.append(element('span', 'player-you-badge', 'You'));
    identity.append(nameRow, element('small', '', `${player.team} · ${player.role}`));
    const metrics = element('div', 'player-directory-metrics');
    const handicap = element('span');
    handicap.append(element('small', '', 'HANDICAP'), element('strong', '', player.handicapIndex ?? 'Not entered'));
    const rounds = element('span');
    rounds.append(element('small', '', 'ROUNDS'), element('strong', '', player.rounds));
    metrics.append(handicap, rounds);
    card.append(avatar, identity, metrics);
    container.append(card);
  }
}

function renderRules() {
  const container = document.querySelector('#rulesList');
  container.replaceChildren();
  if (!playerData.rules.length) {
    container.append(element('p', 'empty-panel', 'Rules will appear after the administrator publishes them.'));
    return;
  }
  for (const rule of playerData.rules) {
    const article = element('article');
    article.append(element('h3', '', rule.title), element('p', '', rule.body));
    container.append(article);
  }
}

function renderNotificationPreferences() {
  const preferences = playerData.notificationPreferences ?? {
    reminders_enabled: true,
    schedule_updates_enabled: true,
    new_member_admin_enabled: true,
    draft_pick_channel: 'email',
    sms_consent_granted: false,
    phone_verified: false,
    masked_phone: null,
    sms_rollout_available: false,
  };
  const verifiedPhone = session?.user?.phone_confirmed_at ? session.user.phone?.trim() : '';
  if (verifiedPhone && !preferences.phone_verified) {
    preferences.phone_verified = true;
    preferences.masked_phone = `••• ••• ${verifiedPhone.replace(/\D/g, '').slice(-4)}`;
  }
  notificationPreferencesForm.elements.remindersEnabled.checked = preferences.reminders_enabled;
  notificationPreferencesForm.elements.scheduleUpdatesEnabled.checked = preferences.schedule_updates_enabled;
  notificationPreferencesForm.elements.newMemberAdminEnabled.checked = preferences.new_member_admin_enabled;
  const channel = notificationPreferencesForm.querySelector(`[name="draftPickChannel"][value="${preferences.draft_pick_channel ?? 'email'}"]`);
  if (channel) channel.checked = true;
  notificationPreferencesForm.elements.smsConsent.checked = Boolean(preferences.sms_consent_granted);
  const smsChannels = notificationPreferencesForm.querySelectorAll('[name="draftPickChannel"][value="sms"], [name="draftPickChannel"][value="both"]');
  smsChannels.forEach(option => { option.disabled = !preferences.sms_rollout_available; });
  notificationSmsAvailability.textContent = preferences.sms_rollout_available
    ? ''
    : 'Text notifications are not available for this account during the controlled rollout. Choose Email or Off.';
  notificationPhoneState.textContent = preferences.phone_verified
    ? `Verified ${preferences.masked_phone ?? ''}`.trim()
    : 'No verified phone';
  const membership = playerData.memberships.find(item => item.tournaments?.id === playerData.tournament?.id);
  notificationPreferencesForm.querySelector('[data-admin-notification]').hidden = membership?.role !== 'admin';
  notificationPreferencesMessage.textContent = '';
}

function renderMemberHome() {
  renderHomeSummary();
  renderMemberItinerary(document.querySelector('#schedulePreview'), playerData.events);
  renderLiveMatch();
  renderRecentResults();
  renderCup();
  renderStats();
  renderPlayers();
  renderRules();
  renderNotificationPreferences();
  showMemberView('home');
}

function currentCourse() {
  return playerData?.courses.find(course => course.id === courseSelect.value);
}

function selectedMatch() {
  return playerData?.assignments.find(item => item.matches?.id === matchSelect.value)?.matches;
}

const currentTournament = status => ['live', 'open', 'setup'].includes(status);

function cupScope() {
  const tournament = playerData?.tournament, userId = session?.user?.id;
  if (!userId || playerData?.profile.id !== userId || !uses2027TeeRules(tournament) || !currentTournament(tournament.status)
      || !playerData.memberships.some(m => m.status === 'active' && m.tournaments?.id === tournament.id)) return null;
  return { userId, edition:tournament.id, tournament, courses:playerData.courses };
}

function hasCorrectionRole(data = playerData) {
  const tournament = data?.tournament;
  return Boolean(tournament?.id && currentTournament(tournament.status) && data.profile?.id === session?.user.id
    && (data.profile.role === 'admin' || data.memberships.some(member => member.tournaments?.id === tournament.id
      && member.status === 'active' && member.role === 'admin')));
}

async function readEditableTournament(tournamentId) {
  const client = await getSupabase();
  const { data, error } = await client.from('tournaments')
    .select('id,status,legacy_editions!legacy_editions_source_tournament_id_fkey(id)').eq('id', tournamentId).maybeSingle();
  if (error) throw error;
  return data?.id === tournamentId && currentTournament(data.status)
    && (data.legacy_editions === null || (Array.isArray(data.legacy_editions) && !data.legacy_editions.length));
}

async function checkCorrectionAccess() {
  editableTournamentId = null;
  const id = playerData?.tournament?.id;
  if (!hasCorrectionRole() || !playerData.assignments.some(item => item.matches?.tournament_id === id)) return;
  try {
    if (await readEditableTournament(id) && playerData.tournament?.id === id && hasCorrectionRole()) editableTournamentId = id;
  } catch { /* Archive status is unknown: keep regular member scoring available, without Edit. */ }
}

function submittedHoleTarget(kind, holeNumber, segmentId) {
  const match = selectedMatch();
  if (!match || !editableTournamentId || match.tournament_id !== editableTournamentId || !hasCorrectionRole()) return null;
  const target = { kind, matchId: match.id, label: `${match.name} · Hole ${holeNumber}` };
  const atHole = score => Number(score.hole_number) === holeNumber;
  if (kind === 'individual') {
    if (!existingRound?.id || existingRound.match_id !== match.id || existingRound.user_id !== session.user.id) return null;
    target.roundId = existingRound.id;
    target.row = existingRound.scores?.find(atHole);
  } else if (kind === 'texas_scramble_hole') {
    const squad = selectedScrambleSquad();
    if (!squad?.texas_scramble_squad_players?.some(player => player.user_id === session.user.id)) return null;
    target.players = squad.texas_scramble_squad_players.map(player => ({ id: player.user_id, name: player.profiles?.display_name || 'Player' }));
    target.row = squad.texas_scramble_hole_scores?.find(atHole);
  } else if (kind === 'match_hole_outcome' && selectedOutcomeSegments().some(segment => segment.id === segmentId)) {
    target.row = playerData.holeOutcomes.find(score => score.segment_id === segmentId && atHole(score));
  }
  return target.row?.id && !unavailableEntries.has(target.row.id) ? target : null;
}

function canEditHole(target) {
  const latest = submittedHoleTarget(target.kind, Number(target.row.hole_number), target.row.segment_id);
  return Boolean(latest && latest.matchId === target.matchId && latest.roundId === target.roundId && latest.row.id === target.row.id);
}

function onOpenedCard(target) {
  return Boolean(target && openCorrection?.version === cardVersion && matchSelect.value === target.matchId
    && openCorrection.target.kind === target.kind && openCorrection.target.row.id === target.row.id);
}

function removeHoleEdits() {
  const focused = document.activeElement?.matches('button[data-edit-hole]');
  document.querySelectorAll('.hole-row [data-edit-hole]').forEach(button => button.remove());
  if (focused) matchSelect.focus({ preventScroll: true });
}

async function verifySubmittedEntry(context) {
  const { target } = context;
  const client = await getSupabase();
  const [table, parent, id] = {
    individual: ['scores', 'round_id', target.roundId],
    texas_scramble_hole: ['texas_scramble_hole_scores', 'squad_id', target.row.squad_id],
    match_hole_outcome: ['match_hole_outcomes', 'segment_id', target.row.segment_id],
  }[target.kind];
  // Refresh the exact submission shown to the player; the individual RPC also
  // checks the expected score ID atomically before updating it.
  const [editable, entry] = await Promise.all([readEditableTournament(editableTournamentId), client.from(table).select('id')
    .eq('id', target.row.id).eq(parent, id).eq('hole_number', target.row.hole_number).maybeSingle()]);
  if (context !== openCorrection || !onOpenedCard(target) || !canEditHole(target)) throw new Error('The selected scorecard changed. Reopen the hole.');
  if (!editable) {
    editableTournamentId = null;
    removeHoleEdits();
    throw new Error('This tournament is closed to corrections.');
  }
  if (entry.error) throw entry.error;
  if (entry.data?.id !== target.row.id) {
    unavailableEntries.add(target.row.id);
    openCorrection.trigger.remove();
    throw new Error('This submitted hole changed or is no longer available. Reopen the card.');
  }
}

async function submitHoleCorrection(payload, individual) {
  const context = openCorrection;
  const target = context?.target;
  if (!onOpenedCard(target) || !canEditHole(target)) throw new Error('The selected scorecard changed. Reopen the hole.');
  const matchesTarget = individual
    ? target.kind === 'individual' && payload.roundId === target.roundId && payload.expectedScoreId === target.row.id
      && Number(payload.holeNumber) === Number(target.row.hole_number) && !payload.deleteScore
    : target.kind !== 'individual' && payload.targetType === target.kind && payload.targetId === target.row.id;
  if (!matchesTarget) throw new Error('The correction target changed. Reopen the hole.');
  if (context.submitted) throw new Error('This correction has already been submitted.');
  context.submitted = true;
  try {
    await verifySubmittedEntry(context);
    return await (individual ? correctHoleScore(payload) : correctTeamScoreEntry(payload));
  } catch (error) { context.submitted = false; throw error; }
}

function notifyHoleCorrection(message, isError, target) {
  if (onOpenedCard(target)) showMessage(message, isError);
}

// Do not run setup or dispatch a match change after a correction: both reset the
// player's scorecard. Preserve drafts as they are *now*, not when Edit opened.
function redrawCorrectedCard() {
  const focus = document.activeElement;
  const trigger = openCorrection?.version === cardVersion ? openCorrection.trigger : null;
  const id = selectedMatch().id;
  redrawFromLedger(playerData.rounds.find(round => round.match_id === id && round.user_id === session.user.id));
  // The shared dialog restores focus to the original element on close.
  const replacement = trigger && document.querySelector(`[data-edit-hole][data-entry-id="${CSS.escape(trigger.dataset.entryId)}"]`);
  if (replacement && replacement !== trigger) {
    replacement.replaceWith(trigger);
    if (focus === trigger) trigger.focus({ preventScroll: true });
  }
}

function readbackRow(data, target) {
  let rows;
  if (target.kind === 'individual') {
    rows = data.rounds.find(row => row.match_id === target.matchId && row.id === target.roundId && row.user_id === session.user.id)?.scores;
  } else if (target.kind === 'texas_scramble_hole') {
    rows = data.scrambleSquads.find(row => row.match_id === target.matchId)?.texas_scramble_hole_scores;
  } else {
    rows = data.holeOutcomes.filter(row => data.segments.some(segment => segment.id === row.segment_id && segment.match_id === target.matchId));
  }
  return rows?.find(row => row.id === target.row.id && Number(row.hole_number) === Number(target.row.hole_number));
}

async function refreshCorrectedRecap(match, segments) {
  if (match.status !== 'final' || segments.length !== 1 || segments[0].status !== 'final' || segments[0].entry_mode !== 'individual_scores'
    || !['singles', 'fourball'].includes(segments[0].format)) return;
  try {
    const client = await getSupabase();
    const { data, error } = await client.from('commentary_settings').select('enabled').eq('tournament_id', match.tournament_id).maybeSingle();
    if (error) throw error;
    if (!data?.enabled || !hasCorrectionRole() || editableTournamentId !== match.tournament_id) return;
    const recap = await generateMatchCommentary(match.id, { regenerate: true });
    if (!recap?.id || recap.match_id !== match.id) throw new Error('No matching recap was returned.');
    if (playerData.tournament?.id !== match.tournament_id) return;
    playerData.commentaries = playerData.commentaries.filter(item => item.id !== recap.id);
    if (recap.status === 'approved') playerData.commentaries.unshift(recap);
    renderRecentResults();
  } catch (error) { return `Recap refresh failed: ${error.message}`; }
}

async function onHoleCorrectionSaved(target, result) {
  // The write already committed. Keep its returned value even if a later read
  // is offline; never report a failed correction or retry the mutation here.
  const local = readbackRow(playerData, target);
  const saved = target.kind === 'individual' ? result?.score : result;
  if (local && saved?.id === local.id) Object.assign(local, saved);
  let fresh;
  try { fresh = await loadPlayerData(session.user.id); }
  catch (error) {
    if (matchSelect.value === target.matchId) redrawCorrectedCard();
    return `Scorecard and standings refresh failed: ${error.message}. Reload to see the latest result.`;
  }
  const tournamentId = playerData.tournament?.id;
  if (!tournamentId || fresh.tournament?.id !== tournamentId || !hasCorrectionRole(fresh)) {
    editableTournamentId = null;
    removeHoleEdits();
    return 'Tournament access changed. Reopen Play to see the current card.';
  }
  const sameMatch = row => row.match_id === target.matchId;
  const match = fresh.matches.find(row => row.id === target.matchId && row.tournament_id === tournamentId);
  const assignment = playerData.assignments.find(item => item.matches?.id === target.matchId);
  const freshAssignment = fresh.assignments.find(item => item.matches?.id === target.matchId);
  if (!match || !assignment || !freshAssignment) {
    playerData.assignments = playerData.assignments.filter(item => item !== assignment);
    if (matchSelect.value === target.matchId) removeHoleEdits();
    return 'This assigned card is no longer available.';
  }
  Object.assign(assignment.matches, match, { match_handicaps: freshAssignment.matches.match_handicaps ?? [] });
  const segmentIds = new Set([...playerData.segments, ...fresh.segments].filter(sameMatch).map(row => row.id));
  // Standings include every match in this tournament. Keep other scorecards'
  // bound segment objects and draft controls; refresh their result facts.
  playerData.matches = fresh.matches;
  const segmentsById = new Map(playerData.segments.map(row => [row.id, row]));
  playerData.segments = fresh.segments.map(row => Object.assign(segmentsById.get(row.id) ?? {}, row));
  for (const key of ['rounds', 'scrambleSquads', 'holeOutcomes']) {
    const belongs = key === 'holeOutcomes' ? row => segmentIds.has(row.segment_id) : sameMatch;
    playerData[key] = [...playerData[key].filter(row => !belongs(row)), ...fresh[key].filter(belongs)];
  }
  playerData.statistics = fresh.statistics;
  playerData.commentaries = fresh.commentaries;
  if (cupPlay) void refreshCompetitionPoints({ native:true });
  renderLiveMatch();
  renderCup();
  renderRecentResults();
  renderStats();
  if (matchSelect.value === target.matchId) redrawCorrectedCard();
  if (!readbackRow(fresh, target)) return 'The submitted entry is no longer available on this card.';
  return refreshCorrectedRecap(match, fresh.segments.filter(sameMatch));
}

function appendHoleEdit(row, target) {
  if (!target) return;
  const button = element('button', 'hole-edit-trigger', 'Edit');
  button.type = 'button';
  button.dataset.editHole = target.kind;
  button.dataset.entryId = target.row.id;
  button.dataset.hole = target.row.hole_number;
  if (target.roundId) button.dataset.roundId = target.roundId;
  button.setAttribute('aria-label', `Edit ${target.label}`);
  button.addEventListener('click', async () => {
    const version = cardVersion;
    if (!canEditHole(target)) return;
    try {
      const { createHoleEditor } = await import('./scorecard-hole-editor.js?v=compact-scorecard-1');
      if (version !== cardVersion || !button.isConnected || !canEditHole(target)) return;
      const latest = submittedHoleTarget(target.kind, Number(target.row.hole_number), target.row.segment_id);
      openCorrection = { target: latest, trigger: button, version };
      holeEditor ??= createHoleEditor({
        canEdit: (t = openCorrection?.target) => onOpenedCard(t) && canEditHole(openCorrection.target),
        correctHoleScore: payload => submitHoleCorrection(payload, true),
        correctTeamScoreEntry: payload => submitHoleCorrection(payload, false),
        onSaved: onHoleCorrectionSaved, notify: notifyHoleCorrection,
      });
      holeEditor.open({ ...latest, row: { ...latest.row } }, button);
    } catch (error) {
      if (version === cardVersion) showMessage(`Could not open the submitted hole: ${error.message}`, true);
    }
  });
  row.querySelector('.hole-meta').append(button);
}

function selectedScrambleSquad() {
  return playerData?.scrambleSquads?.find(squad => squad.match_id === matchSelect.value);
}

function selectedOutcomeSegments() {
  return selectedMatchSegments().filter(segment => segment.entry_mode === 'hole_outcomes');
}

function selectedIndividualSegments() {
  return selectedMatchSegments().filter(segment => segment.entry_mode !== 'hole_outcomes');
}

function selectNextPlayableAssignment() {
  const playable = playerData.assignments
    .map(assignment => assignment.matches)
    .filter(match => match && match.status !== 'final')
    .sort((left, right) => new Date(left.starts_at || 0) - new Date(right.starts_at || 0));
  if (!playable.length) return;
  matchSelect.value = playable[0].id;
  matchSelect.dispatchEvent(new Event('change'));
}

function renderAssignmentSummary() {
  assignmentSummary.replaceChildren();
  const match = selectedMatch();
  if (!match) {
    assignmentSummary.append(element('p', '', 'Standalone gross scorecard. Select a course, tee, and hole range.'));
    return;
  }
  const squad = selectedScrambleSquad();
  const heading = element('strong', '', match.name);
  const details = document.createElement('ul');
  const add = text => details.append(element('li', '', text));
  if (squad) {
    const sessionRecord = squad.texas_scramble_sessions;
    const partners = (squad.texas_scramble_squad_players ?? []).map(player => player.profiles?.display_name || 'Player').join(', ');
    add(`Texas Scramble · ${squad.side === 'cardinal' ? 'Blue' : 'White'} · ${squad.label}`);
    add(`Squad: ${partners}`);
    add('Net stroke play · WHS team allowance · one Cup point per stroke under net par');
    add(`${sessionRecord.required_tee_shots} selected tee shots required from each player`);
    add(sessionRecord.course_id ? 'Course and tee are shared and locked for every squad.' : 'Select the course and tee; the first saved choice becomes shared for every squad.');
  } else {
    for (const segment of selectedMatchSegments()) {
      const entry = segment.entry_mode === 'hole_outcomes' ? 'Hole winner entry' : 'Full player scores';
      add(`${memberSegmentLabel(segment)} · ${entry}`);
      const { opponents } = segmentRelationships(segment, session.user.id);
      if (opponents.length) add(`Opponent${opponents.length === 1 ? '' : 's'}: ${opponents.join(', ')}`);
    }
    const rule = selectedMatchSegments().map(matchStrokeRule).find(Boolean);
    if (rule) add(rule);
  }
  assignmentSummary.append(heading, details);
}

function selectedMatchSegments() {
  const match = selectedMatch();
  if (!match) return [];
  const matchSegments = playerData.segments.filter(segment => segment.match_id === match.id);
  return assignedSegmentsForPlayer(matchSegments, session.user.id);
}

function individualHoleNumbers() {
  const segments = selectedIndividualSegments();
  // An outcome-only assignment must not fall back to a standalone 18-hole card.
  if (!segments.length && selectedOutcomeSegments().length) return [];
  return holeNumbersForRound(holeRangeSelect.value, segments);
}

function unsavedIndividualScores() {
  const holes = new Set(individualHoleNumbers());
  return unsavedScoreRows(scores).filter(score => holes.has(score.hole_number));
}

function syncHoleRangeControl() {
  holeRangeSelect.querySelector('option[data-assigned]')?.remove();
  const match = selectedMatch();
  holeRangeSelect.disabled = Boolean(match);
  if (!match) return;

  const holes = holeNumbersForRound('18', selectedMatchSegments());
  const key = holes.join(',');
  if (key === '1,2,3,4,5,6,7,8,9') holeRangeSelect.value = 'front9';
  else if (key === '10,11,12,13,14,15,16,17,18') holeRangeSelect.value = 'back9';
  else if (key === Array.from({ length: 18 }, (_, index) => index + 1).join(',')) holeRangeSelect.value = '18';
  else {
    const option = new Option(`${holes.length} assigned holes`, 'assigned');
    option.dataset.assigned = 'true';
    holeRangeSelect.add(option);
    holeRangeSelect.value = 'assigned';
  }
}

function scoreEntryBlockReason() {
  return individualEntryBlockReason(selectedIndividualSegments());
}

function selectedScoringMode() {
  const match = selectedMatch();
  if (!match) return 'gross';
  return assignedRoundScoringMode(match, selectedIndividualSegments());
}

function baseCourseHandicap() {
  if (!selectedTee) return null;
  if (existingRound?.match_id && existingRound.match_id === matchSelect.value && existingRound.tee_id === selectedTee.id) {
    return existingRound.course_handicap ?? null;
  }
  if (handicapInput.value === '') return null;
  return courseHandicapForTee(handicapInput.value, selectedTee, 'net');
}

function updateScoreModeHelp() {
  const help = document.querySelector('#scoreModeHelp');
  const courseMath = 'Course handicap is calculated from your index, tee rating, slope, and rating par.';
  const segmentMath = 'Gross holes ignore handicap strokes; net holes apply the segment allowance.';
  help.textContent = selectedMatch()
    ? `${courseMath} ${segmentMath} A saved round keeps its original course handicap.`
    : `No assigned match uses a standalone gross scorecard. ${courseMath} ${segmentMath}`;
}

function updateCourseHandicap() {
  const handicap = baseCourseHandicap();
  document.querySelector('#courseHandicap').textContent = handicap ?? (!selectedTee || handicapInput.value === '' ? '—' : 'Rating pending');
  if (selectedTee && (!saveButton.hidden || handicap !== null)) updateSummary();
  return handicap;
}

function yourMatchStrokes(segment) {
  const match = selectedMatch();
  if (!match || !selectedTee || !matchStrokeRule(segment)) return null;
  // The player's first save can postdate the assignment read. Use the actual returned round.
  const rounds = match.match_handicaps ?? [];
  const own = existingRound?.match_id === match.id && existingRound.user_id === session.user.id ? existingRound : null;
  const snapshot = rounds.find(r => r.user_id === session.user.id && r.match_id === match.id);
  if ((own ?? snapshot)?.tee_id !== selectedTee.id || (snapshot && snapshot.tee_id !== selectedTee.id)) return null;
  return playerMatchStrokes(segment, session.user.id,
    own && !snapshot ? [...rounds, own] : rounds,
    currentCourse()?.tees ?? []);
}

function updateSummary() {
  const playableHoles = new Set(individualHoleNumbers());
  const completed = scores.filter(score => playableHoles.has(score.hole_number) && Number(score.gross_score) > 0);
  const gross = completed.reduce((total, score) => total + Number(score.gross_score), 0);
  const holes = selectedTee?.holes ?? [];
  const par = completed.reduce((total, score) => {
    const hole = holes.find(item => item.hole_number === score.hole_number);
    return total + Number(hole?.par ?? 0);
  }, 0);
  const scoringMode = selectedScoringMode();
  const calculatedHandicap = baseCourseHandicap();
  const courseHandicap = calculatedHandicap ?? (scoringMode === 'gross' ? 0 : null);
  const segments = selectedIndividualSegments();
  const adjusted = courseHandicap === null ? null : completed.reduce((total, score) => {
    const hole = holes.find(item => item.hole_number === score.hole_number);
    const segment = segments.find(item => score.hole_number >= item.start_hole && score.hole_number <= item.end_hole)
      ?? { scoring_mode: scoringMode, handicap_allowance: scoringMode === 'net' ? 100 : null };
    return total + scoreIndividualHoleForSegment({
      grossScore: score.gross_score,
      strokeIndex: hole?.stroke_index ?? score.hole_number,
      courseHandicap,
      segment,
    });
  }, 0);
  document.querySelector('#holesCompleted').textContent = completed.length;
  document.querySelector('#grossTotal').textContent = completed.length ? gross : '—';
  const adjustedLabel = document.querySelector('#adjustedLabel');
  adjustedLabel.textContent = segments.length ? 'SEGMENT TOTALS' : 'ADJUSTED';
  document.querySelector('#netTotal').textContent = segments.length
    ? (completed.length ? '↓' : '—')
    : (completed.length && adjusted !== null ? adjusted : '—');
  const segmentSummaries = document.querySelector('#segmentSummaries');
  segmentSummaries.replaceChildren();
  for (const segment of segments) {
    const segmentScores = completed.filter(score => score.hole_number >= segment.start_hole && score.hole_number <= segment.end_hole);

    const subtotal = segment.scoring_mode === 'net' && courseHandicap === null ? null : segmentScores.reduce((total, score) => {
      const hole = holes.find(item => item.hole_number === score.hole_number);
      return total + scoreIndividualHoleForSegment({
        grossScore: score.gross_score,
        strokeIndex: hole?.stroke_index ?? score.hole_number,
        courseHandicap,
        segment,
      });
    }, 0);
    const summary = element('div', 'stat-item segment-adjusted-subtotal');
    summary.append(
      element('small', '', memberSegmentLabel(segment)),
      element('strong', '', `Personal ${segment.scoring_mode} ${segmentScores.length && subtotal !== null ? subtotal : '—'}`),
    );
    if (matchStrokeRule(segment)) {
      const strokes = yourMatchStrokes(segment);
      const matchNet = strokes && segmentScores.reduce((total, s) => total + Number(s.gross_score) - strokes.get(s.hole_number), 0);
      summary.append(' ', element('span', '', strokes ? `Your match net ${segmentScores.length ? matchNet : '—'}`
        : 'Match strokes pending: all assigned round handicaps and matching tee stroke indexes are needed.'));
    }
    segmentSummaries.append(summary);
  }
  const relation = gross - par;
  document.querySelector('#toPar').textContent = !completed.length ? 'E' : relation === 0 ? 'E' : relation > 0 ? `+${relation}` : relation;
  const netNeedsRating = scoringMode === 'net' && courseHandicap === null;
  saveButton.disabled = selectedMatch()?.status === 'final' || !selectedTee || !unsavedIndividualScores().length || netNeedsRating || Boolean(scoreEntryBlockReason());
}

function sharedHoleMeta(label, saved, players) {
  const meta = element('div', 'hole-meta', label);
  const name = saved?.submitted_by && players.find(p => p.user_id === saved.submitted_by)?.profiles?.display_name;
  if (name) meta.append(element('span', '', `Saved by ${name}`));
  return meta;
}

function renderTexasScrambleScorecard() {
  const squad = selectedScrambleSquad();
  if (!squad) return false;
  scorecard.hidden = true;
  holeOutcomeScorecard.hidden = true;
  saveButton.hidden = true;
  const sessionRecord = squad.texas_scramble_sessions;
  const savedScores = squad.texas_scramble_hole_scores ?? [];
  const players = squad.texas_scramble_squad_players ?? [];
  const counts = new Map(players.map(player => [player.user_id, savedScores.filter(score => score.tee_shot_player_id === player.user_id).length]));
  teeShotProgress.replaceChildren(...players.map(player => {
    const name = player.profiles?.display_name || 'Player';
    const used = counts.get(player.user_id) ?? 0;
    return element('div', used >= sessionRecord.required_tee_shots ? 'is-complete' : '', `${name}: ${used} of ${sessionRecord.required_tee_shots} required drives used`);
  }));

  const holes = [...(selectedTee?.holes ?? [])]
    .filter(hole => hole.hole_number >= sessionRecord.start_hole && hole.hole_number <= sessionRecord.end_hole)
    .sort((left, right) => left.hole_number - right.hole_number);
  if (!holes.length) {
    teamScorecard.hidden = true;
    emptyScorecard.hidden = false;
    emptyScorecard.querySelector('p').textContent = 'Select the shared course and tee to open the Texas Scramble scorecard.';
    return true;
  }
  emptyScorecard.hidden = true;
  teamScorecard.hidden = false;
  teamScorecardRows.replaceChildren(...holes.map(hole => {
    const persisted = savedScores.find(score => Number(score.hole_number) === Number(hole.hole_number));
    const row = document.createElement('div');
    row.className = 'hole-row team-hole-row';
    row.append(element('div', 'hole-id', String(hole.hole_number)), sharedHoleMeta(`Par ${hole.par}`, persisted, players));
    const scoreLabel = document.createElement('label');
    scoreLabel.textContent = 'Team gross';
    const scoreInput = document.createElement('input');
    scoreInput.type = 'number';
    scoreInput.min = '1';
    scoreInput.max = '30';
    scoreInput.inputMode = 'numeric';
    scoreInput.dataset[persisted ? 'cardSaved' : 'cardDraft'] = `gross:${squad.id}:${hole.hole_number}`;
    scoreInput.value = persisted?.gross_score ?? '';
    scoreInput.disabled = Boolean(persisted);
    scoreLabel.append(scoreInput);
    const driveLabel = document.createElement('label');
    driveLabel.textContent = 'Tee shot used';
    const driveSelect = document.createElement('select');
    driveSelect.dataset[persisted ? 'cardSaved' : 'cardDraft'] = `drive:${squad.id}:${hole.hole_number}`;
    driveSelect.append(new Option('Select player', ''), ...players.map(player => new Option(player.profiles?.display_name || 'Player', player.user_id)));
    driveSelect.value = persisted?.tee_shot_player_id ?? '';
    driveSelect.disabled = Boolean(persisted);
    driveLabel.append(driveSelect);
    const submit = document.createElement('button');
    submit.type = 'button';
    submit.className = 'button';
    submit.textContent = persisted ? 'Locked' : 'Save hole';
    submit.disabled = Boolean(persisted);
    submit.addEventListener('click', trackScoreSave(async () => {
      try {
        submit.disabled = true;
        if (!scoreInput.value || !driveSelect.value) throw new Error('Enter the team score and choose whose tee shot was used.');
        const match = selectedMatch();
        const result = await submitTexasScrambleHole({
          squadId: squad.id,
          holeNumber: hole.hole_number,
          grossScore: scoreInput.value,
          teeShotPlayerId: driveSelect.value,
        });
        squad.texas_scramble_hole_scores = [...(squad.texas_scramble_hole_scores ?? []), result.hole];
        Object.assign(squad, result.squad);
        if (result.finalized) match.status = 'final';
        if (selectedScrambleSquad() !== squad) return;
        showMessage(result.finalized ? 'Texas Scramble scorecard complete. Cup points are final.' : 'Shared hole saved and locked.');
        redrawKeepingHoleDrafts(renderTexasScrambleScorecard);
      } catch (error) {
        submit.disabled = false;
        showMessage(error.message, true);
      }
    }));
    row.append(scoreLabel, driveLabel, submit);
    if (persisted) appendHoleEdit(row, submittedHoleTarget('texas_scramble_hole', Number(hole.hole_number)));
    return row;
  }));
  const gross = savedScores.reduce((total, score) => total + Number(score.gross_score), 0);
  document.querySelector('#holesCompleted').textContent = savedScores.length;
  document.querySelector('#grossTotal').textContent = savedScores.length ? gross : '—';
  document.querySelector('#adjustedLabel').textContent = 'TEAM NET';
  document.querySelector('#netTotal').textContent = squad.net_score ?? '—';
  document.querySelector('#toPar').textContent = squad.status === 'final' ? `${Number(squad.points)} pts` : '—';
  return true;
}

function renderHoleOutcomeScorecard() {
  const segments = selectedOutcomeSegments();
  holeOutcomeScorecard.hidden = !segments.length;
  if (!segments.length) return false;
  const matchIsFinal = selectedMatch().status === 'final';
  const outcomes = playerData.holeOutcomes ?? [];
  const holes = segments.flatMap(segment => Array.from({ length: segment.end_hole - segment.start_hole + 1 }, (_, index) => ({ segment, holeNumber: segment.start_hole + index })));
  holeOutcomeRows.replaceChildren(...holes.map(({ segment, holeNumber }) => {
    const persisted = outcomes.find(outcome => outcome.segment_id === segment.id && Number(outcome.hole_number) === holeNumber);
    const closed = matchIsFinal || segment.status === 'final';
    const row = document.createElement('div');
    row.className = 'hole-row outcome-hole-row';
    row.append(element('div', 'hole-id', String(holeNumber)), sharedHoleMeta(`Holes ${segment.start_hole}–${segment.end_hole}`, persisted, segment.match_segment_players));
    const label = document.createElement('label');
    label.textContent = 'Hole result';
    const select = document.createElement('select');
    select.dataset[persisted ? 'cardSaved' : 'cardDraft'] = `outcome:${segment.id}:${holeNumber}`;
    select.append(new Option('Choose result', ''), new Option('Blue', 'cardinal'), new Option('Halved', 'halved'), new Option('White', 'silver'));
    select.value = persisted?.winner ?? '';
    select.disabled = Boolean(persisted) || closed;
    label.append(select);
    const submit = document.createElement('button');
    submit.type = 'button';
    submit.className = 'button';
    submit.textContent = persisted ? 'Locked' : closed ? 'Segment complete' : 'Save hole';
    submit.disabled = Boolean(persisted) || closed;
    submit.addEventListener('click', trackScoreSave(async () => {
      try {
        submit.disabled = true;
        if (!select.value) throw new Error('Choose Blue, Halved, or White.');
        const result = await submitMatchHoleOutcome({ segmentId: segment.id, holeNumber, winner: select.value });
        playerData.holeOutcomes.push(result.outcome);
        if (result.finalized) Object.assign(segment, { status: 'final', differential: result.differential, holes_played: result.holes_played });
        if (selectedMatch()?.id !== segment.match_id) return;
        if (result.match_finalized) selectedMatch().status = 'final';
        if (result.finalized && result.outcome?.segment_id === segment.id && result.outcome.hole_number === holeNumber) nativeNineSettled(selectedMatch());
        const message = result.match_finalized ? 'Hole outcome saved. Match complete.'
          : result.finalized ? 'Match-play segment complete.' : 'Hole outcome saved and locked.';
        showMessage(result.completion_warning ? `${message} Individual scorecards need review: ${result.completion_warning}` : message);
        redrawKeepingHoleDrafts(result.match_finalized ? renderScorecard : renderHoleOutcomeScorecard);
      } catch (error) {
        submit.disabled = false;
        showMessage(error.message, true);
      }
    }));
    row.append(label, submit);
    if (persisted) appendHoleEdit(row, submittedHoleTarget('match_hole_outcome', holeNumber, segment.id));
    return row;
  }));
  if (!selectedIndividualSegments().length) {
    document.querySelector('#segmentSummaries').replaceChildren();
    document.querySelector('#holesCompleted').textContent = outcomes.filter(outcome => segments.some(segment => segment.id === outcome.segment_id)).length;
    document.querySelector('#grossTotal').textContent = '—';
    document.querySelector('#adjustedLabel').textContent = 'RESULT';
    document.querySelector('#netTotal').textContent = 'Match play';
    document.querySelector('#toPar').textContent = '—';
  }
  return true;
}

function renderScorecard() {
  rememberCardBinding();
  if (renderTexasScrambleScorecard()) return;
  teamScorecard.hidden = true;
  if (renderHoleOutcomeScorecard() && (!selectedIndividualSegments().length || (cupPlay && !selectedTee))) {
    if (cupPlay && !selectedTee && selectedIndividualSegments().length) showMessage('Ask the organizer to finish setting up the individual scorecard.');
    scorecard.hidden = true;
    emptyScorecard.hidden = true;
    saveButton.hidden = true;
    saveButton.disabled = true;
    return;
  }
  renderIndividualScorecard();
}

function renderIndividualScorecard() {
  saveButton.hidden = false;
  const blockReason = scoreEntryBlockReason();
  if (blockReason) {
    scorecard.hidden = true;
    emptyScorecard.hidden = false;
    emptyScorecard.querySelector('p').textContent = blockReason;
    saveButton.disabled = true;
    return;
  }
  emptyScorecard.querySelector('p').textContent = 'Select a course and tee to open your scorecard.';
  const playableHoles = new Set(individualHoleNumbers());
  emptyScorecard.querySelector('span').textContent = playableHoles.size;
  const holes = [...(selectedTee?.holes ?? [])]
    .filter(hole => playableHoles.has(Number(hole.hole_number)))
    .sort((a, b) => a.hole_number - b.hole_number);
  if (!holes.length) {
    scorecard.hidden = true;
    emptyScorecard.hidden = false;
    return;
  }
  emptyScorecard.hidden = true;
  scorecard.hidden = false;
  const strokes = new Map(selectedIndividualSegments().flatMap(segment => [...(yourMatchStrokes(segment) ?? [])]));
  scorecard.replaceChildren(...holes.map(hole => {
    const row = document.createElement('div');
    row.className = 'hole-row';
    const current = scores[hole.hole_number - 1];
    row.innerHTML = `
      <div class="hole-id">${hole.hole_number}</div>
      <div class="hole-meta"><strong>Par ${hole.par}</strong><span>${hole.yardage ? `${hole.yardage} YDS` : ''}</span><span>SI ${hole.stroke_index ?? '—'}</span></div>
      <div class="score-stepper">
        <button type="button" aria-label="Decrease hole ${hole.hole_number} score">−</button>
        <input type="number" inputmode="numeric" min="1" max="15" aria-label="Hole ${hole.hole_number} gross score" value="${current.gross_score ?? ''}">
        <button type="button" aria-label="Increase hole ${hole.hole_number} score">+</button>
      </div>`;
    const input = row.querySelector('input');
    const received = strokes.get(Number(hole.hole_number));
    if (received != null) row.querySelector('.hole-meta').append(element('span', '', `Match: ${received} stroke${received === 1 ? '' : 's'}`));
    input.dataset[current.locked ? 'cardSaved' : 'cardDraft'] = `individual:${matchSelect.value}:${hole.hole_number}`;
    input.readOnly = Boolean(current.locked) || selectedMatch()?.status === 'final';
    row.querySelectorAll('button').forEach(button => { button.disabled = input.readOnly; });
    const commit = value => {
      if (input.readOnly) return;
      current.gross_score = value >= 1 ? Math.min(15, value) : null;
      input.value = current.gross_score ?? '';
      updateSummary();
    };
    row.querySelectorAll('button')[0].addEventListener('click', () => commit((Number(input.value) || hole.par) - 1));
    row.querySelectorAll('button')[1].addEventListener('click', () => commit((Number(input.value) || hole.par - 1) + 1));
    input.addEventListener('input', () => commit(Number(input.value)));
    if (current.locked) appendHoleEdit(row, submittedHoleTarget('individual', Number(hole.hole_number)));
    return row;
  }));
  updateSummary();
}

function populateCourses() {
  for (const course of playerData.courses) {
    courseSelect.add(new Option(course.name, course.id));
  }
  for (const assignment of playerData.assignments) {
    const match = assignment.matches;
    if (!match || match.status === 'final') continue;
    const label = `${match.name} · ${match.format.replace('fourball', 'Four-Ball')} · ${assignment.team}`;
    matchSelect.add(new Option(label, match.id));
  }
}

function blankScores() {
  return Array.from({ length: 18 }, (_, index) => ({ hole_number: index + 1, gross_score: null, locked: false }));
}

function reconcileRoundScores() {
  const pending = scores.map(s => ({ hole_number: s.hole_number, gross_score: s.locked ? null : s.gross_score }));
  scores = mergePersistedScores(pending, existingRound?.scores ?? []);
}

function redrawFromLedger(round) {
  existingRound = round;
  reconcileRoundScores();
  redrawKeepingHoleDrafts(renderScorecard);
}

function playingTeeOptions(course) {
  const match = selectedMatch();
  const tournament = match && match.tournament_id === playerData?.tournament?.id ? playerData.tournament : null;
  const squad = selectedScrambleSquad();
  const startsAt = squad?.texas_scramble_sessions?.starts_at || match?.starts_at;
  const whiteOnly = Boolean(squad) && (isCupFriday(startsAt) || (!startsAt && course?.name === 'Pinehurst No. 3'));
  const official = uses2027TeeRules(tournament);
  const choices = (course?.tees ?? []).filter(t => t.rating_category !== 'F' && (!official || !squad || hasTexasRating(t)) && allowedCupTee(tournament, t, {whiteOnly}));
  return {choices, requiredWhite:official && whiteOnly};
}

function populateTees(course, teeId = '') {
  const {choices,requiredWhite} = playingTeeOptions(course);
  const hint = requiredWhite && course && !choices.length ? 'No rated White tee available' : (requiredWhite ? 'Select White tees' : 'Select tees');
  teeSelect.replaceChildren(new Option(hint, ''));
  for (const tee of choices) {
    const category = tee.rating_category && tee.rating_category !== 'U' ? ` · ${tee.rating_category}` : '';
    const ratingState = tee.rating === null || tee.slope === null ? ' · Rating pending' : '';
    teeSelect.add(new Option(`${tee.name}${category} · ${tee.yardage || '—'} yards${ratingState}`, tee.id));
  }
  // A locked scorecard shows what was actually played; do not silently substitute today's eligible tee.
  const stored = existingRound?.tee_id || selectedScrambleSquad()?.texas_scramble_sessions?.tee_id;
  if (teeId && teeId === stored && !choices.some(t => t.id === teeId)) {
    const original = course?.tees?.find(t => t.id === teeId);
    const option = new Option(original ? `${original.name} · saved tee` : 'Saved tee (not in current catalog)', teeId);
    option.disabled = true; teeSelect.add(option);
  }
  teeSelect.value = teeId;
  selectedTee = course?.tees.find(tee => tee.id === teeSelect.value);
  teeSelect.disabled = !course || Boolean(existingRound);
}

function applyMatchAssignment() {
  const match = selectedMatch();
  const squad = selectedScrambleSquad();
  const scrambleSession = squad?.texas_scramble_sessions;
  existingRound = match && !squad ? playerData.rounds.find(round => round.match_id === match.id) : undefined;
  const sharedCourseId = scrambleSession?.course_id ?? '';
  const sharedTeeId = scrambleSession?.tee_id ?? '';
  courseSelect.disabled = Boolean(match && !squad) || Boolean(sharedCourseId);
  courseSelect.value = squad ? sharedCourseId : (existingRound?.course_id ?? match?.course_id ?? '');
  populateTees(currentCourse(), squad ? sharedTeeId : (existingRound?.tee_id ?? ''));
  teeSelect.disabled = Boolean(sharedTeeId) || (!currentCourse()) || Boolean(existingRound);
  scores = mergePersistedScores(blankScores(), existingRound?.scores ?? []);
  if (existingRound) showMessage('Submitted holes are locked. Continue with the remaining holes.');
  renderAssignmentSummary();
}

courseSelect.addEventListener('change', () => {
  const course = currentCourse();
  populateTees(course);
  scores = blankScores();
  renderScorecard();
  updateCourseHandicap();
});

teeSelect.addEventListener('change', trackScoreSave(async () => {
  if (cupPlay) return; // A tournament player never sets the tee.
  const {choices} = playingTeeOptions(currentCourse());
  selectedTee = choices.find(tee => tee.id === teeSelect.value);
  const facts = document.querySelectorAll('#teeFacts b');
  facts[0].textContent = selectedTee?.rating ?? '—';
  facts[1].textContent = selectedTee?.slope ?? '—';
  facts[2].textContent = selectedTee?.par ?? '—';
  const squad = selectedScrambleSquad();
  if (squad && selectedTee && !squad.texas_scramble_sessions.tee_id) {
    try {
      setSyncStatus('Locking shared tee…', true);
      const savedSession = await selectTexasScrambleCourseTee({
        sessionId: squad.session_id,
        courseId: courseSelect.value,
        teeId: teeSelect.value,
      });
      for (const item of playerData.scrambleSquads.filter(item => item.session_id === squad.session_id)) {
        item.texas_scramble_sessions = savedSession;
      }
      courseSelect.disabled = true;
      teeSelect.disabled = true;
      setSyncStatus('Shared tee locked');
      renderAssignmentSummary();
    } catch (error) {
      setSyncStatus('Not saved');
      showMessage(error.message, true);
      return;
    }
  }
  scores = blankScores();
  updateCourseHandicap();
  renderScorecard();
}));

handicapInput.addEventListener('input', () => {
  scoreIndexEdited = true;
  updateCourseHandicap();
});
holeRangeSelect.addEventListener('change', () => {
  if (holeRangeSelect.disabled) return;
  scores = blankScores();
  renderScorecard();
  updateCourseHandicap();
});
matchSelect.addEventListener('change', () => {
  cardVersion++;
  removeHoleEdits();
  const match = selectedMatch();
  const segments = selectedMatchSegments();
  const formatNames = new Set(segments.map(segment => formatName(segment.format)));
  const scoringNames = new Set(segments.map(segment => formatName(segment.scoring_mode)));
  document.querySelector('#matchFormat').textContent = match
    ? (formatNames.size > 1 ? 'Mixed segments' : [...formatNames][0] ?? formatName(match.format))
    : 'Individual';
  document.querySelector('#scoringMode').textContent = match
    ? (scoringNames.size > 1 ? 'Mixed by segment' : [...scoringNames][0] ?? formatName(match.scoring_mode))
    : 'Gross';
  updateScoreModeHelp();
  syncHoleRangeControl();
  applyMatchAssignment();
  originalSetup = cardSetup();
  const blockReason = scoreEntryBlockReason();
  if (blockReason) showMessage(blockReason, true);
  updateCourseHandicap();
  renderScorecard();
});

document.querySelector('#memberNav').addEventListener('click', event => {
  const button = event.target.closest('[data-member-view]');
  if (button) showMemberView(button.dataset.memberView, true);
});
document.querySelectorAll('[data-open-view]').forEach(button => {
  button.addEventListener('click', () => showMemberView(button.dataset.openView, true));
});

document.querySelector('#notificationPhoneSend').addEventListener('click', async () => {
  try {
    notificationPreferencesMessage.textContent = 'Sending verification code…';
    await requestNotificationPhoneVerification(notificationPhone.value);
    notificationPreferencesMessage.textContent = 'Verification code sent.';
    notificationPhoneOtp.focus();
  } catch (error) {
    notificationPreferencesMessage.textContent = error.message;
  }
});

document.querySelector('#notificationPhoneConfirm').addEventListener('click', async () => {
  try {
    notificationPreferencesMessage.textContent = 'Verifying…';
    await confirmNotificationPhoneVerification({ phone: notificationPhone.value, token: notificationPhoneOtp.value });
    const digits = notificationPhone.value.replace(/\D/g, '');
    playerData.notificationPreferences = {
      ...playerData.notificationPreferences,
      phone_verified: true,
      masked_phone: `••• ••• ${digits.slice(-4)}`,
      sms_consent_granted: false,
    };
    notificationPhoneOtp.value = '';
    renderNotificationPreferences();
    notificationPreferencesMessage.textContent = 'Phone verified. Review the text consent again, then save your notification settings.';
  } catch (error) {
    notificationPreferencesMessage.textContent = error.message;
  }
});

notificationPreferencesForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submitButton = notificationPreferencesForm.querySelector('[type="submit"]');
  try {
    submitButton.disabled = true;
    notificationPreferencesMessage.textContent = 'Saving…';
    const draftPickChannel = notificationPreferencesForm.elements.draftPickChannel.value;
    const smsConsent = notificationPreferencesForm.elements.smsConsent.checked;
    if (['sms', 'both'].includes(draftPickChannel) && !playerData.notificationPreferences?.sms_rollout_available) throw new Error('Text notifications are not available for this account.');
    if (['sms', 'both'].includes(draftPickChannel) && !smsConsent) throw new Error('Agree to recurring transactional texts before choosing Text or Both.');
    if (['sms', 'both'].includes(draftPickChannel) && !playerData.notificationPreferences?.phone_verified) throw new Error('Verify a phone before choosing Text or Both.');
    const saved = await saveNotificationPreferences({
      tournamentId: playerData.tournament.id,
      remindersEnabled: notificationPreferencesForm.elements.remindersEnabled.checked,
      scheduleUpdatesEnabled: notificationPreferencesForm.elements.scheduleUpdatesEnabled.checked,
      newMemberAdminEnabled: notificationPreferencesForm.elements.newMemberAdminEnabled.checked,
      draftPickChannel,
      smsConsent,
    });
    playerData.notificationPreferences = saved;
    renderNotificationPreferences();
    notificationPreferencesMessage.textContent = 'Notification settings saved.';
    setSyncStatus('Synced');
  } catch (error) {
    notificationPreferencesMessage.textContent = error.message;
  } finally {
    submitButton.disabled = false;
  }
});

saveButton.addEventListener('click', trackScoreSave(async () => {
  const match = selectedMatch();
  const round = existingRound;
  const assignment = { matchId: matchSelect.value || null, courseId: courseSelect.value, teeId: teeSelect.value };
  const range = holeRangeSelect.value;
  const onSubmittedCard = () => (matchSelect.value || null) === assignment.matchId && courseSelect.value === assignment.courseId
    && teeSelect.value === assignment.teeId && holeRangeSelect.value === range;
  try {
    setSyncStatus('Saving…', true);
    showMessage('');
    const blockReason = scoreEntryBlockReason();
    if (blockReason) throw new Error(blockReason);
    const newScores = unsavedIndividualScores();
    if (!newScores.length) throw new Error('Enter an individual score before saving.');
    if (!handicapInput.reportValidity()) throw new Error('Enter a handicap index from -10 to 54 with at most one decimal place.');
    const courseHandicap = updateCourseHandicap();
    if (selectedScoringMode() === 'net' && courseHandicap === null) {
      throw new Error(handicapInput.value === '' ? 'Enter your handicap index for net scoring.'
        : 'A course rating and slope are required for net scoring.');
    }
    assertRoundAssignment(round, assignment);
    if (scoreIndexEdited && handicapInput.value !== '') {
      const index = handicapInput.valueAsNumber;
      await saveMemberProfile(playerData.profile.display_name, index);
      if (handicapInput.valueAsNumber === index) scoreIndexEdited = false;
    }
    const savedRound = await saveRound({
      ...assignment,
      userId: session.user.id,
      courseHandicap: courseHandicap ?? 0,
      scores: newScores,
      existingRound: round,
    });
    const roundIndex = playerData.rounds.findIndex(round => round.id === savedRound.id);
    if (roundIndex >= 0) playerData.rounds[roundIndex] = savedRound;
    else playerData.rounds.push(savedRound);
    if (onSubmittedCard()) {
      existingRound = savedRound;
      rememberCardBinding();
      if (matchSelect.value) teeSelect.disabled = true;
      reconcileRoundScores();
      redrawKeepingHoleDrafts(renderIndividualScorecard); // Leave the independent hole-winner form in place.
    }
    setSyncStatus('Saved');
    let savedMessage = 'Scores saved. Submitted holes are now locked; continue with any remaining holes.';
    if (match) {
      try {
        const completion = await completeMatchIfReady(match.id);
        if (completion?.finalized) {
          match.status = 'final';
          nativeNineSettled(match);
          if (onSubmittedCard()) redrawKeepingHoleDrafts(renderScorecard);
          savedMessage = 'Scores saved. Match complete.';
          if (completion.commentary_eligible) {
            try {
              await generateMatchCommentary(match.id);
              savedMessage += ' The AI recap was generated.';
            } catch (commentaryError) {
              savedMessage += ` The recap could not be generated automatically: ${commentaryError.message}`;
            }
          }
        }
      } catch (completionError) {
        savedMessage += ` Automatic completion is waiting: ${completionError.message}`;
      }
    }
    if (onSubmittedCard()) showMessage(savedMessage);
  } catch (error) {
    setSyncStatus('Save failed', true);
    if (onSubmittedCard()) showMessage(error.message, true);
  }
}));

signInModeButton.addEventListener('click', () => setAuthMode('signin'));
signUpModeButton.addEventListener('click', () => setAuthMode('signup'));

authForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (authMode === 'recovery' && !canSetNewPassword(authMode, recoveryVerified)) {
    showAuthMessage('Verify the password reset link before choosing a new password.', true);
    return;
  }
  const values = {
    mode: authMode,
    displayName: displayNameInput.value,
    email: emailInput.value,
    password: passwordInput.value,
  };
  const errors = validateAuthInput(values);
  if (Object.keys(errors).length) {
    showAuthMessage(Object.values(errors)[0], true);
    return;
  }
  try {
    authSubmitButton.disabled = true;
    showAuthMessage(authMode === 'recovery'
      ? 'Saving your new password…'
      : authMode === 'signup' ? 'Creating your account…' : 'Signing in…');
    if (authMode === 'recovery') {
      await setNewPassword(values.password);
      await signOut();
      window.history.replaceState({}, '', new URL('portal.html', window.location.href).href);
      passwordInput.value = '';
      setAuthMode('signin');
      showAuthMessage('Password updated. Sign in with your new password.');
      return;
    }
    if (authMode === 'signup') {
      const result = await signUpWithEmail(values);
      if (!result.session) {
        showAuthMessage('First, verify your email. Then return here and sign in. After you sign in, your membership request will be sent to an administrator for approval.');
        return;
      }
    } else {
      await signInWithEmail(values.email, values.password);
    }
    window.location.reload();
  } catch (error) {
    showAuthMessage(error.message, true);
  } finally {
    authSubmitButton.disabled = false;
  }
});

forgotPasswordButton.addEventListener('click', async () => {
  const errors = validateAuthInput({ mode: 'signin', email: emailInput.value, password: 'recovery' });
  if (errors.email) {
    showAuthMessage(errors.email, true);
    return;
  }
  try {
    await requestPasswordReset(emailInput.value);
    showAuthMessage('Password reset instructions are on the way.');
  } catch (error) {
    showAuthMessage(error.message, true);
  }
});

async function beginProviderSignIn(action) {
  try {
    showAuthMessage('Opening secure sign-in…');
    await action();
  } catch (error) {
    showAuthMessage(error.message, true);
  }
}

document.querySelector('#googleSignIn').addEventListener('click', () => beginProviderSignIn(signInWithGoogle));
document.querySelector('#signOutButton').addEventListener('click', async () => { await signOut(); window.location.reload(); });
document.querySelector('#profileSetupButton').addEventListener('click', openProfileSetup);
document.querySelector('#profileSetupClose').addEventListener('click', closeProfileSetup);
document.querySelector('#profileSetupCancel').addEventListener('click', closeProfileSetup);
profilePhotoInput.addEventListener('change', async () => {
  const file = profilePhotoInput.files?.[0];
  if (!file) return;
  try {
    validateProfilePhoto(file);
    profilePhotoInput.disabled = true;
    profilePhotoRemove.disabled = true;
    profileSetupMessage.textContent = 'Uploading picture…';
    profileSetupMessage.classList.remove('is-error');
    await uploadProfilePhoto(file);
    playerData = await loadPlayerData(session.user.id);
    renderMemberPage();
    profileSetupMessage.textContent = 'Picture uploaded.';
    setSyncStatus('Synced');
  } catch (error) {
    profileSetupMessage.textContent = error.message;
    profileSetupMessage.classList.add('is-error');
  } finally {
    profilePhotoInput.value = '';
    profilePhotoInput.disabled = false;
    profilePhotoRemove.disabled = false;
  }
});
profilePhotoRemove.addEventListener('click', async () => {
  try {
    profilePhotoInput.disabled = true;
    profilePhotoRemove.disabled = true;
    profileSetupMessage.textContent = 'Removing picture…';
    profileSetupMessage.classList.remove('is-error');
    await removeProfilePhoto();
    playerData = await loadPlayerData(session.user.id);
    renderMemberPage();
    profileSetupMessage.textContent = 'Uploaded picture removed.';
    setSyncStatus('Synced');
  } catch (error) {
    profileSetupMessage.textContent = error.message;
    profileSetupMessage.classList.add('is-error');
  } finally {
    profilePhotoInput.disabled = false;
    profilePhotoRemove.disabled = false;
  }
});
profileSetupDialog.addEventListener('click', event => {
  if (event.target === profileSetupDialog) closeProfileSetup();
});
profileSetupForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submitButton = profileSetupForm.querySelector('[type="submit"]');
  try {
    submitButton.disabled = true;
    profileSetupMessage.textContent = 'Saving…';
    profileSetupMessage.classList.remove('is-error');
    if (profileHandicap.value === '') throw new Error('Enter your handicap index (0 for scratch).');
    const values = normalizeProfileInput(profileDisplayName.value, profileHandicap.value);
    await saveMemberProfile(values.displayName, values.handicapIndex);
    handicapInput.value = values.handicapIndex;
    scoreIndexEdited = false;
    document.querySelector('#playerIdentity').textContent = values.displayName;
    document.querySelector('#playerName').textContent = values.displayName;
    updateCourseHandicap();
    profileSetupMessage.textContent = 'Profile saved.';
    setSyncStatus('Synced');
    window.setTimeout(closeProfileSetup, 350);
  } catch (error) {
    profileSetupMessage.textContent = error.message;
    profileSetupMessage.classList.add('is-error');
  } finally {
    submitButton.disabled = false;
  }
});

async function refreshCorrectionRole(memberships) {
  const before = hasCorrectionRole();
  if (before && playerData.profile.role === 'admin') {
    // The own-membership poll alone cannot observe a revoked global role.
    const client = await getSupabase();
    const { data, error } = await client.from('profiles').select('role').eq('id', session.user.id).maybeSingle();
    if (error) {
      editableTournamentId = null;
      removeHoleEdits();
      throw error;
    }
    playerData.profile.role = data?.role;
  }
  playerData.memberships = memberships;
  if (hasCorrectionRole() && !editableTournamentId) {
    await checkCorrectionAccess();
    if (editableTournamentId && selectedMatch()) redrawCorrectedCard();
  } else if (before && !hasCorrectionRole()) {
    editableTournamentId = null;
    removeHoleEdits();
  }
}

async function refreshMembershipAccess() {
  if (!session || !playerData || document.hidden) return;
  if (membershipRefreshPromise) return membershipRefreshPromise;
  membershipRefreshPromise = (async () => {
    const freshMemberships = await loadOwnTournamentMemberships(session.user.id);
    const transition = membershipAccessTransition(playerData.memberships, freshMemberships);
    if (transition !== 'none') {
      editableTournamentId = null;
      removeHoleEdits();
    } else await refreshCorrectionRole(freshMemberships);
    if (transition === 'request') {
      await requestTournamentMembership(selectActiveTournament(playerData.memberships)?.id);
      window.location.reload();
      return;
    }
    if (transition === 'reload') {
      window.location.reload();
      return;
    }
    if (transition === 'denied') {
      playerData.memberships = freshMemberships;
      setupMessage.hidden = false;
      setupMessage.querySelector('p').textContent = 'This access request was denied. Reload the page when you are ready to submit a new request.';
    }
  })();
  try {
    return await membershipRefreshPromise;
  } finally {
    membershipRefreshPromise = null;
  }
}

async function start() {
  if (!hasSupabaseConfig()) {
    setupMessage.hidden = false;
    return;
  }
  try {
    const isRecovery = new URL(window.location.href).searchParams.get('recovery') === '1';
    if (isRecovery) {
      authView.hidden = false;
      accessPendingView.hidden = true;
      dashboardView.hidden = true;
      setAuthMode('recovery');
      recoveryVerified = false;
      authSubmitButton.disabled = true;
      showAuthMessage('Verifying your password reset link…');
      session = await waitForPasswordRecovery();
      if (!session) {
        showAuthMessage('This password reset link is invalid or has expired. Request a new link.', true);
      } else {
        recoveryVerified = true;
        authSubmitButton.disabled = false;
        showAuthMessage('Reset link verified. Choose your new password.');
      }
      return;
    }
    session = await getCurrentSession();
    if (!session) return;
    authView.hidden = true;
    document.querySelector('#publicHomeLink').hidden = false;
    document.querySelector('#signOutButton').hidden = false;
    document.querySelector('#playerIdentity').textContent = playerDisplayName(null, session.user);
    await requestTournamentMembership();
    playerData = await loadPlayerData(session.user.id);
    document.querySelector('#playerIdentity').textContent = playerDisplayName(playerData.profile, session.user);
    const tournamentAdmin = playerData.memberships.some(membership => membership.status === 'active' && membership.role === 'admin');
    document.querySelector('#adminLink').hidden = playerData.profile.role !== 'admin' && !tournamentAdmin;
    if (playerData.profile.role !== 'admin' && !hasActiveTournamentMembership(playerData.memberships)) {
      accessPendingView.hidden = false;
      dashboardView.hidden = true;
      return;
    }
    await checkCorrectionAccess();
    accessPendingView.hidden = true;
    dashboardView.hidden = false;
    setSyncStatus('Loading…', true);
    document.querySelector('#playerName').textContent = playerData.profile.display_name || session.user.user_metadata?.full_name || 'Golfer';
    handicapInput.value = onFileHandicap(playerData.profile) ?? '';
    if (cupScope()) cupPlay = installCupMatchups(document.querySelector('#scoreView'), { context: cupScope, getClient: getSupabase, getSession: getCurrentSession,
      onSettled: settled => { void refreshCompetitionPoints({ settled }); },
      onComplete: cupSideCompleted,
      // A partner can post the first shared hole and create my round without changing my matchup.
      nativeBinding: (f, userId) => cardBinding(userId, f.assignment.matches, f.segments, f.squad, f.assignment.matches.cup_tee_id ? null : f.rounds[0]),
      openNative(f, keepDraft) {
        if (!keepDraft) {
          showMessage('');
          // The old native renderers use these as bindings, not as player setup controls.
          const match = f.assignment.matches, courseId = f.squad?.texas_scramble_sessions.course_id || match.course_id || f.rounds[0]?.course_id;
          matchSelect.replaceChildren(new Option(match.name, match.id));
          const course = playerData.courses.find(c => c.id === courseId);
          courseSelect.replaceChildren(...(course ? [new Option(course.name, course.id)] : []));
        }
        applyWeekendMatch(f, keepDraft);
        return { hasDraft: hasHoleDrafts, isBusy: () => pendingScoreWrites > 0 };
      } });
    else { populateCourses(); selectNextPlayableAssignment(); }
    renderMemberHome();
    installCompetitionTools(dashboardView, 'member', async () => {
      const tournament = playerData.tournament;
      const active = playerData.memberships.some(m => m.status === 'active' && m.tournaments?.id === tournament?.id);
      if (!active || !tournament || !session) return null;
      return { userId: session.user.id, tournament, courses: playerData.courses, client: await getSupabase(),
        bindCupSkills: cupPlay && cupScope() ? bindCupSkills : null };
    });
    setSyncStatus('Synced');
  } catch (error) {
    authView.hidden = false;
    accessPendingView.hidden = true;
    dashboardView.hidden = true;
    setupMessage.hidden = false;
    setupMessage.querySelector('p').textContent = error.message;
  }
}

start();

function refreshMembershipAccessFromLifecycle() {
  refreshMembershipAccess().catch(error => {
    setupMessage.hidden = false;
    setupMessage.querySelector('p').textContent = error.message;
  });
}

window.addEventListener('focus', refreshMembershipAccessFromLifecycle);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    refreshMembershipAccessFromLifecycle();
    if (cupPlay && !dashboardView.hidden && !document.querySelector('#cupView').hidden) void refreshCompetitionPoints({ native:true });
  }
});
setInterval(refreshMembershipAccessFromLifecycle, 30000);

// Reconcile only on a visit, tab return or a local pick finishing after navigation.
// The event is a hint, never a source of player identity or team assignment.
window.addEventListener('focus', refreshVisibleTeams);
document.addEventListener('visibilitychange', refreshVisibleTeams);
dashboardView.addEventListener('captain-draft:changed', refreshVisibleTeams);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then(registrations => {
    registrations.forEach(registration => registration.unregister());
  });
}
if ('caches' in window) {
  caches.keys().then(keys => keys.filter(key => key.startsWith('hereford-cup-')).forEach(key => caches.delete(key)));
}
