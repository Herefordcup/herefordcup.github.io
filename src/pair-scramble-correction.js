import { el, button, field, sideName } from './pair-scramble-dom.js?v=pair-scramble-1';

export function editGross(card, score, trigger, locked, submit) {
  card.querySelector('[data-pair-edit-row]')?.remove();
  const row=el('tr',null,{'data-pair-edit-row':''}); const cell=el('td',null,{colspan:5});
  const form=el('form',null,{'data-pair-edit':score.id});
  const gross=el('input',null,{type:'number',inputmode:'numeric',min:1,max:15,step:1,required:'',name:'correctedGross'}); gross.value=score.gross;
  const reason=el('input',null,{type:'text',name:'reason',required:'',maxlength:500});
  const save=el('button','Save correction',{type:'submit'}); save.disabled=locked;
  const cancel=()=>{row.remove();trigger.focus();};
  form.append(el('strong',`${sideName(score.side)} · hole ${score.hole}`),field('Corrected team gross',gross),field('Reason for correction',reason),
    save,button('Cancel','cancel-correction',cancel));
  if(locked) form.append(el('p','Refresh cards before changing this score again.'));
  form.addEventListener('keydown',e=>{if(e.key==='Escape'){ e.preventDefault();cancel(); }});
  form.addEventListener('submit',e=>{e.preventDefault();if(!save.disabled && form.reportValidity()) submit(gross.valueAsNumber,reason.value.trim());});
  cell.append(form); row.append(cell); trigger.closest('tr').after(row); gross.focus();
}

export function historyPanel(ctx, matchId, wasOpen, authorize) {
  const panel=el('details',null,{'data-pair-history':matchId});
  const list=el('ol'); const status=el('p',null,{role:'status'}); const more=button('More corrections','more-history',load);
  const live=()=>panel.open && panel.isConnected && !ctx.signal?.aborted;
  panel.append(el('summary','Correction history'),list,status,more); more.hidden=true;
  let offset=0,loading=false,done=false,version=0;
  async function load() {
    if (!live() || loading || done || !(ctx.isVisible?.() ?? true)) return;
    const ticket=version; loading=true;more.disabled=true;status.textContent='Loading history…';
    try {
      if (!await authorize() || !live() || ticket!==version) return;
      const {data,error}=await ctx.client.from('pair_scramble_audit')
        .select('event_sequence,hole,side,old_gross,new_gross,changed_by_name,changed_at,reason,before_nine,after_nine')
        .eq('match_id',matchId).order('event_sequence',{ascending:false}).range(offset,offset+19);
      if(error) throw error;
      if(!live() || ticket!==version) return;
      for(const a of data) list.append(el('li',`${sideName(a.side)} hole ${a.hole}: ${a.old_gross} → ${a.new_gross}. ${a.reason} — ${a.changed_by_name}, ${new Date(a.changed_at).toLocaleString()}. Nine: ${a.before_nine.result_label} → ${a.after_nine.result_label}.`));
      offset+=data.length;done=data.length<20;more.hidden=done;status.textContent=offset ? '' : 'No corrections.';
    } catch(e) { if(live() && ticket===version) {status.textContent=`History unavailable: ${e.message}`;more.hidden=false;more.textContent='Retry history';} }
    finally { if(ticket===version) {loading=false;more.disabled=false;} }
  }
  panel.addEventListener('toggle',()=>{
    ++version; offset=0;loading=false;done=false;list.replaceChildren();status.textContent='';more.hidden=true;
    if(panel.open) void load(); // Never reopen cached organizer history under a stale role.
  });
  panel.open=wasOpen;
  return panel;
}
