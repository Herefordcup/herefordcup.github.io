import {assertDisposableSupabaseUrl} from '../../scripts/e2e/safety.mjs';
const uuid=value=>typeof value==='string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);

// Read-only observer: never forwards, retries or changes a browser request.
// Listen only to the fixture organizer's publish response; log no payloads.
export function observeFridayPublication(page,{apiOrigin,webOrigin,edition}) {
  if(assertDisposableSupabaseUrl(apiOrigin)!==apiOrigin || webOrigin!=='http://127.0.0.1:4173' || !uuid(edition)) throw Error('Friday publication needs its disposable origins.');
  const endpoint=apiOrigin+'/rest/v1/rpc/publish_friday_tee_sheet',checks=[];
  async function check(response,request) {
    const sender=new URL(request.frame().url()), {target_tournament_id,request_id}=request.postDataJSON();
    if(!response.ok() || sender.origin!==webOrigin || sender.pathname!=='/admin.html' || target_tournament_id!==edition || !uuid(request_id))return false;
    const result=await response.json(), groups=result?.sheet?.groups;
    return result?.tournament_id===edition && result.sheet?.id===request_id && Array.isArray(groups) && groups.length>0
      && groups.every(g=>uuid(g?.card_id)) && new Set(groups.map(g=>g.card_id)).size===groups.length;
  }
  function record(response) {
    if(response.url()!==endpoint)return;
    const request=response.request();if(request.method()==='POST')checks.push(check(response,request).catch(()=>false));
  }
  page.on('response',record);
  return {async verify(){if(checks.length!==1 || !await checks[0])throw Error('Friday publication did not return one verified receipt for the organizer’s confirmation.');},
    dispose:()=>page.off('response',record)};
}
