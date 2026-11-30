import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
const api='http://127.0.0.1:54321',web='http://127.0.0.1:4173',edition=randomUUID(),request=randomUUID(),card=randomUUID();
const receipt={tournament_id:edition,sheet:{id:request,groups:[{card_id:card}]}};
async function probe(t,records) {
  const {observeFridayPublication}=await import('../e2e/helpers/friday-publication-receipt.mjs').catch(()=>({}));
  assert.equal(typeof observeFridayPublication,'function','the acceptance check must observe, not issue, publication requests');
  const page=new EventEmitter(),observer=observeFridayPublication(page,{apiOrigin:api,webOrigin:web,edition});
  t.after(()=>{observer.dispose();assert.equal(page.listenerCount('response'),0);});
  for(const {body=receipt,id=request,origin=web,ok=true,method='POST',endpoint='publish_friday_tee_sheet'} of records) {
    page.emit('response',{url:()=>api+'/rest/v1/rpc/'+endpoint,ok:()=>ok,json:async()=>body,request:()=>({method:()=>method,frame:()=>({url:()=>origin+'/admin.html'}),postDataJSON:()=>({target_tournament_id:edition,request_id:id})})});
  }
  return observer.verify();
}
test('standalone receipt verification observes exactly one reviewed confirmation and ignores ordinary nearby reads', async t=>{
  await probe(t,[{method:'OPTIONS'},{endpoint:'get_friday_tee_sheet'},{}]);
});
test('a missing or duplicate confirmation, unsuccessful response, or different sheet never passes the browser gate',async t=>{
  for(const rows of [[],[{},{}],[{ok:false}],[{id:randomUUID()}],[{origin:'https://example.invalid'}],[{body:{...receipt,tournament_id:randomUUID()}}],[{body:{tournament_id:edition,sheet:{id:request,groups:[]}}}]])
    await assert.rejects(probe(t,rows),/Friday publication/);
});
