import { allowedCupTee, hasTexasRating, isCup2027 } from './cup-2027-rules.js?v=cup-rules-2027-1';

// A tee binding covers the entire match, not just its individual-score nine.
const individualCupNine = s => ['singles','fourball'].includes(s.format) && s.entry_mode === 'individual_scores';
export function individualCupNines(segments) {
  return segments.length > 0 && segments.every(individualCupNine);
}

export function newCupPlanEntryError(tournament, match, segments) {
  if (!match && isCup2027(tournament) && segments.some(individualCupNine) && !individualCupNines(segments)) {
    return 'Individual gross scores in Singles or Best Ball need a different scorecard. Save two separate nine-hole plans: remove one nine and save the other, then choose New match plan and keep only the remaining nine. Choose a course and tee for the individual-score nine.';
  }
  return '';
}

const allIndexes = numbers => numbers.length === 18 && new Set(numbers).size === 18
  && numbers.every(n => Number.isInteger(n) && n >= 1 && n <= 18);
const available = (course, day) => course?.active === true && (!course.available_from || day >= course.available_from)
  && (!course.unavailable_until || day > course.unavailable_until);

// Own only the tee field. A slow course read must never rebuild the match form or clear a lineup.
export function createCupPlanTee(form, getClient) {
  const select = form.elements.cupTeeId, label = select.closest('label'), hint = form.querySelector('#matchTeeHelp');
  let current;
  const updateDisabled = () => { select.disabled = current.disabled || !current.options.length; };
  function sync({ mode, tournament, match, course, day, disabled }) {
    label.hidden = mode === 'off';
    select.required = mode === 'choose';
    const stored = match?.course_id === course?.id && match?.cup_tee_id || '';
    const playable = available(course, day);
    if (current && current.mode === mode && current.edition === tournament?.id && current.matchId === match?.id
      && current.course?.id === course?.id && current.playable === playable && current.stored === stored) {
      Object.assign(current, {day,course,disabled}); updateDisabled(); return;
    }
    const state = current = { mode, edition:tournament?.id, matchId:match?.id, course, day, playable, stored, disabled, options:[] };
    const savedOption = () => new Option(course?.tees?.find(t => t.id === match.cup_tee_id)?.name || 'Saved tee', match.cup_tee_id);
    const placeholder = () => new Option('Choose a tee', '');
    select.replaceChildren(placeholder());
    updateDisabled();
    hint.hidden = mode === 'off'; hint.textContent = '';
    if (mode === 'off') return;
    if (mode === 'saved') {
      select.replaceChildren(savedOption()); hint.textContent = 'This match keeps its saved course and tee.'; return;
    }
    if (stored) { const option = savedOption(); option.disabled = true; select.add(option); select.value = stored; }
    if (!course) { hint.textContent = 'Choose a course to see its rated tees.'; return; }
    if (!playable) { hint.textContent = 'This course is not available on the playing date.'; return; }
    hint.textContent = 'Checking this course’s tees and stroke indexes…';
    void (async () => {
      try {
        const client = await getClient();
        if (state !== current) return;
        const { data, error } = await client.from('tees').select('id,course_id,name,rating_category,rating,slope,holes(hole_number,stroke_index)').eq('course_id',course.id);
        if (state !== current) return;
        if (error || !Array.isArray(data) || data.some(t => t?.course_id !== course.id)) throw Error('Could not verify this course’s tees.');
        state.options = data.filter(t => t.id && hasTexasRating(t) && allowedCupTee(tournament,t) && Array.isArray(t.holes)
          && allIndexes(t.holes.map(h => h?.hole_number)) && allIndexes(t.holes.map(h => h?.stroke_index)))
          .sort((a,b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        select.replaceChildren(placeholder(), ...state.options.map(t => new Option(`${t.name} · ${t.rating_category === 'M' ? 'Men' : 'Unisex'} · ${t.rating} / ${t.slope}`,t.id)));
        if (stored && !state.options.some(t => t.id === stored)) {
          const option = savedOption(); option.disabled = true; select.add(option);
        }
        select.value = stored || (state.options.length === 1 ? state.options[0].id : '');
        hint.textContent = !state.options.length ? 'No rated non-Blue tee with 18 stroke indexes is available for this course.'
          : 'One tee for everyone. On each hole, one golfer enters the gross scores for their side.';
        updateDisabled();
      } catch {
        if (state === current) hint.textContent = 'Tee details could not be verified. Choose the course again to retry.';
      }
    })();
  }
  function checkedId(tournamentId, courseId, day) {
    if (current?.mode !== 'choose' || current.edition !== tournamentId || current.course?.id !== courseId || current.day !== day
      || !available(current.course, day) || !current.options.some(t => t.id === select.value)) {
      throw Error('Choose an eligible rated tee on the selected course before saving.');
    }
    return select.value;
  }
  return {sync, checkedId};
}
