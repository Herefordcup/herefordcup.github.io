import { isDeepStrictEqual as same } from 'node:util';

// Fail on the fact, not a JSON diff of signed-in identities or records.
export function fact(condition, label) {
  if (!condition) throw new Error(`2027 acceptance: ${label}.`);
}

// The planner never gets a cap or a result from this runner. The stored policy
// and final calculation must both come from the normal database writers.
export function singlesPlan(edition, course, players) {
  const side = i => i % 2 ? 'silver' : 'cardinal';
  return {
    match_payload: { tournament_id: edition, course_id: course, name: 'Saturday net singles', session: 'Morning', starts_at: '2027-03-20T14:00:00Z' },
    segment_payload: [[0,1],[2,1]].map((pair,i) => ({ segment_number:i+1, start_hole:1+i*9, end_hole:9+i*9,
      entry_mode:'individual_scores', format:'singles', scoring_mode:'net', point_value:1, handicap_allowance:100,
      players:pair.map((p,j) => ({ user_id:players[p].id, team:side(p), side:side(p), playing_order:j+1 })) })),
  };
}

export function singlesCard(player) {
  fact([0,1,2].includes(player),'assigned Singles player required');
  return Array.from({length:player===1 ? 18 : 9}, (_,i) => {
    const hole_number=i+1+(player===2 ? 9 : 0);
    return { hole_number, gross_score:player===1 && hole_number<=9 ? 5 : 4 };
  });
}

export async function draftFour({organizer,golfers,players}, edition) {
  const [blue,white,partner,other] = players.map(p=>p.id), scope={target_tournament_id:edition};
  const before=await golfers[2].rpc('get_captain_draft',scope);
  fact(before.status==='not_started' && before.entries.length===0,'no draft picks before starting');
  const started=await organizer.rpc('start_captain_draft',{...scope,blue_captain_id:blue,white_captain_id:white,pool_ids:[partner,other],first_side:'cardinal',pick_order:'alternating'});
  fact(started.version===1 && started.next_side==='cardinal','organizer opened an empty draft');
  const first=await golfers[0].rpc('pick_captain_draft',{...scope,player_id:partner,expected_version:1});
  fact(first.version===2 && first.next_side==='silver','Blue submitted the first pick');
  await golfers[1].rpc('pick_captain_draft',{...scope,player_id:other,expected_version:2});
  const done=await golfers[3].rpc('get_captain_draft',scope);
  fact(done.tournament_id===edition && done.version===3 && done.status==='complete' && done.entries.length===4 &&
    players.every((p,i)=>done.entries.some(e=>e.id===p.id && e.side===(i%2?'silver':'cardinal'))), 'member read both captains and both picks on their actual sides');
}

// Tournament-wide reads as an ordinary player: a filter on the expected event alone
// would hide an extra contest, qualifying entry, or unrequested zero-point place.
export async function readOutcomeLedger(reader, edition) {
  const scope={target_tournament_id:edition}, filter={tournament_id:edition};
  const [sheet,contests,entries,places,awards,totals]=await Promise.all([
    reader.rpc('get_skills_contests',scope), reader.rows('skills_contests','tournament_id,id,kind,state,revision,counts_for_cup',filter,'kind'),
    reader.rows('skills_entries','event_id,player_id,stage',filter),
    reader.rows('skills_places','tournament_id,event_id,source_id,place,player_id,display_name,side,half_points',filter,'source_id'),
    reader.rows('skills_cup_rows','tournament_id,source_id,event_name,result_label,blue_points,white_points',filter,'display_order'),
    reader.rpc('get_competition_totals',scope),
  ]);
  return {sheet,contests,entries,places,awards,totals};
}

// Expected players, teams and amounts come from the organizer's test case, not
// the server's receipt, leaderboard, Cup view, or archive. Only source IDs are generated.
export function verifyOutcomeLedger({sheet,contests,entries,places,awards,totals}, edition, expected, score) {
  fact(sheet.tournament_id===edition && sheet.editable===false && sheet.outcome_entry===true && sheet.contests.length===expected.length && contests.length===expected.length,
    'member saw only the requested contests on the canonical outcome sheet');
  fact(entries.length===0,'outcome entry did not manufacture qualifying or stage scores');
  const keys=[];
  for(const event of expected) {
    const saved=sheet.contests.find(e=>e.id===event.id && e.kind===event.kind);
    const stored=contests.find(e=>e.id===event.id && e.kind===event.kind);
    fact([stored,saved].every(e=>e?.tournament_id===edition && e.revision===event.revision && e.state===event.state &&
      e.counts_for_cup===(event.state==='confirmed' ? true : null)) && saved.entries.length===0 && saved.podium.length===event.places.length,
      'member read the exact event, revision, state and number of filled places');
    for(const [i,p] of event.places.entries()) {
      const native=places.find(r=>r.event_id===event.id && r.place===i+1), official=saved.podium[i];
      fact(native?.source_id && official.source_id===native.source_id && [native,official].every(r=>r.tournament_id===edition && r.event_id===event.id &&
        r.place===i+1 && r.player_id===p.id && r.display_name===p.name && r.side===p.side) && native.half_points===2*p.points && official.points===p.points,
        'the native placing and member podium name the selected golfer, team and entered amount');
      const blue=p.side==='cardinal'?p.points:0, white=p.side==='silver'?p.points:0;
      const group=event.kind==='cradle'?'The Cradle':'Long Drive';
      const label=`${['1st','2nd','3rd'][i]} · ${p.name} · ${p.side==='cardinal'?'Blue':'White'}`;
      const award=awards.find(r=>r.source_id===native.source_id);
      fact(award?.tournament_id===edition && award.event_name===group && award.result_label===label && award.blue_points===blue && award.white_points===white,
        'the Cup row credits that exact placing to the correct team');
      keys.push({type:'skills',id:native.source_id,blue,white,group,label});
    }
  }
  fact(places.length===keys.length && awards.length===keys.length && new Set(keys.map(k=>k.id)).size===keys.length,
    'no duplicate or omitted-place rows in either native ledger');
  fact(same(totals,score),'member standings agree with the entered outcomes and other finalized events');
  return keys;
}

const skillsRows = (reader,edition) => reader.rows('skills_cup_rows','source_id,blue_points,white_points',{tournament_id:edition},'display_order');

export async function noAwardLongDrive({organizer,golfers}, edition) {
  const scope={target_tournament_id:edition}, reader=golfers[3];
  const before=await skillsRows(reader,edition);
  const event=await organizer.rpc('start_skills_contest',{...scope,contest_kind:'long_drive'});
  const get=async()=> (await reader.rpc('get_skills_contests',scope)).contests.find(c=>c.id===event);
  const started=await get();
  fact(started.kind==='long_drive' && started.state==='running' && started.counts_for_cup===null && !started.podium.length,'starting Long Drive awarded nothing');
  await organizer.rpc('end_skills_without_points',{...scope,target_event_id:event,expected_revision:started.revision,
    place_points:[0,0,0],decision_note:'No eligible drive was recorded.'});
  const closed=await get();
  fact(closed.state==='closed_no_points' && closed.counts_for_cup===false && !closed.podium.length &&
    same(await skillsRows(reader,edition),before),'explicit no-award Long Drive closed without any Cup row');
}

// Other editions still qualify entrants and confirm three places under their own rules.
export async function legacyCradleAwards({organizer,golfers,players}, edition, points) {
  const scope={target_tournament_id:edition}, reader=golfers[3];
  const before=await skillsRows(reader,edition);
  const event=await organizer.rpc('start_skills_contest',{...scope,contest_kind:'cradle'});
  const sheets=()=>reader.rpc('get_skills_contests',scope);
  const get=async()=> (await sheets()).contests.find(c=>c.id===event);
  const entrants=players.slice(0,3);
  let revision=(await get()).revision;
  for(const [i,p] of entrants.entries()) revision=await organizer.rpc('save_skills_entry',{...scope,target_event_id:event,expected_revision:revision,
    target_player_id:p.id,target_stage:'qualifying',drive_attempts:null,qualifying_strokes:20+i,result_note:null,change_reason:null});
  const draft=await get();
  fact(draft.state==='running' && draft.revision===revision && draft.entries.length===3 && !draft.podium.length && draft.counts_for_cup===null &&
    entrants.every((p,i)=>draft.entries.some(e=>e.player_id===p.id && e.qualifying_strokes===20+i)) && same(await skillsRows(reader,edition),before),
    'three actual qualifying results have no official places or Cup awards before confirmation');
  const decision={...scope,target_event_id:event,expected_revision:revision,podium_players:entrants.map(p=>p.id),
    counts_for_cup:true,place_points:points,decision_note:'Organizer verified the final placings.'};
  await organizer.rpc('confirm_skills_podium',decision);
  const posted=await get(), rows=await skillsRows(reader,edition);
  fact(posted.state==='confirmed' && posted.counts_for_cup===true && posted.decision_note===decision.decision_note && posted.revision===revision+1 &&
    posted.podium.length===3 && rows.length===before.length+3,'one explicit confirmation posted exactly one podium');
  return posted.podium.map((p,i)=>{
    const blue=i%2 ? 0 : points[i], white=i%2 ? points[i] : 0;
    fact(p.place===i+1 && p.player_id===entrants[i].id && p.display_name===entrants[i].name && p.side===(i%2?'silver':'cardinal') &&
      p.points===points[i] && rows.some(r=>r.source_id===p.source_id && r.blue_points===blue && r.white_points===white),'member read the official place, player, side and exact award');
    const label=`${['1st','2nd','3rd'][i]} · ${entrants[i].name} · ${i%2?'White':'Blue'}`;
    return {type:'skills',id:p.source_id,blue,white,group:'The Cradle',label};
  });
}

// Deliberate, ordinary submissions by assigned golfers, not result seeding.
// Two short loops settle the very cards the sheet published, so the real archive
// can be completed in this same edition without shortcuts or a second stack.
export async function finishFriday({organizer,golfers,players}, edition, groups) {
  fact(groups.length===3,'expected the two published Texas matches and one pair match');
  const keys=[];
  for(const [i,g] of groups.filter(g=>g.kind==='texas').entries()) {
    const ids=i ? g.white : g.blue, [a,b]=i ? [1,3] : [0,2];
    fact(same(ids,[players[a].id,players[b].id]),'both assigned Friday partners are known');
    const squad=async()=>{
      const rows=await golfers[a].rows('texas_scramble_squads','id,segment_id,status,points,playing_handicap,gross_total,net_score,par_total',{match_id:g.card_id});
      fact(rows.length===1,'one Texas squad belongs to this published native match');return rows[0];
    };
    const initial=await squad(), holes=await organizer.rows('holes','hole_number,par',{tee_id:g.tee_id},'hole_number');
    const point=i+1, adjust=initial.playing_handicap-point;
    fact(initial.status!=='final' && initial.points===null && Number.isInteger(adjust) && Math.abs(adjust)<=18 && holes.length===18,'unplayed Friday squad has 18 rated holes');
    const expected=[];
    for (const [j,h] of holes.entries()) {
      const who=j%2 ? b : a, gross=h.par+(j<Math.abs(adjust)?Math.sign(adjust):0);
      fact(h.hole_number===j+1 && gross>=1 && gross<=30,'valid real-hole gross for the intended net result');
      await golfers[who].rpc('submit_texas_scramble_hole',{target_squad_id:initial.id,target_hole_number:j+1,target_gross_score:gross,target_tee_shot_player_id:players[who].id});
      expected.push([j+1,gross,players[who].id,players[who].id]);
    }
    const saved=await squad(), scores=await golfers[b].rows('texas_scramble_hole_scores','hole_number,gross_score,tee_shot_player_id,submitted_by',{squad_id:initial.id},'hole_number');
    const par=holes.reduce((n,h)=>n+h.par,0);
    fact(saved.status==='final' && saved.points===point && saved.par_total===par && saved.net_score===par-point && saved.gross_total===par+adjust &&
      same(scores.map(h=>[h.hole_number,h.gross_score,h.tee_shot_player_id,h.submitted_by]),expected),'18 actual shared scores with nine drives apiece produced the planned net points');
    keys.push({type:'segment',id:initial.segment_id,match:g.card_id,blue:i?0:point,white:i?point:0});
  }
  const cards=()=>golfers[0].rpc('get_pair_scramble_cards',{p_tournament_id:edition});
  const [pair]=await cards(), group=groups.find(g=>g.kind==='pairs');
  fact(group && pair?.id===group.card_id && pair.tie_rule==='split' && pair.holes.length===18,'assigned partners see the published split card');
  for(const h of pair.holes) {
    for(const [side,who,strokes] of [['cardinal',h.hole%2?0:2,h.blue_strokes],['silver',h.hole%2?1:3,h.white_strokes]]) {
      await golfers[who].rpc('submit_pair_scramble_gross',{p_tournament_id:edition,p_match_id:group.card_id,p_plan_version:pair.plan_version,p_side:side,p_hole:h.hole,p_gross:4+strokes});
    }
  }
  const [saved]=await cards();
  fact(saved.holes.every(h=>h.blue_net===4 && h.white_net===4 && h.winner==='halved' && h.blue_score.submitted_by===players[h.hole%2?0:2].id &&
    h.white_score.submitted_by===players[h.hole%2?1:3].id) && same(saved.nines.map(n=>[n.nine,n.settled,n.played,n.lead,n.blue_points,n.white_points]),
    [[1,true,9,0,0.5,0.5],[2,true,9,0,0.5,0.5]]),'both actual paired nines ended halved at half a point per side');
  return [...keys,...saved.nines.map(n=>({type:'pair_scramble',id:n.id,blue:0.5,white:0.5}))];
}

export function verifyArchiveSources({edition,results}, expected, controlKeys) {
  const count=type=>expected.filter(e=>e.type===type).length;
  fact(count('segment')===4 && count('pair_scramble')===2 && count('skills')>0 && results.length===expected.length &&
    new Set(expected.map(e=>e.id)).size===expected.length && expected.every(e=>results.filter(r=>r.edition_id===edition.id && r.public_visible &&
    (e.type==='segment' ? r.source_segment_id===e.id && r.source_match_id===e.match : r.source_type===e.type && r.source_id===e.id) &&
    (e.type!=='skills' || (r.event_group===e.group && r.label===e.label)) && r.cardinal_points===e.blue && r.silver_points===e.white).length===1) &&
    controlKeys.every(e=>!results.some(r=>r.source_segment_id===e.id || r.source_id===e.id)), 'archive sources: each played nine and each entered placing, on its own event and team; no control or extra rows');
}

export async function playSingles({organizer,golfers,players,adminId}, edition, course, tee, {target,score,correct}) {
  const plan=singlesPlan(edition,course,players);
  const match=target
    ? await organizer.rpc('save_cup_side_match_plan',{...plan,p_tee_id:tee})
    : await organizer.rpc('save_match_plan_with_entry_modes',plan);
  const matchState=async()=>{
    const rows=await organizer.rows('matches','id,status',{id:match,tournament_id:edition});
    fact(rows.length===1,'ordinary planner returned this edition’s match');return rows[0].status;
  };
  const segments=()=>organizer.rows('match_segments','*',{match_id:match},'segment_number');
  const initial=await segments();
  fact(await matchState()==='scheduled' && initial.length===2 && !((await organizer.rows('rounds','id',{match_id:match})).length),
    'planning a match did not open a personal round or finalize either nine');
  for(const [i,s] of initial.entries()) {
    const expected=plan.segment_payload[i];
    const lineup=await organizer.rows('match_segment_players','user_id,team,side,playing_order',{segment_id:s.id},'playing_order');
    fact(s.match_id===match && s.segment_number===i+1 && s.start_hole===expected.start_hole && s.end_hole===expected.end_hole &&
      s.status==='scheduled' && s.format==='singles' && s.scoring_mode==='net' && s.handicap_allowance===100 && s.point_value===1 &&
      s.entry_mode==='individual_scores' && (target ? s.match_stroke_cap===1 : s.match_stroke_cap==null) && same(lineup,expected.players),
      'each new native nine stored the correct policy and its own two opponents');
  }
  const saved=[];
  for (const i of [0,1,2]) {
    const scores=singlesCard(i), user=players[i].id;
    await score(i,match,scores);
    const rounds=await golfers[i].rows('rounds','id,course_id,tee_id,course_handicap',{match_id:match,user_id:user});
    fact(rounds.length===1 && rounds[0].course_id===course && rounds[0].tee_id===tee && rounds[0].course_handicap===[0,20,16][i],
      'one continuous rated round per player, with the original uncapped course handicap');
    const rows=await golfers[i].rows('scores','id,round_id,user_id,hole_number,gross_score',{round_id:rounds[0].id},'hole_number');
    fact(rows.every(h=>h.id && h.user_id===user) && same(rows.map(({hole_number,gross_score})=>({hole_number,gross_score})),scores),
      'persisted exact gross values and only assigned holes');
    saved.push(rows);
    fact(i===2 ? await matchState()==='final' : await matchState()!=='final','only the last assigned save completed the match');
  }
  const results=async()=> (await segments()).map(s=>[s.status,s.differential,s.holes_played,s.point_value]);
  const final=(d,h)=>['final',d,h,1];
  fact(same(await results(),[target ? final(0,9) : final(-2,8),final(0,9)]),
    '0 vs 20 halves only with the cap; the changed back-nine opponent halves against 20');
  if (target) {
    const original=saved[1][0], reason='Signed front-nine gross verified.';
    await correct(match,original,reason);
    const after=await golfers[1].rows('scores','id,round_id,user_id,hole_number,gross_score',{round_id:original.round_id},'hole_number');
    fact(same(after,[{...original,gross_score:4},...saved[1].slice(1)]) && same(await results(),[final(-1,9),final(0,9)]) && await matchState()==='final',
      'audited replacement changed the existing hole and front result only; the back stayed halved');
    const scoreAudit=await organizer.rows('score_correction_audit','score_id,round_id,user_id,hole_number,action,old_gross_score,new_gross_score,correction_reason,corrected_by',{round_id:original.round_id});
    fact(same(scoreAudit,[{score_id:original.id,round_id:original.round_id,user_id:players[1].id,hole_number:1,action:'update',old_gross_score:5,new_gross_score:4,
      correction_reason:reason,corrected_by:adminId}]),'exact corrected score ID, previous and new gross, reason and organizer');
    const audit=await organizer.rows('match_result_audit','segment_id,action,old_differential,new_differential,change_reason,changed_by',{match_id:match},'event_sequence');
    fact(audit.length===3 && initial.every(s=>audit.some(a=>a.segment_id===s.id && a.action==='finalized' && a.new_differential===0 && a.changed_by===players[2].id)) &&
      same(audit[2],{segment_id:initial[0].id,action:'recalculated',old_differential:0,new_differential:-1,change_reason:reason,changed_by:adminId}),
      'one result audit per finalized nine, plus exactly one changed front-nine result');
  }
  return initial.map((s,i)=>({type:'segment',id:s.id,match,blue:i?0.5:0,white:i?0.5:1}));
}
