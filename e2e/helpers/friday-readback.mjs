// The synthetic journey reads the actual records through a signed-in player's SDK.
// Compare them with the organizer's test inputs, not with one another alone.
const requireFact=(value,what)=>{if(!value)throw new Error(`Friday evidence: ${what}.`);};
const sameIds=(actual,wanted)=>Array.isArray(actual) && Array.isArray(wanted) && actual.length===wanted.length && new Set(actual).size===actual.length && wanted.every(id=>actual.includes(id));
const sameTime=(a,b)=>Number.isFinite(Date.parse(a)) && Date.parse(a)===Date.parse(b);

export function checkFridayEvidence({readback,matches,squads,pairs},edition,date,expected) {
  const sheet=readback?.sheet;
  requireFact(readback?.tournament_id===edition && sheet?.id && sheet.date===date,'wrong edition or Friday');
  const groups=sheet.groups;
  requireFact(Array.isArray(groups)&&groups.length===expected.length&&new Set(groups.map(g=>g.card_id)).size===groups.length,'wrong number of distinct native cards');
  const texas=expected.filter(x=>x.kind==='texas').length;
  requireFact(matches.length===texas && squads.length===texas && pairs.length===expected.length-texas,'unexpected native matches');
  return expected.map(x=>{
    const group=groups.find(g=>g.kind===x.kind && sameTime(g.starts_at,x.starts_at));
    requireFact(group?.card_id && group.course_id && group.tee_id && group.course_name===`Pinehurst No. ${x.kind==='texas'?3:4}` && group.tee_name==='White','wrong course, tee or start');
    requireFact(sameIds(group.blue,x.blue) && sameIds(group.white,x.white),'wrong published partners');
    if(x.kind==='texas') {
      const match=matches.find(m=>m.id===group.card_id),squad=squads.find(s=>s.match_id===group.card_id),session=squad?.texas_scramble_sessions;
      const side=x.blue.length?'cardinal':'silver', players=[...x.blue,...x.white];
      requireFact(match?.tournament_id===edition && sameTime(match.starts_at,x.starts_at),'wrong native Texas match or time');
      requireFact(sameIds(match.match_players.map(p=>p.user_id),players) && match.match_players.every(p=>p.team===side),'wrong assigned match players');
      requireFact(session?.tournament_id===edition && sameTime(session.starts_at,x.starts_at) && session.course_id===group.course_id && session.tee_id===group.tee_id,'wrong native Texas session');
      requireFact(squad.side===side && sameIds(squad.texas_scramble_squad_players.map(p=>p.user_id),players),'wrong scoring group');
    } else {
      const card=pairs.find(p=>p.id===group.card_id);
      requireFact(card?.tournament_id===edition && card.course_id===group.course_id && card.tee_id===group.tee_id,'wrong native pair card');
      requireFact(sameIds(card.nines.map(n=>n.nine),[1,2]),'missing nine');
      requireFact(sameIds(card.roster.map(p=>p.user_id),[...x.blue,...x.white]) && ['cardinal','silver'].every((side,i)=>sameIds(card.roster.filter(p=>p.side===side).map(p=>p.user_id),i?x.white:x.blue)),'wrong scoring partners');
    }
    return group;
  });
}

// Match creation, not the browser clock, determines whether a reminder was due.
// Never dispatch jobs or read recipient details, subjects or bodies in this check.
export function checkFridayReminders(matches, jobs, pinehurstId = null) {
  requireFact(Array.isArray(matches) && matches.length>0 && Array.isArray(jobs),'match outbox unavailable');
  const expected=new Map(), seen=new Set();
  for (const match of matches) {
    const start=Date.parse(match.starts_at), created=Date.parse(match.created_at);
    requireFact(match.id && !seen.has(match.id) && Number.isFinite(start) && Number.isFinite(created),'missing native match time or identity');
    seen.add(match.id);
    if (start>created) expected.set(match.id,start-12*60*60*1000);
  }
  if (pinehurstId) {
    // This journey publishes Friday, March 19, 2027. In Pinehurst a single
    // previous-evening schedule replaces the per-group email reminders.
    const nightBefore=Date.parse('2027-03-18T18:00:00-04:00');
    const planned=matches.some(m=>Date.parse(m.created_at)<nightBefore);
    requireFact(jobs.length===(planned?1:0),'unexpected number of day notices');
    if (planned) {
      const [j]=jobs;
      requireFact(j.source_type==='itinerary_day' && j.source_id===pinehurstId && j.notification_type==='reminder'
        && j.status==='queued' && Date.parse(j.scheduled_for)===nightBefore,'wrong day notice or false change');
    }
    return;
  }
  for (const job of jobs) {
    requireFact(job.notification_type==='reminder' && job.status==='queued','unexpected schedule change or cancelled reminder on first publication');
    requireFact(expected.has(job.source_id) && Date.parse(job.scheduled_for)===expected.get(job.source_id),'duplicate, unexpected or mistimed reminder');
    expected.delete(job.source_id);
  }
  requireFact(expected.size===0,'missing reminder for a future Texas tee time');
}

export async function readFridayEvidence(page,id){
  return page.evaluate(async id=>{
    const {getSupabase}=await import('/src/supabase.js?v=weekend-flow-1'); const db=await getSupabase();
    const reads=await Promise.all([
      db.rpc('get_friday_tee_sheet',{target_tournament_id:id}),
      db.from('matches').select('id,tournament_id,created_at,starts_at,match_players(user_id,team)').eq('tournament_id',id),
      db.from('texas_scramble_squads').select('match_id,side,status,texas_scramble_sessions!inner(tournament_id,course_id,tee_id,starts_at),texas_scramble_squad_players!texas_scramble_squad_players_squad_id_fkey(user_id),texas_scramble_hole_scores(hole_number,gross_score,tee_shot_player_id,submitted_by)').eq('texas_scramble_sessions.tournament_id',id),
      db.rpc('get_pair_scramble_cards',{p_tournament_id:id})]);
    if(reads.some(r=>r.error))throw new Error('Friday evidence: member readback failed.');
    const [readback,matches,squads,pairs]=reads.map(r=>r.data);
    return {readback,matches,squads,pairs};
  },id);
}
