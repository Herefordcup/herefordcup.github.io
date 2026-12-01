import assert from 'node:assert/strict';
import { createMixedEntryFixture } from '../../scripts/e2e/mixed-entry-fixture.mjs';
import { openMixedPage } from './cup-mixed-page.mjs';

// The original fixture serves the real offline portal and Admin. Add only the
// skills RPCs to its SDK transport; all awards, totals and permissions come from SQL.
const rpcArgs = {
  get_skills_contests: ['target_tournament_id'], get_competition_totals: ['target_tournament_id'],
  get_organizer_attention: ['target_tournament_id','page_number'],
  record_skills_outcome: ['target_tournament_id','contest_kind','target_event_id','expected_revision','podium_players','place_points'],
  reopen_skills_contest: ['target_tournament_id','target_event_id','expected_revision','change_reason'],
};

export async function skillsField(t) {
  const f = await createMixedEntryFixture(); t.after(() => f.db.close());
  const [{id:cup}] = await f.as(f.admin, `insert into public.tournaments(name,slug,edition_year,status,created_by)
    values ('Member refresh Cup','hereford-cup-2027',2027,'live',$1) returning id`, [f.admin]);
  for (const [user,team,name] of [[f.white,'silver','Avery Pine'],[f.blue,'cardinal','Cameron Birch'],[f.bluePartner,'cardinal','Jamie Ash']]) {
    await f.as(f.admin,"select public.set_tournament_membership_status($1,$2,'active','Fixture roster')",[cup,user]);
    await f.as(f.admin,'select public.set_tournament_member_team($1,$2,$3)',[cup,user,team]);
    await f.as(user,'update public.profiles set display_name=$2 where id=$1',[user,name]);
  }
  await f.as(f.admin,"select public.set_tournament_member_role($1,$2,'admin')",[cup,f.bluePartner]);
  const ledger = async () => ({
    totals:(await f.as(f.white,'select public.get_competition_totals($1) totals',[cup]))[0].totals,
    awards:await f.as(f.white, `select p.source_id,p.event_id,p.player_id,p.place,p.display_name,p.side,p.half_points,
      a.blue_points::float8 blue,a.white_points::float8 white from public.skills_places p
      join public.skills_cup_rows a using(tournament_id,source_id) where p.tournament_id=$1 order by p.place`,[cup]),
    events:await f.as(f.white,'select id,kind,state,revision from public.skills_contests where tournament_id=$1 order by kind',[cup]),
  });
  return {...f,cup,ledger};
}

export async function skillsPhone(t, browser, f, user, path='portal.html') {
  const phone = {actor:user,calls:[],writes:[],bootstraps:0};
  const transport = { async newPage(options) {
    const page = await browser.newPage(options), expose = page.exposeFunction.bind(page);
    page.exposeFunction = async (binding,original) => {
      if (binding==='testSession') return expose(binding,()=>({data:{session:{user:{id:phone.actor}}}}));
      if (binding==='testRows') return expose(binding,(q,one)=>{
        if (q.table==='profiles' && q.select==='*' && q.filters.id===user) phone.bootstraps++;
        return original(q,one);
      });
      if (binding!=='testRpc') return expose(binding,original);
      await expose('skillsPhoneRpc',async (name,args={}) => {
        const actor=phone.actor; phone.calls.push({name,args,actor});
        if (!Object.hasOwn(rpcArgs,name)) return original(name,args);
        if (!name.startsWith('get_')) phone.writes.push({name,args,actor});
        const keys=rpcArgs[name]; assert.deepEqual(Object.keys(args).sort(),[...keys].sort());
        try {
          await phone.beforeRead?.(name);
          const [{data}]=await f.as(actor,`select public.${name}(${keys.map((k,i)=>`${k}=>$${i+1}`).join(',')}) data`,keys.map(k=>args[k]));
          return await phone.reply?.(name,data) ?? {data};
        } catch (e) { return {error:{code:e.code,message:e.message}}; }
      });
      await page.addInitScript(()=>{
        window.pendingCupCalls=0;
        window.testRpc=async (...args)=>{
          ++window.pendingCupCalls;
          try { return await window.skillsPhoneRpc(...args); } finally { --window.pendingCupCalls; }
        };
      });
    };
    return page;
  }};
  phone.page=await openMixedPage(t,transport,f,user,path,phone.writes);
  phone.document=await phone.page.evaluateHandle(()=>document);
  return phone;
}
