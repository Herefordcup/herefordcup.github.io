import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { selectActiveTournament } from '../../src/member.js';

// No server or network. Serve the real pages/modules and translate just their SDK
// transport into queries against the migrated in-memory database as the fixture actor.
const origin = 'http://127.0.0.1';
const sdk = `export const createClient=()=>({auth:{getSession:window.testSession},rpc:window.testRpc,
  from(table){const q={table,filters:{}};return {select(s,o){q.select=s;q.options=o;return this},eq(k,v){q.filters[k]=v;return this},
  in(k,v){q.filters[k]=v;return this},contains(){return this},order(){return this},limit(){return this},range(){return this},abortSignal(){return this},
  insert(rows){q.insert=rows;return this},single(){return window.testRows(q,true)},maybeSingle(){return window.testRows(q,true)},
  then(ok,no){return window.testRows(q,false).then(ok,no)}}}});`;
const argsByRPC = {
  get_notification_preferences:['target_tournament_id'],
  save_email_notification_preferences:['target_tournament_id','target_reminders_enabled','target_schedule_updates_enabled','target_new_member_admin_enabled','target_draft_pick_email_enabled'],
  request_tournament_membership:[], get_captain_draft:['target_tournament_id'], get_friday_tee_sheet:['target_tournament_id'],
  is_tournament_admin:['target_tournament_id'], get_competition_totals:['target_tournament_id'],
  save_match_plan_with_entry_modes:['match_payload','segment_payload'], save_cup_side_match_plan:['match_payload','segment_payload','p_tee_id'],
  finish_cup_legacy_round_setup:['p_tournament_id','p_match_id','p_tee_id','p_expected_setup'],
  get_cup_side_card:['p_tournament_id','p_match_id'], submit_match_hole_outcome:['target_segment_id','target_hole_number','target_winner'],
  finish_cup_side_nine:['p_tournament_id','p_match_id','p_segment_id','p_tee_id','p_revision'],
  complete_match_if_ready:['target_match_id'], submit_cup_side_hole:['p_tournament_id','p_match_id','p_segment_id','p_tee_id','p_hole','p_scores'],
};
const matchesSQL = `select m.*,jsonb_build_object('name',c.name) courses,null::jsonb texas_scramble_squads,
  coalesce((select jsonb_agg(to_jsonb(p)||jsonb_build_object('profiles',jsonb_build_object('display_name',f.display_name)))
    from public.match_players p join public.profiles f on f.id=p.user_id where p.match_id=m.id),'[]') match_players,
  coalesce((select jsonb_agg(to_jsonb(s)||jsonb_build_object('match_segment_players',
    (select jsonb_agg(to_jsonb(p)||jsonb_build_object('profiles',jsonb_build_object('display_name',f.display_name)) order by p.playing_order)
     from public.match_segment_players p join public.profiles f on f.id=p.user_id where p.segment_id=s.id),
    'match_hole_outcomes',coalesce((select jsonb_agg(o order by o.hole_number) from public.match_hole_outcomes o where o.segment_id=s.id),'[]'))
    order by s.segment_number) from public.match_segments s where s.match_id=m.id),'[]') match_segments,
  coalesce((select jsonb_agg(to_jsonb(r)||jsonb_build_object('scores',coalesce((select jsonb_agg(h order by h.hole_number)
    from public.scores h where h.round_id=r.id),'[]'))) from public.rounds r where r.match_id=m.id),'[]') rounds
  from public.matches m left join public.courses c on c.id=m.course_id where m.tournament_id=$1`;

// Serve the requested PostgREST result columns, never a precomputed total or a
// scorecard. Both portal fixtures use this adapter with the real actor's SQL role.
export async function resultProjection(read,fields,filters,options) {
  assert.ok(filters.tournament_id && Object.keys(filters).every(k=>['tournament_id','id'].includes(k)));
  const projection=/^([\w,]+),match_segments\(([\w,]+)\)$/.exec(fields.replace(/\s/g,''));assert.ok(projection);
  const [top,child]=projection.slice(1).map(s=>s.split(','));
  assert.ok(top.every(k=>['id','tournament_id','cup_tee_id','status','course_id','name','format','starts_at','cup_texas_started'].includes(k)));
  assert.ok(child.every(k=>['id','match_id','status','differential','holes_played','point_value','start_hole','end_hole','format','scoring_mode','handicap_allowance','match_stroke_cap'].includes(k)));
  const data=await read(`select ${top.map(k=>`m.${k}`).join(',')},coalesce((select jsonb_agg(jsonb_build_object(${child.map(k=>`'${k}',s.${k}`).join(',')}))
    from public.match_segments s where s.match_id=m.id),'[]') match_segments from public.matches m
    where m.tournament_id=$1 and ($2::uuid[] is null or m.id=any($2)) order by m.starts_at`,[filters.tournament_id,filters.id?[filters.id].flat():null]);
  return {data,count:options?.count==='exact'?data.length:null};
}

export async function openMixedPage(t, browser, f, user, path, writes) {
  const page = await browser.newPage({serviceWorkers:'block', viewport:{width:375,height:690}, timezoneId:'America/New_York'});
  t.after(() => page.close()); await page.context().setOffline(true); page.setDefaultTimeout(5000);
  const errors=[]; page.on('pageerror', e => errors.push(e.message)); t.after(() => assert.deepEqual(errors, []));
  const read=(sql,vals=[])=>f.as(user,sql,vals);
  const tournaments=await read('select * from public.tournaments where id=any($1::uuid[])',[ [f.cup,f.tournament] ]);
  const memberships=await read(`select m.*,to_jsonb(p) profiles,to_jsonb(t) tournaments from public.tournament_memberships m
    join public.profiles p on p.id=m.user_id join public.tournaments t on t.id=m.tournament_id where t.id=any($1::uuid[])`,[[f.cup,f.tournament]]);
  const profiles=await read('select * from public.profiles where id=$1',[user]);
  const [course]=await read('select * from public.courses where id=$1',[f.tee.course_id]);
  const tees=await read(`select t.*,(select jsonb_agg(h order by h.hole_number) from public.holes h where h.tee_id=t.id) holes
    from public.tees t where course_id=$1`,[course.id]);
  await page.exposeFunction('testSession',()=>({data:{session:{user:{id:user}}}}));
  await page.exposeFunction('testRpc',async(name,args={})=>{
    assert.ok(Object.hasOwn(argsByRPC,name),`Unexpected RPC ${name}`);
    const keys=argsByRPC[name];assert.deepEqual(Object.keys(args).sort(),[...keys].sort());
    const values=keys.map(k=>typeof args[k]==='object' && args[k]!==null ? JSON.stringify(args[k]) : args[k]);
    if (/^(?:save_|finish_|submit_)/.test(name)) writes.push({name,user,args});
    try { return {data:(await read(`select public.${name}(${values.map((_,i)=>`$${i+1}`).join(',')}) result`,values))[0].result}; }
    catch (e) { return {error:{code:e.code,message:e.message}}; }
  });
  await page.exposeFunction('testRows',async(q,one)=>{
    if(q.table==='matches' && !q.select.includes('*') && q.select.includes('match_segments(')) return resultProjection(read,q.select,q.filters,q.options);
    if(q.table==='official_round_statistics') {
      assert.ok(q.select==='*' && !Object.hasOwn(q,'insert'),'expected a read-only statistics query');
      const tournament=selectActiveTournament(memberships.filter(m=>m.user_id===user));
      assert.ok(tournament?.id,'statistics require an active tournament');
      assert.deepEqual(q.filters,{tournament_id:tournament.id});
      return {data:await read('select * from public.official_round_statistics where tournament_id=$1',[q.filters.tournament_id])};
    }
    if(q.insert) {
      assert.equal(q.table,'scores','no automatic round creation'); writes.push({name:'scores',user,rows:q.insert});
      await read(`insert into public.scores(user_id,round_id,hole_number,gross_score) select user_id,round_id,hole_number,gross_score
        from jsonb_to_recordset($1) h(user_id uuid,round_id uuid,hole_number int,gross_score int)`,[JSON.stringify(q.insert)]);
      return {data:null};
    }
    const common={profiles,tournament_memberships:memberships,tournaments,tees,courses:[{...course,tees}]};
    let rows=common[q.table] ?? [];
    if (['matches','match_segments','match_players','match_hole_outcomes','rounds'].includes(q.table)) {
      const matches=await read(matchesSQL,[q.filters.tournament_id ?? q.filters['matches.tournament_id'] ?? f.cup]);
      const segments=matches.flatMap(m=>m.match_segments);
      if(q.table==='matches') rows=matches;
      if(q.table==='match_segments') rows=segments;
      if(q.table==='match_hole_outcomes') rows=segments.flatMap(s=>s.match_hole_outcomes);
      if(q.table==='rounds') rows=matches.flatMap(m=>m.rounds);
      if(q.table==='match_players') {
        assert.equal(q.filters.user_id,user);
        rows=matches.flatMap(m=>{
          const player=m.match_players.find(p=>p.user_id===user);if(!player)return [];
          const own=m.rounds.filter(r=>r.user_id===user);
          m.match_handicaps=m.rounds.map(({user_id,match_id,tee_id,course_handicap})=>({user_id,match_id,tee_id,course_handicap}));
          m.rounds=q.filters['matches.rounds.user_id']===user ? own : m.rounds;
          if(q.select.includes('match_hole_outcomes(count)')) {
            for(const r of m.rounds) r.scores=[{count:r.scores.length}];
            for(const s of m.match_segments) s.match_hole_outcomes=[{count:s.match_hole_outcomes.length}];
          }
          return [{...player,matches:m}];
        });
      }
    }
    rows=rows.filter(r=>Object.entries(q.filters).every(([k,v])=>k.includes('.') || (Array.isArray(v)?v.includes(r[k]):r[k]===v)));
    return {data:one?rows[0]??null:rows};
  });
  await page.route('**/*',async r=>{
    const u=new URL(r.request().url());if(u.origin!==origin || r.request().method()!=='GET')return r.abort();
    const js=body=>r.fulfill({contentType:'text/javascript',body});
    if(u.pathname==='/sdk.js')return js(sdk);
    if(u.pathname==='/src/config.js')return js("export const hasSupabaseConfig=()=>true,SUPABASE_URL=location.origin,SUPABASE_PUBLISHABLE_KEY='local';");
    if(!/^\/(?:(?:admin|portal)\.html|[\w-]+\.css|src\/[\w-]+\.js|assets\/icon\.svg)$/.test(u.pathname))return r.abort();
    let body=await readFile(new URL('../..'+u.pathname,import.meta.url),'utf8');
    if(u.pathname.endsWith('.html'))body=body.replace('</head>','<script type="importmap">{"imports":{"https://esm.sh/@supabase/supabase-js@2":"/sdk.js"}}</script></head>');
    return r.fulfill({contentType:{html:'text/html',css:'text/css',js:'text/javascript',svg:'image/svg+xml'}[u.pathname.split('.').at(-1)],body});
  });
  await page.goto(origin+'/'+path);await page.locator(path.startsWith('admin')?'#adminContent':'#dashboardView').waitFor();return page;
}
