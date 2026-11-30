import { easternDateTimeInput, easternDateTimeToIso } from './admin-helpers.js?v=competition-2027-1';
import { allowedCupTee, isCup2027 } from './cup-2027-rules.js?v=cup-rules-2027-1';

export const sides = ['blue','white'];
export const sideName = {blue:'Blue', white:'White'};
const cupSide = {cardinal:'blue', silver:'white'};
export const isId = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const validIndex = n => (typeof n === 'number' || typeof n === 'string' && n.trim() !== '') && Number.isFinite(Number(n)) && +n >= -10 && +n <= 54;
const activeHere = (p,id) => p && (p.status === undefined || p.status === 'active') && (p.tournament_id === undefined || p.tournament_id === id);

// Every confirmed entry stays in the field even after a roster conflict. A closed draft's
// unpicked pool is history, not a playing side, even if a member is assigned manually later.
export function draftField(tournament, draft, players) {
  const issues = [], people = [], outside = [], unpicked = [];
  if (!draft || draft.tournament_id !== tournament.id || !Array.isArray(draft.entries) || !Array.isArray(draft.roster) || !Array.isArray(players)) {
    return {people,outside,unpicked,issues:['The draft and active roster could not be verified for this tournament.']};
  }
  if (draft.writable !== true || !['setup','open','live'].includes(tournament.status)) issues.push('This tournament is closed or archived.');
  if (!['complete','closed'].includes(draft.status)) issues.push('Finish the captain draft before building the Friday tee sheet.');
  if (draft.roster_conflict || !Number.isInteger(draft.version) || draft.version < 1) issues.push('Refresh the draft before building a sheet.');
  const active = players.filter(p => activeHere(p,tournament.id));
  const entered = new Set();
  for (const entry of draft.entries) {
    const id = entry?.id, current = active.filter(p => p.id === id), recorded = draft.roster.filter(p => p?.id === id);
    const name = current[0]?.name || entry?.name || 'Unnamed draft entry', side = cupSide[entry?.side];
    if (!isId(id) || entered.has(id)) issues.push(`${name}: missing or duplicate draft identity.`);
    entered.add(id);
    if (draft.status==='closed' && entry?.side===null && !entry.is_captain && entry.pick_no==null) {
      unpicked.push({id,name}); continue;
    }
    if (!side) issues.push(`${name}: no Cup side was recorded in the draft.`);
    if (!current.length || !recorded.length) issues.push(`${name} is not active on both current roster lists.`);
    if (current.length > 1 || recorded.length > 1) issues.push(`${name} appears more than once on the active roster.`);
    if (side && current.length && recorded.length) {
      const mismatch = [current[0],recorded[0]].find(p => cupSide[p.team] !== side);
      if (mismatch) issues.push(`${name}: drafted ${sideName[side]}, but the active roster says ${sideName[cupSide[mismatch.team]] || 'unassigned'}.`);
    }
    const missingIndex=current.length===1 && !validIndex(current[0].handicap);
    if (missingIndex) issues.push(`${name} needs a handicap index for the Friday net scorecards.`);
    people.push({id,name,side,handicap:current[0]?.handicap ?? null,missingIndex});
  }
  for (const p of active) if (!entered.has(p.id)) outside.push(p);
  const [blue,white] = sides.map(s => people.filter(p => p.side === s).length);
  if (!blue || blue !== white || blue % 2) issues.push(`The paired round needs equal, even sides. The draft has ${blue} Blue and ${white} White.`);
  else if (2*Math.ceil(blue/4)+blue/2>maxGroups) issues.push(`This field needs more than ${maxGroups} tee times across both rounds.`);
  return {people,outside,unpicked,issues};
}

export const kinds = ['texas','pairs'];
export const roundName = {texas:'Texas Scramble', pairs:'2v2 Scramble'};
export const venueName = {texas:'Pinehurst No. 3', pairs:'Pinehurst No. 4'};
export const maxGroups = 64;
const dayMillis = 86_400_000;
function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(+d) && d.toISOString().slice(0,10) === value ? d : null;
}
function onlyFriday({starts_on,ends_on}) {
  const start = calendarDate(starts_on), end = calendarDate(ends_on);
  if (!start || !end) return '';
  const first = +start + (12-start.getUTCDay())%7*dayMillis;
  return first <= +end && first + 7*dayMillis > +end ? new Date(first).toISOString().slice(0,10) : '';
}
const slots = n => Array(n).fill('');
export function blankGroup(kind,side,size=2) {
  return {kind,time:'',blue:slots(kind==='pairs' ? 2 : side==='blue' ? size : 0),white:slots(kind==='pairs' ? 2 : side==='white' ? size : 0)};
}
export function newLayout(tournament,field) {
  const cup=isCup2027(tournament);
  const venue = () => ({course_id:'',tee_id:'',confirmed:false});
  const groups = [];
  for (const side of sides) {
    let n = field.people.filter(p=>p.side===side).length;
    while (n > 0) { const size = n>=4 ? 4 : 2; groups.push(blankGroup('texas',side,size)); n -= size; }
  }
  for (let i=0;i<Math.floor(field.people.length/4);i++) groups.push(blankGroup('pairs'));
  return {date:onlyFriday(tournament),texas:{...venue(),required_tee_shots:cup?'4':''},pairs:{...venue(),tie_rule:cup?'split':''},groups};
}

const permutation = ns => ns.length === 18 && new Set(ns).size === 18 && ns.every(n => Number.isInteger(n) && n >= 1 && n <= 18);
export function tripDateIssue(date,{starts_on,ends_on}) {
  if (!calendarDate(starts_on) || !calendarDate(ends_on) || starts_on>ends_on) return 'Confirm the tournament’s trip start and end dates before reviewing Friday.';
  if (calendarDate(date)?.getUTCDay()!==5) return 'Choose a Friday for both rounds.';
  return date<starts_on || date>ends_on ? 'Choose a Friday within the trip dates.' : '';
}
export function availableVenue(course,kind,date) {
  if (!course || !isId(course.id) || course.name!==venueName[kind] || course.active!==true || !calendarDate(date)) return false;
  const {available_from,unavailable_until}=course;
  return (available_from===null || calendarDate(available_from) && available_from<=date)
    && (unavailable_until===null || calendarDate(unavailable_until) && unavailable_until<date);
}
export function ratedTees(course) {
  if (!course || course.active !== true || !Array.isArray(course.tees)) return [];
  return course.tees.filter(t => t && isId(t.id) && (t.course_id === undefined || t.course_id === course.id) && ['M','U'].includes(t.rating_category)
    && Number(t.rating) >= 20 && Number(t.rating) <= 90 && Number(t.slope) >= 55 && Number(t.slope) <= 155
    && Array.isArray(t.holes) && permutation(t.holes.map(h=>h?.hole_number)) && permutation(t.holes.map(h=>h?.stroke_index)));
}
// Compact rows omit holes; a returned null/empty geometry makes that tee ineligible, not its neighbors.
export const teeCatalogLoaded = course => Array.isArray(course?.tees) && course.tees.every(t=>t && Object.hasOwn(t,'holes'));
export function fridayTeeChoices(course,tournament) {
  const options=ratedTees(course).filter(t=>allowedCupTee(tournament,t,{whiteOnly:true}));
  if (isCup2027(tournament)) {
    if (!teeCatalogLoaded(course) || !options.length) return {options:[],issue:'A rated White tee with 18 distinct stroke indexes is required.'};
    if (options.length!==1) return {options:[],issue:'More than one eligible White tee is listed. Resolve the catalog before confirming.'};
  }
  return {options,issue:options.length?'':'No rated men’s or unisex tee with 18 distinct stroke indexes is available.'};
}
export function reviewSheet(edit, field, tournament, courses) {
  const cup=isCup2027(tournament);
  const {date,texas,pairs} = edit;
  const issues = [...field.issues];
  const dateIssue=tripDateIssue(date,tournament);
  if (dateIssue) issues.push(dateIssue);
  if (edit.groups.length>maxGroups) issues.push(`A Friday sheet may contain at most ${maxGroups} tee times.`);
  for (const kind of kinds) {
    const settings = edit[kind], course = courses.find(c => c.id === settings.course_id);
    if (!availableVenue(course,kind,date)) issues.push(`${roundName[kind]}: choose ${venueName[kind]}; it must be active and available on the playing date.`);
    const {options,issue}=fridayTeeChoices(course,tournament);
    if (!options.some(t=>t.id===settings.tee_id)) issues.push(`${roundName[kind]}: ${cup ? issue || 'confirm the required White tee.' : 'choose a rated men’s or unisex tee with holes 1–18 and 18 distinct stroke indexes.'}`);
    if (settings.confirmed !== true) issues.push(`${roundName[kind]}: confirm the shared course and tee.`);
  }
  if (cup) {
    if (String(texas.required_tee_shots)!=='4') issues.push('Texas Scramble: the required minimum is 4 selected drives per player.');
    if (pairs.tie_rule!=='split') issues.push('2v2 Scramble: a tied nine must split its point equally.');
  } else {
    if (!/^\d$/.test(String(texas.required_tee_shots))) issues.push('Texas Scramble: enter the required drives per player (0–9).');
    if (!['split','no_award'].includes(pairs.tie_rule)) issues.push('2v2 Scramble: choose how a tied nine awards its point.');
  }
  const groups = [], times = new Map(), byId = new Map(field.people.map(p => [p.id,p]));
  for (const kind of kinds) {
    const counts = new Map();
    const rows = edit.groups.filter(g => g.kind === kind);
    if (!rows.length) issues.push(`${roundName[kind]}: add a tee group.`);
    for (const [i,row] of rows.entries()) {
      const label = `${roundName[kind]} group ${i+1}`;
      let starts_at = null;
      try { starts_at = easternDateTimeToIso(`${date}T${row.time}`); } catch { issues.push(`${label}: enter a date and tee time in ET.`); }
      if (starts_at && (kind==='texas')!==(row.time<'12:00')) issues.push(`${label}: enter a time ${kind==='texas'?'before noon':'at noon or later'} (ET).`);
      if (starts_at && times.has(starts_at)) issues.push(`${label}: ${row.time} ET is already used by ${times.get(starts_at)}.`);
      if (starts_at) times.set(starts_at,label);
      const blue = row.blue.filter(Boolean), white = row.white.filter(Boolean);
      if (kind === 'texas' && (blue.length && white.length || ![2,4].includes(blue.length+white.length))) {
        issues.push(`${label}: choose 2 or 4 players from one Cup side.`);
      } else if (kind === 'pairs' && (blue.length !== 2 || white.length !== 2)) issues.push(`${label}: choose 2 Blue and 2 White players.`);
      if (kind === 'texas' && (blue.length + white.length)*Number(texas.required_tee_shots) > 18) issues.push(`${label}: the required drives cannot fit in 18 holes.`);
      if (blue.length !== row.blue.length || white.length !== row.white.length) issues.push(`${label} has an empty player slot.`);
      for (const side of sides) for (const id of row[side].filter(Boolean)) {
        const p = byId.get(id);
        if (!p) issues.push(`${label}: someone in a ${sideName[side]} slot is not in this draft.`);
        else if (p.side !== side) issues.push(`${label}: ${p.name} is ${sideName[p.side] || 'unassigned'}, not ${sideName[side]}.`);
        counts.set(id,(counts.get(id) || 0)+1);
      }
      groups.push({kind,starts_at,blue,white});
    }
    for (const p of field.people) {
      if (!counts.has(p.id)) issues.push(`${roundName[kind]}: ${p.name} is not assigned.`);
      else if (counts.get(p.id) > 1) issues.push(`${roundName[kind]}: ${p.name} appears more than once.`);
    }
  }
  return {issues,payload:issues.length ? null : {date,
    texas:{course_id:texas.course_id,tee_id:texas.tee_id,required_tee_shots:Number(texas.required_tee_shots)},
    pairs:{course_id:pairs.course_id,tee_id:pairs.tee_id,tie_rule:pairs.tie_rule},
    groups:groups.sort((a,b)=>Date.parse(a.starts_at)-Date.parse(b.starts_at))}};
}


// A null sheet is the only empty result. A broken or other-edition read must never open a new builder.
export function readSheet(data,tournamentId) {
  const invalid=()=>{throw Error('The saved Friday tee sheet could not be verified for this tournament.');};
  if (data?.tournament_id!==tournamentId || !Object.hasOwn(data,'sheet')) invalid();
  const s=data.sheet; if (s===null) return null;
  if (!s || !isId(s.id) || !Number.isInteger(s.draft_version) || s.draft_version<1 || calendarDate(s.date)?.getUTCDay()!==5
      || !Array.isArray(s.groups) || !s.groups.length || s.groups.length>maxGroups
      || !kinds.every(k=>isId(s[k]?.course_id) && isId(s[k]?.tee_id)) || !Number.isInteger(s.texas.required_tee_shots)
      || s.texas.required_tee_shots<0 || s.texas.required_tee_shots>9 || !['split','no_award'].includes(s.pairs.tie_rule)) invalid();
  const cards=new Set(), fields={texas:new Map(),pairs:new Map()};let previous='';
  for (const g of s.groups) {
    if (!g || !kinds.includes(g.kind) || !isId(g.card_id) || cards.has(g.card_id) || !isId(g.course_id) || !isId(g.tee_id)
        || g.course_name!==venueName[g.kind] || typeof g.tee_name!=='string' || !g.tee_name.trim()
        || g.course_id!==s[g.kind].course_id || g.tee_id!==s[g.kind].tee_id
        || !sides.every(k=>Array.isArray(g[k]) && g[k].every(isId))
        || typeof g.starts_at!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,6})?)?(?:Z|[+-]\d\d:\d\d)$/.test(g.starts_at) || !Number.isFinite(Date.parse(g.starts_at))) invalid();
    const instant=instantKey(g.starts_at), local=easternDateTimeInput(g.starts_at);
    if (instant<=previous || local.slice(0,10)!==s.date || (g.kind==='texas')!==(local.slice(11)<'12:00')) invalid();
    previous=instant;
    const count=g.blue.length+g.white.length;
    if (new Set([...g.blue,...g.white]).size!==count || (g.kind==='texas' ? (g.blue.length && g.white.length) || ![2,4].includes(count)
        : g.blue.length!==2 || g.white.length!==2)) invalid();
    cards.add(g.card_id);
    for (const side of sides) for (const id of g[side]) {
      if (fields[g.kind].has(id)) invalid();
      fields[g.kind].set(id,side);
    }
  }
  if (!fields.texas.size || fields.texas.size!==fields.pairs.size || [...fields.texas].some(([id,side])=>fields.pairs.get(id)!==side)) invalid();
  return s; // Unmodified 047 projection; no local settings or synthetic per-card rules.
}
function instantKey(value) {
  // JS Date resolves offsets but drops PostgreSQL's last three fractional digits.
  const micros=(value.match(/\.(\d{1,6})/)?.[1] || '').padEnd(6,'0').slice(3);
  return new Date(value).toISOString().slice(0,-1)+micros+'Z';
}
export function matchesReview(sheet,payload) {
  if (!sheet || sheet.date!==payload.date || sheet.groups.length!==payload.groups.length) return false;
  if (!kinds.every(k=>sheet[k].course_id===payload[k].course_id && sheet[k].tee_id===payload[k].tee_id)
      || sheet.texas.required_tee_shots!==payload.texas.required_tee_shots || sheet.pairs.tie_rule!==payload.pairs.tie_rule) return false;
  return sheet.groups.every((g,i)=>{
    const p=payload.groups[i];return g.kind===p.kind && g.course_id===payload[p.kind].course_id && g.tee_id===payload[p.kind].tee_id
      && instantKey(g.starts_at)===instantKey(p.starts_at)
      && sides.every(side=>g[side].length===p[side].length && g[side].every((id,pos)=>id===p[side][pos]));
  });
}
