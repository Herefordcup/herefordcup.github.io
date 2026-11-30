import { availableVenue, blankGroup, fridayTeeChoices, kinds, maxGroups, reviewSheet, roundName, sideName, sides, teeCatalogLoaded, tripDateIssue, venueName } from './friday-tee-sheet-model.js?v=cup-rules-2027-1';
import { button, el, field, issueList } from './friday-tee-sheet-view.js?v=cup-rules-2027-1';
import { isCup2027 } from './cup-2027-rules.js?v=cup-rules-2027-1';

function select(name,placeholder,options,value) {
  const node=el('select',null,{name});
  if (placeholder) node.add(new Option(placeholder,''));
  for (const [id,label] of options) node.add(new Option(label,id));
  node.value=value; return node;
}


// The editor owns only an in-memory layout. Review exports a detached RPC payload, never a write.
export function renderEditor({edit,roster,tournament,courses,round,setRound,active,loadTees,onReview,say}) {
  const cup=isCup2027(tournament);
  const root=el('section',null,{'data-friday-editor':''});
  const problems=el('details',null,{'data-friday-issues':''}), summary=el('summary'), issueBody=el('div');
  problems.append(summary,issueBody);
  const actions=el('div',null,{class:'friday-toolbar'}), panels=new Map(), nav=new Map();
  const dateChanges=[],addButtons=[];
  const ready=()=>root.isConnected && active();
  function update() {
    const result=reviewSheet(edit,roster,tournament,courses);
    summary.textContent=result.issues.length ? `Still to resolve (${result.issues.length})` : 'Both rounds are ready for review';
    issueBody.replaceChildren(result.issues.length ? issueList(result.issues) : el('p','Every drafted player has one tee time in each round.'));
    for (const add of addButtons) add.disabled=edit.groups.length>=maxGroups;
    return result;
  }
  const date=el('input',null,{type:'date',name:'friday-date'});
  date.value=edit.date; if (tournament.starts_on) date.min=tournament.starts_on; if (tournament.ends_on) date.max=tournament.ends_on;
  date.addEventListener('input',()=>{if (ready() && edit.date!==date.value) {edit.date=date.value;for (const sync of dateChanges) sync(true);update();}});
  root.append(field('Friday date',date),el('p','All tee times are Eastern (ET), even if your device is in another time zone.',{class:'friday-note'}),actions);
  function switchRound(k) {
    setRound(k);
    for (const key of kinds) {panels.get(key).hidden=key!==k; nav.get(key).setAttribute('aria-pressed',String(key===k));}
  }
  for (const kind of kinds) {
    const panel=el('section',null,{'data-friday-round':kind}), settings=edit[kind];
    const tab=button(`${kind==='texas'?'1':'2'} · ${roundName[kind]}`,`show-${kind}`,()=>{if (ready()) switchRound(kind);});
    actions.append(tab); nav.set(kind,tab); panels.set(kind,panel); root.append(panel);
    let venues=[];
    const config=el('div',null,{class:'friday-config'}), course=select('course','Choose a course',[],'');
    const tee=select('tee','Choose a rated tee',[],''), hint=el('p',null,{class:'friday-note','aria-live':'polite'});
    const confirm=el('input',null,{type:'checkbox',name:'confirmed'});
    function teeChoices() {
      const venue=venues.find(c=>c.id===settings.course_id), {options,issue}=fridayTeeChoices(venue,tournament);
      if (cup && !settings.tee_id && options.length===1) {settings.tee_id=options[0].id;settings.confirmed=false;}
      tee.replaceChildren(new Option(cup?'White tee required':'Choose a rated tee',''));
      for (const t of options) tee.add(new Option(`${t.name} · ${t.rating_category==='M'?'Men':'Unisex'} · ${t.rating} / ${t.slope}${!cup && /^white(?: tees?)?$/i.test(t.name.trim())?' · suggested':''}`,t.id));
      tee.value=settings.tee_id; tee.disabled=!options.length;
      if (!tee.value) settings.confirmed=false;
      confirm.disabled=!tee.value; confirm.checked=!!tee.value && settings.confirmed;
      hint.textContent=tripDateIssue(edit.date,tournament) || (!venues.length ? `${venueName[kind]} is not confirmed active and available for this Friday.` : !venue ? `Choose ${venueName[kind]} to see its eligible tees.` : issue || (cup ? 'Both Cup sides play the White tee. Confirm the course and tee for this round.' : 'Choose and confirm the shared tee; White is a suggestion, not a selection.'));
    }
    async function checkGeometry() {
      const id=settings.course_id, venue=venues.find(c=>c.id===id);
      if (!venue || teeCatalogLoaded(venue)) return;
      hint.textContent='Checking tee ratings and hole data…';
      // A retained but hidden editor still needs the completed read when the organizer returns.
      const sameChoice=()=>root.isConnected && settings.course_id===id;
      try { await loadTees(venue); if (sameChoice()) {teeChoices();update();} }
      catch { if (sameChoice()) hint.textContent='Tee data unavailable. Choose the course again to retry.'; }
    }
    function syncVenues(dateChanged=false) {
      venues=tripDateIssue(edit.date,tournament)?[]:courses.filter(c=>availableVenue(c,kind,edit.date));
      course.replaceChildren(new Option('Choose a course',''),...venues.map(c=>new Option(c.name,c.id)));
      if (!venues.some(c=>c.id===settings.course_id)) Object.assign(settings,{course_id:'',tee_id:'',confirmed:false});
      if (cup && !settings.course_id && venues.length===1) settings.course_id=venues[0].id;
      if (dateChanged) settings.confirmed=false;
      course.value=settings.course_id;course.disabled=!venues.length;teeChoices();
      if (cup) void checkGeometry();
    }
    dateChanges.push(syncVenues);
    course.addEventListener('change',()=>{
      if (!ready()) return;
      Object.assign(settings,{course_id:course.value,tee_id:'',confirmed:false}); teeChoices(); update(); void checkGeometry();
    });
    tee.addEventListener('change',()=>{if (ready()) {settings.tee_id=tee.value; settings.confirmed=false; teeChoices(); update();}});
    confirm.addEventListener('change',()=>{if (ready()) {settings.confirmed=confirm.checked && !!tee.value;update();}});
    syncVenues();
    config.append(field('Course',course),field('Shared rated tee',tee));
    if (kind==='texas') {
      const drives=el('input',null,{type:'number',name:'required_tee_shots',min:'0',max:'9',step:'1'}); drives.value=settings.required_tee_shots;
      drives.readOnly=cup;
      drives.addEventListener('input',()=>{if (ready()) {settings.required_tee_shots=drives.value;update();}});
      config.append(field(cup?'Minimum selected drives per player (more may be used)':'Minimum selected drives per player (0–9)',drives));
    } else {
      const options=[['split','Split: ½ point per side']]; if (!cup) options.push(['no_award','No award: 0 points per side']);
      const tie=select('tie_rule',cup?null:'Choose how tied nines score',options,settings.tie_rule);
      tie.disabled=cup;
      tie.addEventListener('change',()=>{if (ready()) {settings.tie_rule=tie.value; update();}});
      config.append(field('Tied nine (one point available per nine)',tie));
    }
    const check=field('I confirm this course and tee for the whole round.',confirm); check.classList.add('friday-check');
    const groupList=el('div',null,{class:'friday-group-list'}), addBar=el('div',null,{class:'friday-toolbar'});
    panel.append(el('h3',roundName[kind]),el('p',kind==='texas'?'Pinehurst No. 3 · before noon ET. One Blue or White squad per tee time, 18 holes for points under net par.':'Pinehurst No. 4 · noon or later ET. Two Blue partners play two White partners for one point per nine.'),config,hint,check,groupList,addBar);
    const local=()=>edit.groups.filter(g=>g.kind===kind);
    function drawGroups(focusIndex,selector) {
      const rows=local(); groupList.replaceChildren();
      for (const [index,g] of rows.entries()) {
        const box=el('fieldset',null,{'data-friday-group':kind,'data-friday-index':index+1});
        const team=g.blue.length ? 'blue' : 'white', label=kind==='texas'?`${sideName[team]} squad ${index+1}`:`2v2 match ${index+1}`;
        box.append(el('legend',label));
        const tools=el('div',null,{class:'friday-toolbar'}), fields=el('div',null,{class:'friday-config'});
        const time=el('input',null,{type:'time',name:'time',step:'60',min:kind==='texas'?'00:00':'12:00',max:kind==='texas'?'11:59':'23:59'}); time.value=g.time;
        time.addEventListener('input',()=>{if (ready()) {g.time=time.value;update();}}); fields.append(field('Tee time (ET)',time));
        if (kind==='texas') {
          const size=select('size',null,[['2','2 players'],['4','4 players']],String(g[team].length));
          size.addEventListener('change',()=>{
            if (!ready()) return;
            if (size.value==='2' && g[team].slice(2).some(Boolean)) {size.value='4';say('Move or clear the last two players before reducing this squad.');return;}
            g[team]=size.value==='4'?[...g[team],'',''].slice(0,4):g[team].slice(0,2); drawGroups(index,'[name=size]'); update();
          }); fields.append(field('Squad size',size));
        }
        const pickers=el('div',null,{class:'friday-slots'});
        for (const side of sides) for (const [i,id] of g[side].entries()) {
          const choices=roster.people.filter(p=>p.side===side).map(p=>{
            const previous=rows.findIndex(row=>row[side].includes(p.id));
            return [p.id,`${p.name}${p.id!==id && previous>=0 ? ` · move from group ${previous+1}`:''}`];
          });
          const slot=select(`${side}-${i+1}`,'Choose a player',choices,id);
          slot.dataset.fridaySlot=`${side}-${i+1}`;
          slot.addEventListener('change',()=>{
            if (!ready()) return;
            const next=slot.value, p=roster.people.find(p=>p.id===next && p.side===side);
            if (next && !p) {slot.value=id; say(`Choose a drafted ${sideName[side]} player.`);return;}
            if (next) for (const other of rows) for (const [pos,old] of other[side].entries()) if (old===next) other[side][pos]='';
            g[side][i]=next; drawGroups(index,`[data-friday-slot="${side}-${i+1}"]`); update();
            say(next?`${p.name} assigned to ${label}.`:`${label}: player slot cleared.`);
          }); pickers.append(field(`${sideName[side]} player ${i+1}`,slot));
        }
        for (const [delta,name] of [[-1,'previous'],[1,'next']]) {
          const move=button(`Move lineup to ${name} slot`,`move-${name}`,()=>{
            if (!ready() || !rows[index+delta]) return;
            const other=rows[index+delta], a=edit.groups.indexOf(g), b=edit.groups.indexOf(other);
            [g.time,other.time]=[other.time,g.time]; [edit.groups[a],edit.groups[b]]=[other,g];
            drawGroups(index+delta,'[name=time]'); update(); say(`Lineup moved to slot ${index+delta+1}. Tee times stayed in place.`);
          }); move.disabled=!rows[index+delta];tools.append(move);
        }
        const remove=button(`Remove ${kind==='texas'?'squad':'match'}`,'remove-group',()=>{
          if (!ready() || !edit.groups.includes(g)) return;
          edit.groups.splice(edit.groups.indexOf(g),1);drawGroups(Math.min(index,rows.length-2),'[name=time]');update();say(`${label} removed from this draft layout.`);
        });
        tools.append(remove); box.append(fields,pickers,tools); groupList.append(box);
      }
      if (selector) (groupList.children[focusIndex]?.querySelector(selector) || addBar.querySelector('button'))?.focus();
    }
    for (const side of kind==='texas'?sides:['pairs']) addBar.append(button(kind==='texas'?`Add ${sideName[side]} squad`:'Add 2v2 match',`add-${side}`,()=>{
      if (!ready() || edit.groups.length>=maxGroups) return;
      edit.groups.push(blankGroup(kind,side)); drawGroups(local().length-1,'[name=time]'); update();
    }));
    addButtons.push(...addBar.querySelectorAll('button'));
    drawGroups();
  }
  switchRound(round); update();
  root.append(problems,button('Review entire tee sheet','review',()=>{
    if (!ready()) return;
    const {payload}=update();
    if (!payload) {problems.open=true;summary.focus();say('Resolve the listed items before reviewing.');return;}
    onReview(payload);
  },true)); return root;
}
