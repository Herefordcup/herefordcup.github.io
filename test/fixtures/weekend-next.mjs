export const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const edition = uuid(1), other = uuid(2), golfer = uuid(3), partner = uuid(4), rival = uuid(5), fourth = uuid(6);
export const roster = [[golfer,'Golfer','cardinal'],[partner,'Partner','cardinal'],[rival,'Opponent','silver'],[fourth,'Other opponent','silver']]
  .map(([id,name,team]) => ({id,name,team}));
export const course = {id:uuid(20),name:'Pinehurst No. 3',tees:[{id:uuid(21),name:'White',rating:72,slope:113,par:72,
  holes:[{hole_number:1,par:4,stroke_index:1},{hole_number:2,par:4,stroke_index:2}]}]};
export const tee = course.tees[0];
export const draft = { tournament_id:edition,status:'not_started',writable:true,can_start:false,can_pick:false,roster_conflict:false,entries:[],roster };
export const at = hour => `2027-03-19T${hour}:16:00Z`;
export function native(kind, n, starts_at) {
  const texas = kind === 'texas', team = 'cardinal';
  const match = { id:uuid(n), name:texas?'Blue morning squad':'Early Four-Ball', tournament_id:edition, course_id:course.id,
    courses:{name:course.name},starts_at,status:texas?'live':'scheduled',format:texas?'scramble':'fourball',scoring_mode:texas?'net':'gross' };
  const players = roster.slice(0,texas?2:4).map(p=>({user_id:p.id,side:p.team,team:p.team,profiles:{display_name:p.name}}));
  match.match_players = players;
  match.match_segments = [{id:uuid(100+n),match_id:match.id,segment_number:1,start_hole:1,end_hole:2,format:match.format,
    scoring_mode:match.scoring_mode,status:match.status,entry_mode:'individual_scores',point_value:1,match_segment_players:players,match_hole_outcomes:[]}];
  match.texas_scramble_squads = texas ? {id:uuid(200+n),match_id:match.id,session_id:uuid(300+n),side:team,label:match.name,status:'live',
    texas_scramble_sessions:{id:uuid(300+n),tournament_id:edition,course_id:course.id,tee_id:tee.id,status:'live',required_tee_shots:1,start_hole:1,end_hole:2},
    texas_scramble_squad_players:players.map(p=>({...p,squad_id:uuid(200+n)})),texas_scramble_hole_scores:[{count:0}]} : null;
  match.rounds=[];
  return {user_id:golfer,team,matches:match};
}
export function pair(n) {
  return { id:uuid(n),tournament_id:edition,name:'Afternoon pair',course_id:uuid(22),tee_id:uuid(23),course_name:'Pinehurst No. 4',tee_name:'White',
    roster:roster.map(p=>({user_id:p.id,side:p.team,name:p.name})),started_at:null,pair_scramble_nines:[{nine:1,settled:false},{nine:2,settled:false}] };
}
export function group(kind, card, starts_at) {
  return {kind,starts_at,card_id:card.id,course_id:card.course_id,tee_id:kind==='texas'?tee.id:card.tee_id,
    course_name:kind==='texas'?course.name:card.course_name,tee_name:'White',blue:[golfer,partner],white:kind==='texas'?[]:[rival,fourth]};
}
