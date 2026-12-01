import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL, hasSupabaseConfig } from './config.js';
import { selectActiveTournament } from './member.js';
import { validateProfilePhoto } from './profile.js';
import { onFileHandicap } from './profile-handicap.js?v=weekend-flow-1';

let client;

export function validateAuthInput({ mode, displayName = '', email = '', password = '' }) {
  const errors = {};
  if (mode === 'signup' && !displayName.trim()) errors.displayName = 'Enter your name.';
  if (mode !== 'recovery' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) errors.email = 'Enter a valid email address.';
  if (password.length < 8) errors.password = 'Use at least 8 characters.';
  return errors;
}

export function hasActiveTournamentMembership(memberships = []) {
  return memberships.some(membership => membership.status === 'active');
}

export function canSetNewPassword(mode, recoveryVerified) {
  return mode === 'recovery' && recoveryVerified === true;
}

export function createAuthActions(authClient, {
  emailRedirectTo,
  oauthRedirectTo,
  passwordResetRedirectTo,
} = {}) {
  return {
    async signUpWithEmail({ email, password, displayName }) {
      const normalizedName = displayName.trim();
      const { data, error } = await authClient.auth.signUp({
        email: email.trim().toLowerCase(),
        password,
        options: {
          emailRedirectTo,
          data: { display_name: normalizedName, full_name: normalizedName },
        },
      });
      if (error) throw error;
      return data;
    },
    async signInWithEmail(email, password) {
      const { data, error } = await authClient.auth.signInWithPassword({
        email: email.trim().toLowerCase(),
        password,
      });
      if (error) throw error;
      return data;
    },
    async signInWithProvider(provider) {
      if (provider !== 'google') {
        throw new Error('Unsupported sign-in provider.');
      }
      const { data, error } = await authClient.auth.signInWithOAuth({
        provider,
        options: { redirectTo: oauthRedirectTo },
      });
      if (error) throw error;
      return data;
    },
    async requestPasswordReset(email) {
      const { data, error } = await authClient.auth.resetPasswordForEmail(
        email.trim().toLowerCase(),
        { redirectTo: passwordResetRedirectTo },
      );
      if (error) throw error;
      return data;
    },
    async setNewPassword(password) {
      const { data, error } = await authClient.auth.updateUser({ password });
      if (error) throw error;
      return data;
    },
    waitForPasswordRecovery(timeoutMs = 8000) {
      return new Promise(resolve => {
        let subscription;
        let timer;
        let finished = false;
        const finish = session => {
          if (finished) return;
          finished = true;
          if (timer) clearTimeout(timer);
          subscription?.unsubscribe();
          resolve(session);
        };
        const response = authClient.auth.onAuthStateChange((event, session) => {
          if (event === 'PASSWORD_RECOVERY') finish(session);
        });
        subscription = response.data.subscription;
        if (finished) {
          subscription.unsubscribe();
          return;
        }
        timer = setTimeout(() => finish(null), timeoutMs);
      });
    },
  };
}

export async function getSupabase() {
  if (!hasSupabaseConfig()) return null;
  if (client) return client;
  const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
  client = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: true, detectSessionInUrl: true, flowType: 'pkce' },
  });
  return client;
}

export async function loadPublicTournamentPreview(supabaseClient) {
  const supabase = supabaseClient ?? await getSupabase();
  if (!supabase) return null;
  const { data, error } = await supabase.rpc('get_public_tournament_preview');
  if (error) throw error;
  return data;
}

async function configuredAuthActions() {
  const supabase = await getSupabase();
  if (!supabase) throw new Error('Supabase has not been configured yet.');
  const portalUrl = new URL('portal.html', window.location.href);
  const recoveryUrl = new URL(portalUrl.href);
  recoveryUrl.searchParams.set('recovery', '1');
  return createAuthActions(supabase, {
    emailRedirectTo: portalUrl.href,
    oauthRedirectTo: portalUrl.href,
    passwordResetRedirectTo: recoveryUrl.href,
  });
}

export async function signUpWithEmail(details) {
  return (await configuredAuthActions()).signUpWithEmail(details);
}

export async function signInWithEmail(email, password) {
  return (await configuredAuthActions()).signInWithEmail(email, password);
}

export async function requestPasswordReset(email) {
  return (await configuredAuthActions()).requestPasswordReset(email);
}

export async function setNewPassword(password) {
  return (await configuredAuthActions()).setNewPassword(password);
}

export async function waitForPasswordRecovery(timeoutMs) {
  return (await configuredAuthActions()).waitForPasswordRecovery(timeoutMs);
}

export async function signInWithGoogle() {
  return (await configuredAuthActions()).signInWithProvider('google');
}

export async function signOut() {
  const supabase = await getSupabase();
  if (supabase) await supabase.auth.signOut();
}

export async function getCurrentSession() {
  const supabase = await getSupabase();
  if (!supabase) return null;
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  return data.session;
}

export async function loadOwnTournamentMemberships(userId) {
  const supabase = await getSupabase();
  const { data, error } = await supabase
    .from('tournament_memberships')
    .select('status, role, team, tournaments(id, edition_year, status)')
    .eq('user_id', userId);
  if (error) throw error;
  return data ?? [];
}

export async function requestTournamentMembership(targetTournamentId = null) {
  const supabase = await getSupabase();
  const args = targetTournamentId ? { target_tournament_id: targetTournamentId } : undefined;
  const { data, error } = await supabase.rpc('request_tournament_membership', args);
  if (error) throw error;
  return data;
}

export async function denyTournamentMembership({ tournamentId, userId, reason }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('deny_tournament_membership', {
    target_tournament_id: tournamentId,
    target_user_id: userId,
    change_reason: reason,
  });
  if (error) throw error;
  return data;
}

export async function deleteTournamentMembership({ tournamentId, userId, reason }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('delete_tournament_membership', {
    target_tournament_id: tournamentId,
    target_user_id: userId,
    change_reason: reason,
  });
  if (error) throw error;
  return data;
}

export async function setTournamentMemberTeam({ tournamentId, userId, team }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('set_tournament_member_team', {
    target_tournament_id: tournamentId,
    target_user_id: userId,
    target_team: team || null,
  });
  if (error) throw error;
  return Array.isArray(data) ? data[0] : data;
}

export async function setTournamentMemberRole({ tournamentId, userId, role }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('set_tournament_member_role', {
    target_tournament_id: tournamentId,
    target_user_id: userId,
    target_role: role,
  });
  if (error) throw error;
  return Array.isArray(data) ? data[0] : data;
}

export async function setTournamentMemberHandicap({ tournamentId, userId, handicapIndex }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('set_tournament_member_handicap', {
    target_tournament_id: tournamentId,
    target_user_id: userId,
    target_handicap_index: handicapIndex,
  });
  if (error) throw error;
  const saved = Array.isArray(data) ? data.length === 1 && data[0] : data;
  if (saved?.user_id !== userId || onFileHandicap(saved) === null) throw new Error('The saved handicap could not be verified for this player. Refresh the roster before saving again.');
  return saved;
}

export function notificationPreferencesOrNull(result) {
  if (!result?.error) return result?.data ?? null;
  if (['PGRST202', 'PGRST205'].includes(result.error.code)) return null;
  throw result.error;
}

async function loadNotificationPreferences(supabase, tournamentId, userId) {
  const legacyEmailPreferences = () => supabase.from('notification_preferences')
    .select('reminders_enabled, schedule_updates_enabled, new_member_admin_enabled')
    .eq('tournament_id', tournamentId)
    .eq('user_id', userId)
    .maybeSingle();
  if (!supabase?.rest) return legacyEmailPreferences();
  try {
    const rpcResult = await supabase.rpc('get_notification_preferences', {
      target_tournament_id: tournamentId,
    });
    if (!rpcResult?.error || !['PGRST202', 'PGRST205'].includes(rpcResult.error.code)) return rpcResult;
  } catch {
    // A cached backend may not know the new RPC yet; fail closed for SMS.
  }
  return legacyEmailPreferences();
}

export async function loadPlayerData(userId, { adminEdition } = {}) {
  const supabase = await getSupabase();
  const ownMemberships = supabase.from('tournament_memberships')
    .select('status, role, team, tournaments(id, name, slug, edition_year, status, starts_on, ends_on)')
    .eq('user_id', userId);
  const [profileResult, membershipsResult, coursesResult] = await Promise.all([
    supabase.from('profiles').select('*').eq('id', userId).single(),
    adminEdition ? ownMemberships.eq('tournament_id', adminEdition) : ownMemberships,
    supabase.from('courses').select('*, tees(*, holes(*))').eq('active', true).order('name'),
  ]);
  for (const result of [profileResult, membershipsResult, coursesResult]) {
    if (result.error) throw result.error;
  }

  const memberships = membershipsResult.data ?? [];
  // An organizer bookmark is not the player's Home. Do not select or load a different playing edition.
  // Admin still checks is_tournament_admin for the requested edition before exposing its workspaces.
  if (adminEdition) return { profile: profileResult.data, memberships, courses: coursesResult.data ?? [] };
  const tournament = selectActiveTournament(memberships);
  if (!tournament) {
    return {
      profile: profileResult.data,
      memberships,
      tournament: null,
      courses: coursesResult.data ?? [],
      assignments: [],
      matches: [],
      events: [],
      segments: [],
      rules: [],
      statistics: [],
      commentaries: [],
      rounds: [],
      players: [],
      scrambleSquads: [],
      holeOutcomes: [],
      profilePhotoUrls: {},
      notificationPreferences: null,
    };
  }

  const [assignmentsResult, tournamentMatchesResult, eventsResult, segmentsResult, rulesResult, statisticsResult, commentaryResult, roundsResult, playersResult, notificationPreferencesResult, scrambleSquadsResult, holeOutcomesResult] = await Promise.all([
    supabase.from('match_players')
      .select('team, matches!inner(*, courses(name), match_handicaps:rounds(match_id,user_id,tee_id,course_handicap)), profiles(display_name)')
      .eq('user_id', userId)
      .eq('matches.tournament_id', tournament.id),
    supabase.from('matches')
      .select('*, courses(name), match_players(*, profiles(display_name))')
      .eq('tournament_id', tournament.id)
      .order('starts_at'),
    supabase.from('tournament_events').select('*, courses(name)')
      .eq('tournament_id', tournament.id)
      .order('starts_at'),
    supabase.from('match_segments')
      .select('*, matches!inner(tournament_id), match_segment_players(*, profiles(display_name))')
      .eq('matches.tournament_id', tournament.id)
      .order('segment_number'),
    supabase.from('tournament_rules').select('*')
      .eq('tournament_id', tournament.id)
      .eq('active', true)
      .order('sort_order'),
    supabase.from('official_round_statistics').select('*')
      .eq('tournament_id', tournament.id),
    supabase.from('match_commentaries')
      .select('id, match_id, status, commentary, ai_generated, created_at, matches!inner(tournament_id)')
      .eq('matches.tournament_id', tournament.id)
      .eq('status', 'approved')
      .order('created_at', { ascending: false }),
    supabase.from('rounds').select('*, scores!scores_round_id_fkey(*)')
      .eq('user_id', userId),
    supabase.from('tournament_memberships')
      .select('user_id, status, role, team, joined_at, profiles!tournament_memberships_user_id_fkey(display_name, handicap_index, handicap_needs_entry, profile_photo_path)')
      .eq('tournament_id', tournament.id)
      .eq('status', 'active'),
    loadNotificationPreferences(supabase, tournament.id, userId),
    supabase.from('texas_scramble_squads')
      .select('*, texas_scramble_sessions!inner(*), texas_scramble_squad_players!texas_scramble_squad_players_squad_id_fkey(*, profiles(display_name)), texas_scramble_hole_scores(*)')
      .eq('texas_scramble_sessions.tournament_id', tournament.id)
      .order('squad_number'),
    supabase.from('match_hole_outcomes')
      .select('*, match_segments!inner(match_id, matches!inner(tournament_id))')
      .eq('match_segments.matches.tournament_id', tournament.id)
      .order('hole_number'),
  ]);
  for (const result of [assignmentsResult, tournamentMatchesResult, eventsResult, segmentsResult, rulesResult, statisticsResult, commentaryResult, roundsResult, playersResult, scrambleSquadsResult, holeOutcomesResult]) {
    if (result.error) throw result.error;
  }
  const notificationPreferenceRow = notificationPreferencesOrNull(notificationPreferencesResult);
  const notificationPreferences = notificationPreferenceRow ? {
    reminders_enabled: notificationPreferenceRow.reminders_enabled,
    schedule_updates_enabled: notificationPreferenceRow.schedule_updates_enabled,
    new_member_admin_enabled: notificationPreferenceRow.new_member_admin_enabled,
    draft_pick_channel: notificationPreferenceRow.draft_pick_channel ?? 'email',
    sms_consent_granted: Boolean(notificationPreferenceRow.sms_consent_granted),
    phone_verified: Boolean(notificationPreferenceRow.phone_verified),
    masked_phone: notificationPreferenceRow.masked_phone ?? null,
    sms_rollout_available: Boolean(notificationPreferenceRow.sms_rollout_available),
  } : null;
  const photoPaths = [...new Set([
    profileResult.data?.profile_photo_path,
    ...(playersResult.data ?? []).map(player => player.profiles?.profile_photo_path),
  ].filter(Boolean))];
  const profilePhotoUrls = {};
  if (photoPaths.length) {
    const { data: signedPhotos, error: signedPhotosError } = await supabase.storage
      .from('profile-photos')
      .createSignedUrls(photoPaths, 60 * 60);
    if (signedPhotosError) throw signedPhotosError;
    for (const photo of signedPhotos ?? []) {
      if (photo.signedUrl) profilePhotoUrls[photo.path] = photo.signedUrl;
    }
  }
  return {
    profile: profileResult.data,
    memberships: memberships.filter(membership => membership.tournaments?.id === tournament.id),
    tournament,
    courses: coursesResult.data ?? [],
    assignments: assignmentsResult.data ?? [],
    matches: tournamentMatchesResult.data ?? [],
    events: eventsResult.data ?? [],
    segments: segmentsResult.data ?? [],
    rules: rulesResult.data ?? [],
    statistics: statisticsResult.data ?? [],
    commentaries: commentaryResult.data ?? [],
    rounds: roundsResult.data ?? [],
    players: playersResult.data ?? [],
    scrambleSquads: scrambleSquadsResult.data ?? [],
    holeOutcomes: holeOutcomesResult.data ?? [],
    profilePhotoUrls,
    notificationPreferences: notificationPreferences ?? {
      reminders_enabled: true,
      schedule_updates_enabled: true,
      new_member_admin_enabled: true,
      draft_pick_channel: 'email',
      sms_consent_granted: false,
      phone_verified: false,
      masked_phone: null,
      sms_rollout_available: false,
    },
  };
}

export async function saveNotificationPreferences({ tournamentId, remindersEnabled, scheduleUpdatesEnabled, newMemberAdminEnabled, draftPickChannel, smsConsent }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('save_notification_preferences', {
    target_tournament_id: tournamentId,
    target_reminders_enabled: Boolean(remindersEnabled),
    target_schedule_updates_enabled: Boolean(scheduleUpdatesEnabled),
    target_new_member_admin_enabled: Boolean(newMemberAdminEnabled),
    target_draft_pick_channel: draftPickChannel,
    target_sms_consent: Boolean(smsConsent),
  });
  if (error) throw error;
  return data;
}

export async function requestNotificationPhoneVerification(phone) {
  const normalized = String(phone ?? '').replace(/[\s().-]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(normalized)) throw new Error('Enter a phone number with country code, such as +1 555 123 4567.');
  const supabase = await getSupabase();
  const { data, error } = await supabase.auth.updateUser({ phone: normalized });
  if (error) throw error;
  return data;
}

export async function confirmNotificationPhoneVerification({ phone, token }) {
  const normalized = String(phone ?? '').replace(/[\s().-]/g, '');
  const code = String(token ?? '').trim();
  if (!/^\+[1-9]\d{7,14}$/.test(normalized) || !/^\d{4,8}$/.test(code)) throw new Error('Enter the phone number and verification code.');
  const supabase = await getSupabase();
  const { data, error } = await supabase.auth.verifyOtp({ phone: normalized, token: code, type: 'phone_change' });
  if (error) throw error;
  return data;
}

export async function uploadProfilePhoto(file) {
  const { extension } = validateProfilePhoto(file);
  const supabase = await getSupabase();
  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  const user = userData.user;
  if (!user) throw new Error('Sign in before uploading a profile picture.');

  const { data: profile, error: profileError } = await supabase.from('profiles')
    .select('profile_photo_path')
    .eq('id', user.id)
    .single();
  if (profileError) throw profileError;

  const path = `${user.id}/${Date.now()}-${crypto.randomUUID()}.${extension}`;
  const { error: uploadError } = await supabase.storage.from('profile-photos').upload(path, file, {
    cacheControl: '3600',
    contentType: file.type,
    upsert: false,
  });
  if (uploadError) throw uploadError;

  const { error: updateError } = await supabase.from('profiles')
    .update({ profile_photo_path: path })
    .eq('id', user.id);
  if (updateError) {
    await supabase.storage.from('profile-photos').remove([path]);
    throw updateError;
  }

  if (profile?.profile_photo_path && profile.profile_photo_path !== path) {
    await supabase.storage.from('profile-photos').remove([profile.profile_photo_path]);
  }
  return path;
}

export async function removeProfilePhoto() {
  const supabase = await getSupabase();
  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  const user = userData.user;
  if (!user) throw new Error('Sign in before removing a profile picture.');

  const { data: profile, error: profileError } = await supabase.from('profiles')
    .select('profile_photo_path')
    .eq('id', user.id)
    .single();
  if (profileError) throw profileError;
  if (!profile?.profile_photo_path) return;

  const { error: updateError } = await supabase.from('profiles')
    .update({ profile_photo_path: null })
    .eq('id', user.id);
  if (updateError) throw updateError;
  await supabase.storage.from('profile-photos').remove([profile.profile_photo_path]);
}

export async function saveProfile(userId, displayName, handicapIndex) {
  const index = onFileHandicap({handicap_index:handicapIndex});
  if (index === null) throw new Error('Enter a handicap index from -10 to 54 with at most one decimal place.');
  const supabase = await getSupabase();
  const { data, error } = await supabase.from('profiles').update({
    display_name: displayName,
    handicap_index: index,
  }).eq('id', userId).select('id,display_name,handicap_index,handicap_needs_entry').single();
  if (error) throw error;
  if (data?.id !== userId || data.display_name !== displayName || data.handicap_needs_entry !== false || onFileHandicap(data) !== index) {
    throw new Error('The saved profile could not be verified. Reload the page to check it before saving again.');
  }
  return data;
}

export async function saveCourseWithTee({ course, tee, holes, userId }) {
  const supabase = await getSupabase();
  const { data: savedCourse, error: courseError } = await supabase.from('courses').insert({
    name: course.name,
    location: course.location || null,
    created_by: userId,
  }).select().single();
  if (courseError) throw courseError;
  const { data: savedTee, error: teeError } = await supabase.from('tees').insert({
    course_id: savedCourse.id,
    name: tee.name,
    rating: tee.rating === null ? null : Number(tee.rating),
    slope: tee.slope === null ? null : Number(tee.slope),
    par: Number(tee.par),
    yardage: Number(tee.yardage) || null,
  }).select().single();
  if (teeError) throw teeError;
  const rows = holes.map(hole => ({
    tee_id: savedTee.id,
    hole_number: Number(hole.hole_number),
    par: Number(hole.par),
    stroke_index: Number(hole.stroke_index),
    yardage: Number(hole.yardage) || null,
  }));
  const { error: holesError } = await supabase.from('holes').insert(rows);
  if (holesError) throw holesError;
  return { course: savedCourse, tee: savedTee };
}

export async function saveMatchPlan({ match, segments, cupTeeId }) {
  const supabase = await getSupabase();
  const args = { match_payload: match, segment_payload: segments };
  const cupPlan = cupTeeId !== undefined || Object.hasOwn(match, 'intent');
  const { data, error } = cupPlan
    ? await supabase.rpc('save_cup_side_match_plan', { ...args, p_tee_id: cupTeeId ?? null })
    : await supabase.rpc('save_match_plan_with_entry_modes', args);
  if (error) throw error;
  return data;
}

function adminMatchPlanQuery(supabase, includeRounds = false) {
  const fields = '*, courses(name), match_segments(*, match_segment_players(*, profiles(display_name)), match_hole_outcomes(hole_number))';
  // The initial admin load already includes rounds. A planner-only refresh needs just evidence of play.
  const query = supabase.from('matches').select(includeRounds ? `${fields}, rounds(scores!scores_round_id_fkey(hole_number))` : fields)
    .limit(1, { referencedTable: 'match_segments.match_hole_outcomes' }).order('starts_at').order('id');
  return includeRounds ? query.limit(1, { referencedTable: 'rounds.scores' }) : query;
}

export async function loadTournamentMatchPlans(tournamentId) {
  const supabase = await getSupabase();
  const { data, error } = await adminMatchPlanQuery(supabase, true).eq('tournament_id', tournamentId);
  if (error) throw error;
  return data;
}

export async function saveTexasScramblePlan({ session, squads }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('save_texas_scramble_plan', {
    session_payload: session,
    squad_payload: squads,
  });
  if (error) throw error;
  return data;
}

export async function setCupTexasVenue({ tournamentId, sessionId, expectedUpdatedAt, courseId, teeId }) {
  const client = await getSupabase();
  const { data, error } = await client.rpc('set_cup_texas_venue', {
    p_tournament_id: tournamentId, p_session_id: sessionId, p_expected_updated_at: expectedUpdatedAt,
    p_course_id: courseId, p_tee_id: teeId,
  });
  if (error) throw error;
  return data;
}

export async function selectTexasScrambleCourseTee({ sessionId, courseId, teeId }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('select_texas_scramble_course_tee', {
    target_session_id: sessionId,
    target_course_id: courseId,
    target_tee_id: teeId,
  });
  if (error) throw error;
  return data;
}

export async function submitTexasScrambleHole({ squadId, holeNumber, grossScore, teeShotPlayerId }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('submit_texas_scramble_hole', {
    target_squad_id: squadId,
    target_hole_number: Number(holeNumber),
    target_gross_score: Number(grossScore),
    target_tee_shot_player_id: teeShotPlayerId,
  });
  if (error) throw error;
  return data;
}

export async function submitMatchHoleOutcome({ segmentId, holeNumber, winner }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('submit_match_hole_outcome', {
    target_segment_id: segmentId,
    target_hole_number: Number(holeNumber),
    target_winner: winner,
  });
  if (error) throw error;
  return data;
}

export async function correctTeamScoreEntry({ targetType, targetId, reason, grossScore = null, teeShotPlayerId = null, winner = null }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('correct_team_score_entry', {
    target_type: targetType,
    target_id: targetId,
    target_reason: reason?.trim(),
    replacement_gross_score: grossScore === null ? null : Number(grossScore),
    replacement_tee_shot_player_id: teeShotPlayerId,
    replacement_winner: winner,
  });
  if (error) throw error;
  return data;
}

export async function saveTournamentRule({ ruleId = null, tournamentId, title, body, sortOrder = 1 }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('save_tournament_rule_ordered', {
    target_rule_id: ruleId || null,
    target_tournament_id: tournamentId,
    target_title: title.trim(),
    target_body: body.trim(),
    target_position: Number(sortOrder),
  });
  if (error) throw error;
  return data;
}

export async function loadLegacyArchive() {
  const supabase = await getSupabase();
  if (!supabase) return [];
  const { data, error } = await supabase.from('legacy_editions')
    .select('*, legacy_results(*), legacy_photos(*)')
    .eq('published', true)
    .order('edition_year', { ascending: true })
    .order('sort_order', { referencedTable: 'legacy_results', ascending: true })
    .order('sort_order', { referencedTable: 'legacy_photos', ascending: true });
  if (error) throw error;
  const editions = data ?? [];
  await Promise.all(editions.flatMap(edition => (edition.legacy_photos ?? []).map(async photo => {
    const { data: signed, error: signedError } = await supabase.storage
      .from('legacy-photos')
      .createSignedUrl(photo.storage_path, 3600);
    if (signedError) throw signedError;
    photo.signed_url = signed.signedUrl;
  })));
  return editions;
}

export function legacyPhotoUrl(photo) {
  return photo?.signed_url ?? '';
}

function assignOptionalNumber(payload, column, value) {
  if (value !== undefined) payload[column] = value === null ? null : Number(value);
}

function assignOptionalText(payload, column, value) {
  if (value !== undefined) payload[column] = value?.trim() || null;
}

export function buildLegacyEditionPayload({
  year,
  venue,
  destination,
  status,
  winnerName,
  runnerUpName,
  finalScore,
  story,
  published,
  expectedPoints,
  cardinalTotal,
  silverTotal,
  scoreConfidence,
  sourceNotes,
}) {
  const payload = {
    edition_year: Number(year),
    venue: venue.trim(),
    destination: destination.trim(),
    status,
    winner_name: winnerName?.trim() || null,
    runner_up_name: runnerUpName?.trim() || null,
    final_score: finalScore?.trim() || null,
    story: story?.trim() || null,
    published: Boolean(published),
  };
  assignOptionalNumber(payload, 'expected_points', expectedPoints);
  assignOptionalNumber(payload, 'cardinal_total', cardinalTotal);
  assignOptionalNumber(payload, 'silver_total', silverTotal);
  if (scoreConfidence !== undefined) payload.score_confidence = scoreConfidence;
  assignOptionalText(payload, 'source_notes', sourceNotes);
  return payload;
}

export async function saveLegacyEdition(input) {
  const { id = null } = input;
  const supabase = await getSupabase();
  const payload = buildLegacyEditionPayload(input);
  const query = id
    ? supabase.from('legacy_editions').update(payload).eq('id', id)
    : supabase.from('legacy_editions').insert(payload);
  const { data, error } = await query.select().single();
  if (error) throw error;
  return data;
}

export function buildLegacyResultPayload({
  editionId,
  label,
  cardinalEntry,
  silverEntry,
  result,
  sortOrder,
  eventGroup,
  formatLabel,
  handicapAllowance,
  pointsAvailable,
  cardinalPoints,
  silverPoints,
  confidence,
  sourceNote,
}) {
  const payload = {
    edition_id: editionId,
    label: label.trim(),
    cardinal_entry: cardinalEntry?.trim() || null,
    silver_entry: silverEntry?.trim() || null,
    result: result.trim(),
    sort_order: Number(sortOrder || 0),
  };
  assignOptionalText(payload, 'event_group', eventGroup);
  assignOptionalText(payload, 'format_label', formatLabel);
  assignOptionalText(payload, 'handicap_allowance', handicapAllowance);
  assignOptionalNumber(payload, 'points_available', pointsAvailable);
  assignOptionalNumber(payload, 'cardinal_points', cardinalPoints);
  assignOptionalNumber(payload, 'silver_points', silverPoints);
  if (confidence !== undefined) payload.confidence = confidence;
  assignOptionalText(payload, 'source_note', sourceNote);
  return payload;
}

export async function saveLegacyResult(input) {
  const { id = null } = input;
  const supabase = await getSupabase();
  const payload = buildLegacyResultPayload(input);
  const query = id
    ? supabase.from('legacy_results').update(payload).eq('id', id)
    : supabase.from('legacy_results').insert(payload);
  const { data, error } = await query.select().single();
  if (error) throw error;
  return data;
}

export async function deleteLegacyResult(resultId) {
  const supabase = await getSupabase();
  const { error } = await supabase.from('legacy_results').delete().eq('id', resultId);
  if (error) throw error;
}

export async function uploadLegacyPhoto({ editionId, file, caption, sortOrder }) {
  if (!/^image\/(jpeg|png|webp)$/.test(file?.type ?? '')) throw new Error('Choose a JPEG, PNG, or WebP image.');
  if (file.size > 8 * 1024 * 1024) throw new Error('Legacy photos must be 8 MB or smaller.');
  const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[file.type];
  const storagePath = `${editionId}/${crypto.randomUUID()}.${extension}`;
  const supabase = await getSupabase();
  const { error: uploadError } = await supabase.storage.from('legacy-photos').upload(storagePath, file, {
    contentType: file.type,
    upsert: false,
  });
  if (uploadError) throw uploadError;
  const { data, error } = await supabase.from('legacy_photos').insert({
    edition_id: editionId,
    storage_path: storagePath,
    caption: caption?.trim() || null,
    sort_order: Number(sortOrder || 0),
  }).select().single();
  if (error) {
    await supabase.storage.from('legacy-photos').remove([storagePath]);
    throw error;
  }
  return data;
}

export async function deleteLegacyPhoto(photo) {
  const supabase = await getSupabase();
  const { data: storagePath, error } = await supabase.rpc('delete_legacy_photo', {
    target_photo_id: photo.id,
  });
  if (error) throw error;
  const { error: storageError } = await supabase.storage.from('legacy-photos').remove([storagePath]);
  if (storageError) throw new Error('Photo record removed, but private storage cleanup failed. Retry cleanup from Supabase Storage.');
}

export async function saveCommentarySettings(settings) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.from('commentary_settings').upsert({
    tournament_id: settings.tournamentId,
    enabled: Boolean(settings.enabled),
    tone: settings.tone,
    timing: settings.timing,
    require_approval: false,
    max_characters: Number(settings.maxCharacters),
    updated_by: settings.userId,
    updated_at: new Date().toISOString(),
  }).select().single();
  if (error) throw error;
  return data;
}

export async function generateMatchCommentary(matchId, { regenerate = false } = {}) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.functions.invoke('generate-match-commentary', {
    body: { matchId, commentaryType: 'post_match', regenerate },
  });
  if (error) throw error;
  return data.commentary;
}

export async function updateCommentaryText({ commentaryId, commentary }) {
  const text = commentary.trim();
  if (!text || text.length > 2000) throw new Error('Commentary must be 1 through 2,000 characters.');
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('edit_commentary_draft', {
    target_commentary_id: commentaryId,
    target_commentary: text,
  });
  if (error) throw error;
  return data;
}

export async function updateCommentaryStatus({ commentaryId, status }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('set_commentary_status', {
    target_commentary_id: commentaryId,
    target_status: status,
  });
  if (error) throw error;
  return data;
}

export async function finalizeMatchResults({ matchId, segmentResults }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('finalize_match_results', {
    target_match_id: matchId,
    segment_results: segmentResults,
  });
  if (error) throw error;
  return data;
}

export async function completeMatchIfReady(matchId) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('complete_match_if_ready', {
    target_match_id: matchId,
  });
  if (error) throw error;
  return data;
}

export async function completeTournamentArchive(tournamentId) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('complete_tournament_archive', { target_tournament_id: tournamentId });
  if (error) throw error;
  return data;
}

export async function correctHoleScore(correction, supabaseClient) {
  const { roundId, holeNumber, grossScore = null, deleteScore = false, reason, expectedScoreId } = correction;
  const correctionReason = reason?.trim();
  if (!correctionReason) throw new Error('A correction reason is required.');
  const exact = Object.prototype.hasOwnProperty.call(correction, 'expectedScoreId');
  if (exact && !expectedScoreId) throw new Error('A submitted score ID is required. Refresh the scorecard.');
  const supabase = supabaseClient ?? await getSupabase();
  const { data, error } = await supabase.rpc('correct_hole_score', {
    target_round_id: roundId,
    target_hole_number: Number(holeNumber),
    target_reason: correctionReason,
    target_gross_score: grossScore === null ? null : Number(grossScore),
    delete_score: Boolean(deleteScore),
    ...(exact ? { expected_score_id: expectedScoreId } : {}),
  });
  if (error) throw error;
  try {
    const { data: audit, error: auditError } = await supabase.from('score_correction_audit')
      .select('*')
      .eq('round_id', roundId)
      .eq('hole_number', Number(holeNumber))
      .order('corrected_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (auditError) throw auditError;
    return { score: data, audit };
  } catch (auditError) {
    return { score: data, audit: null, auditWarning: `Score audit refresh failed: ${auditError.message}` };
  }
}

export async function loadMembershipRosterData() {
  const supabase = await getSupabase();
  const [tournaments, memberships] = await Promise.all([
    supabase.from('tournaments').select('*').order('edition_year', { ascending: false }),
    supabase.from('tournament_memberships').select('*, profiles!tournament_memberships_user_id_fkey(id, display_name, handicap_index, handicap_needs_entry, role)').order('created_at'),
  ]);
  if (tournaments.error) throw tournaments.error;
  if (memberships.error) throw memberships.error;
  return {
    tournaments: tournaments.data ?? [],
    memberships: memberships.data ?? [],
  };
}

async function loadMatchAuditPages(matchId, select) {
  const pageSize = 500;
  const audits = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await select()
      .eq('match_id', matchId)
      .order('event_sequence', { ascending: false })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    audits.push(...(data ?? []));
    if ((data?.length ?? 0) < pageSize) return audits;
  }
}

export async function loadMatchResultAudits(matchId) {
  const supabase = await getSupabase();
  return loadMatchAuditPages(matchId, () => supabase.from('match_result_audit').select('*'));
}

export async function loadTeamCorrectionAudits(matchId, supabaseClient) {
  const supabase = supabaseClient ?? await getSupabase();
  return loadMatchAuditPages(matchId, () => supabase.from('team_score_correction_audit')
    .select('event_sequence, match_id, target_type, target_id, before_value, after_value, reason, corrected_at, profiles!team_score_correction_audit_corrected_by_fkey(display_name)'));
}

const adminSquadFields = '*, texas_scramble_squad_players!texas_scramble_squad_players_squad_id_fkey(*, profiles(display_name)), texas_scramble_hole_scores(*)';

export async function loadCorrectionMatch(matchId, supabaseClient) {
  const supabase = supabaseClient ?? await getSupabase();
  const [match, squads] = await Promise.all([
    supabase.from('matches')
      .select('*, tournaments(status), match_segments(*, match_segment_players(*), match_hole_outcomes(id, segment_id, hole_number, winner))')
      .eq('id', matchId).single(),
    supabase.from('texas_scramble_squads').select(adminSquadFields).eq('match_id', matchId),
  ]);
  if (match.error) throw match.error;
  if (squads.error) throw squads.error;
  return { ...match.data, correctionSquads: squads.data ?? [] };
}

export async function loadAdminData() {
  const supabase = await getSupabase();
  const [tournaments, memberships, courses, matches, rules, settings, commentaries, rounds, legacyEditions, scrambleSessions] = await Promise.all([
    supabase.from('tournaments').select('*').order('edition_year', { ascending: false }),
    supabase.from('tournament_memberships').select('*, profiles!tournament_memberships_user_id_fkey(id, display_name, handicap_index, handicap_needs_entry, role)').order('created_at'),
    supabase.from('courses').select('id, name, active, available_from, unavailable_until, tees(id, name, rating_category, rating, slope, par, rating_par, yardage)').eq('active', true).order('name'),
    adminMatchPlanQuery(supabase),
    supabase.from('tournament_rules').select('*').eq('active', true).order('sort_order').order('created_at').order('id'),
    supabase.from('commentary_settings').select('*'),
    supabase.from('match_commentaries').select('*, matches(name)').order('created_at', { ascending: false }),
    supabase.from('rounds').select('*, profiles(display_name), courses(name), tees(name, holes(hole_number, stroke_index)), scores!scores_round_id_fkey(*)').order('created_at', { ascending: false }),
    supabase.from('legacy_editions').select('*, legacy_results(*), legacy_photos(*)').order('edition_year', { ascending: true }),
    supabase.from('texas_scramble_sessions').select(`*, texas_scramble_squads(${adminSquadFields})`).order('starts_at'),
  ]);
  for (const result of [tournaments, memberships, courses, matches, rules, settings, commentaries, rounds, legacyEditions, scrambleSessions]) {
    if (result.error) throw result.error;
  }
  return {
    tournaments: tournaments.data ?? [],
    memberships: memberships.data ?? [],
    courses: courses.data ?? [],
    matches: matches.data ?? [],
    rules: rules.data ?? [],
    settings: settings.data ?? [],
    commentaries: commentaries.data ?? [],
    rounds: rounds.data ?? [],
    resultAudits: [],
    legacyEditions: legacyEditions.data ?? [],
    scrambleSessions: scrambleSessions.data ?? [],
  };
}

export async function setTournamentMembershipStatus({ tournamentId, userId, status, reason }) {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc('set_tournament_membership_status', {
    target_tournament_id: tournamentId,
    target_user_id: userId,
    target_status: status,
    change_reason: reason,
  });
  if (error) throw error;
  return data;
}

export async function saveRound({ userId, matchId, courseId, teeId, courseHandicap, scores, existingRound = null }) {
  const supabase = await getSupabase();
  const roundPayload = {
    user_id: userId,
    match_id: matchId || null,
    course_id: courseId,
    tee_id: teeId,
    course_handicap: courseHandicap,
    updated_at: new Date().toISOString(),
  };
  let round;
  if (matchId) {
    const { data: existing, error: lookupError } = await supabase.from('rounds')
      .select('*, scores!scores_round_id_fkey(*)').eq('user_id', userId).eq('match_id', matchId).maybeSingle();
    if (lookupError) throw lookupError;
    if (existing) {
      if (existingRound && existing.id !== existingRound.id) throw new Error('The saved round changed. Reload before submitting scores.');
      if (existing.course_id !== courseId || existing.tee_id !== teeId) {
        throw new Error('This round must keep its persisted course and tee. Reload the assigned match and try again.');
      }
      round = existing;
    } else {
      const { data, error } = await supabase.from('rounds').insert(roundPayload).select().single();
      if (error) throw error;
      round = data;
    }
  } else {
    const { data, error } = await supabase.from('rounds').insert(roundPayload).select().single();
    if (error) throw error;
    round = data;
  }
  const rows = scores.filter(score => score.gross_score).map(score => ({
    round_id: round.id,
    user_id: userId,
    hole_number: score.hole_number,
    gross_score: Number(score.gross_score),
  }));
  if (rows.length) {
    const { error: scoresError } = await supabase.from('scores').insert(rows);
    if (scoresError) {
      if (scoresError.code === '23505') {
        throw new Error('Submitted scores are locked. Contact an administrator for a correction.');
      }
      throw scoresError;
    }
  }
  const { data: refreshed, error: refreshError } = await supabase.from('rounds')
    .select('*, scores!scores_round_id_fkey(*)').eq('id', round.id).single();
  if (refreshError) throw refreshError;
  return refreshed;
}
