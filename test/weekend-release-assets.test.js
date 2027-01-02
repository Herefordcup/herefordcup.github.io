import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const source=p=>readFile(new URL('../'+p,import.meta.url),'utf8');
const key='weekend-flow-1';
const rules='cup-rules-2027-1';
const play='cup-play-1';
const skills='skills-result-1';
const draftKey='draft-handoff-1';
test('approved weekend controls cannot be served through a stale Admin or Portal import chain',async()=>{
  const [admin,portal,hub,adminJs,portalJs]=await Promise.all(['admin.html','portal.html','src/competition-hub.js','src/admin.js','src/portal.js'].map(source));
  for(const [html,file] of [[admin,'admin'],[portal,'portal']]){
    const entryKey = 'cup-weekend-2';
    assert.ok(html.includes(`src="src/${file}.js?v=${entryKey}"`),`${file} entrypoint`);
    assert.ok(html.includes(`href="draft-board.css?v=${key}"`),`${file} draft board`);
  }
  assert.ok(admin.includes('admin-workspaces.js?v=cup-weekend-2'));
  assert.ok(admin.includes('admin-workspaces.css?v=cup-weekend-2'));
  for(const file of ['friday-tee-sheet.css','organizer-attention.css'])assert.ok(admin.includes(`${file}?v=${key}`),file);
  for(const file of ['captain-draft','pair-scramble','skills-contests','friday-tee-sheet','organizer-attention']){
    const release=file==='skills-contests' ? skills : file==='pair-scramble' ? play : file==='captain-draft' ? draftKey : file==='organizer-attention' ? key : rules;
    assert.ok(hub.includes(`import('./${file}.js?v=${release}')`),file);
    assert.ok((await source(`src/${file}.js`)).includes('function mount('),`real mount in ${file}`);
  }
  for(const js of [adminJs,portalJs])assert.ok(js.includes(`'./competition-hub.js?v=${draftKey}'`));
  assert.ok(adminJs.includes(`'./weekend-admin-target.js?v=${skills}'`));
  for(const js of [adminJs,portalJs,hub])assert.ok(js.includes(`'./profile-handicap.js?v=${key}'`));
  assert.ok(portal.includes(`href="weekend-next.css?v=${key}"`));
  assert.ok(portalJs.includes("'./weekend-next.js?v=cup-rosters-1'"));
  assert.ok(portalJs.includes(`'./weekend-next-cards.js?v=${play}'`));
  const friday=await source('src/friday-tee-sheet.js');
  for(const name of ['model','editor','readback','view'])assert.ok(friday.includes(`'./friday-tee-sheet-${name}.js?v=${rules}'`));
});