// Mirror the database's exact edition key; year, course name or Cup side alone is insufficient.
export function isCup2027(tournament) {
  return tournament?.slug === 'hereford-cup-2027' && tournament.edition_year === 2027;
}

// This is a color policy, not a substitute for checking rating, course, category and hole geometry.
export function allowedCupTee(tournament, tee, { whiteOnly = false } = {}) {
  if (!isCup2027(tournament)) return true;
  const name = typeof tee?.name === 'string' ? tee.name.trim() : '';
  if (whiteOnly) return /^white(?: tees?)?$/i.test(name);
  return Boolean(name) && !/(?:^|[^a-z0-9])blue(?:$|[^a-z0-9])/i.test(name);
}

// Native shared Texas scoring needs the course handicap even when the tee is selected after setup.
export function hasTexasRating(tee) {
  return ['M','U'].includes(tee?.rating_category) && Number(tee.rating) >= 20 && Number(tee.rating) <= 90
    && Number(tee.slope) >= 55 && Number(tee.slope) <= 155;
}

const eastern = new Intl.DateTimeFormat('en-US', { timeZone:'America/New_York', year:'numeric', month:'2-digit', day:'2-digit' });
export function isCupFriday(instant) {
  if (typeof instant !== 'string') return false;
  // Native datetime-local fields describe the trip's wall clock, independent of the organizer's device.
  const wall = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)?$/.exec(instant);
  if (wall) return wall[1] === '2027-03-19';
  if (!/(Z|[+-]\d{2}:\d{2})$/i.test(instant)) return false;
  const time = Date.parse(instant);
  return Number.isFinite(time) && eastern.format(time) === '03/19/2027';
}
