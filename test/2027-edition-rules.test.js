import test from 'node:test';
import assert from 'node:assert/strict';
import { createMixedEntryFixture } from '../scripts/e2e/mixed-entry-fixture.mjs';
import { isCup2027, allowedCupTee, isCupFriday } from '../src/cup-2027-rules.js';

const cup = { slug:'hereford-cup-2027', edition_year:2027 };
const other = { slug:'practice-2027', edition_year:2027 };

test('only the canonical Pinehurst Cup uses event-specific tees, not a same-year practice or standalone round', () => {
  assert.ok(isCup2027(cup));
  for(const t of [null,other,{...cup,slug:'HEREFORD-CUP-2027'},{...cup,edition_year:2028},{edition_year:2027}]) assert.equal(isCup2027(t),false);
  for(const name of ['Blue','Blue Tees','White / Blue','blue-gold']) {
    assert.equal(allowedCupTee(cup,{name}),false,name);
    assert.ok(allowedCupTee(other,{name}));assert.ok(allowedCupTee(null,{name}));
  }
  for(const name of ['White','WHITE TEES',' white tee ']) assert.ok(allowedCupTee(cup,{name},{whiteOnly:true}),name);
  for(const name of ['Red','Gold','White/Gold','White  Tees','White\tTee','Bluegrass','']) assert.equal(allowedCupTee(cup,{name},{whiteOnly:true}),false,name);
  assert.ok(allowedCupTee(cup,{name:'Gold'}));assert.ok(allowedCupTee(cup,{name:'Bluegrass'}));
  assert.equal(allowedCupTee(cup,{}),false);assert.equal(allowedCupTee(cup,null),false);
  for(const value of ['2027-03-19','2027-03-19T08:12','2027-03-19T04:00:00Z','2027-03-20T03:59:59Z','2027-03-19T00:00:00-04:00']) assert.equal(isCupFriday(value),true,value);
  for(const value of [null,'','unknown','2027-03-19T99:60','2027-03-19T03:59:59Z','2027-03-20T04:00:00Z','2028-03-19']) assert.equal(isCupFriday(value),false,value);
});

test('the database checks both the exact tournament slug and year without changing scores or table access', async t => {
  const f=await createMixedEntryFixture({throughMigration:49});t.after(()=>f.db.close());
  const fn=await f.db.query("select to_regprocedure('public.is_hereford_cup_2027(uuid)')::text as name");
  assert.ok(fn.rows[0].name,'the database needs an exact edition predicate');
  async function check(expected) {
    const r=await f.db.query('select public.is_hereford_cup_2027($1) as yes',[f.tournament]);assert.equal(r.rows[0].yes,expected);
  }
  await f.db.query('update public.tournaments set edition_year=2027 where id=$1',[f.tournament]);await check(false);
  await f.db.query("update public.tournaments set slug='hereford-cup-2027' where id=$1",[f.tournament]);await check(true);
  await f.db.query('update public.tournaments set edition_year=2028 where id=$1',[f.tournament]);await check(false);
  const acl=(await f.db.query("select prosecdef as definer,provolatile,has_function_privilege('anon',oid,'execute') as anon from pg_proc where oid='public.is_hereford_cup_2027(uuid)'::regprocedure")).rows[0];
  assert.deepEqual(acl,{definer:false,provolatile:'s',anon:false});
  assert.equal((await f.db.query('select count(*)::int as n from public.match_segments')).rows[0].n,0);
});
