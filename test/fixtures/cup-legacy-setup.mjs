import { readFile, readdir } from 'node:fs/promises';
import { createMixedEntryFixture } from '../../scripts/e2e/mixed-entry-fixture.mjs';

// Persist the old card under 052, then upgrade the SAME in-memory database.
export async function legacyField(t, {unconfirmed} = {}) {
  const f = await createMixedEntryFixture({ throughMigration: 52 });
  t.after(() => f.db.close());
  const rows = async (sql, args = []) => (await f.db.query(sql, args)).rows;
  const [{ id: cup }] = await rows(`insert into public.tournaments(name,slug,edition_year,status,starts_on,ends_on,created_by)
    values('Synthetic Cup','hereford-cup-2027',2027,'live','2027-03-18','2027-03-21',$1) returning id`,[f.admin]);
  for (const [i,p] of f.players.entries()) {
    await rows(`insert into public.tournament_memberships(tournament_id,user_id,team,role,status) values($1,$2,$3,'player','active')
      on conflict (tournament_id,user_id) do update set team=excluded.team,role='player',status='active'`, [cup,p.user_id,p.team]);
    await rows('update public.profiles set display_name=$2 where id=$1',[p.user_id,['First Blue','First White','Cup Organizer','Second White'][i]]);
    if (i !== unconfirmed) await f.as(f.admin,'select public.set_tournament_member_handicap($1,$2,$3)',[cup,p.user_id,[23.4,6.5,0,-1.5][i]]);
  }
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'admin')",[cup,f.bluePartner]);
  const fields = { tournament_id:cup, course_id:f.tee.course_id, name:'Original Singles', session:'Saturday', starts_at:'2027-03-20T13:00:00Z' };
  const nine = { segment_number:1, start_hole:1, end_hole:9, format:'singles', scoring_mode:'net', handicap_allowance:100,
    entry_mode:'individual_scores',point_value:1,players:f.players.slice(0,2) };
  const plan = async (segments=[nine], changes={}) => (await f.as(f.admin,'select public.save_match_plan_with_entry_modes($1,$2) as id',
    [JSON.stringify({...fields,...changes}),JSON.stringify(segments)]))[0].id;
  const id = await plan(), round = await f.openRound(f.blue,id,f.tee.id,1);
  await f.saveScores(f.blue,round,[{hole_number:1,gross_score:5}]);
  await f.as(f.admin,"select public.correct_hole_score($1,1,'Marker confirmed four strokes',4,false)",[round]);
  const migrationDir = new URL('../../supabase/migrations/', import.meta.url);
  const migrate = async (after, through) => {
    for (const file of (await readdir(migrationDir)).sort()) {
      const n = parseInt(file,10); if (n>after && n<=through) await f.db.exec(await readFile(new URL(file,migrationDir),'utf8'));
    }
  };
  const pendingSegments = async match => (await rows(`select id from public.match_segments where match_id=$1 and status in ('scheduled','live')
    and entry_mode='individual_scores' and format in ('singles','fourball') order by id`,[match])).map(s=>s.id);
  const expectedSetup = async (match,indexes,tee) => ({segments:await pendingSegments(match),indexes,tee:(await rows(`select
    jsonb_build_object('id',id,'name',name,'category',rating_category,'rating',rating,'slope',slope,'par',coalesce(rating_par,par)) choice
    from public.tees where id=$1`,[tee]))[0]?.choice});
  const finish = async ({actor=f.bluePartner,edition=cup,match=id,tee=f.tee.id,indexes={[f.white]:6.5},expected}={}) =>
    (await f.as(actor,'select public.finish_cup_legacy_round_setup($1,$2,$3,$4) as rounds',
      [edition,match,tee,JSON.stringify(expected??await expectedSetup(match,indexes,tee))]))[0].rounds;
  return {...f,rows,cup,id,round,fields,nine,plan,migrate,finish,pendingSegments,expectedSetup};
}
