import { kinds, roundName, sides, sideName } from './friday-tee-sheet-model.js?v=cup-rules-2027-1';

// Roster, catalog and readback strings are text, never markup.
export function el(tag,text,attrs={}) {
  const node=document.createElement(tag);
  if (text != null) node.textContent=text;
  for (const [k,v] of Object.entries(attrs)) node.setAttribute(k,v);
  return node;
}
export function button(text,action,click,primary=false) {
  const node=el('button',text,{type:'button',class:primary?'button button-primary':'button','data-friday-action':action});
  node.addEventListener('click',click); return node;
}
export function field(title,node) {
  const label=el('label',null,{class:'friday-field'}); label.append(el('span',title),node); return label;
}
export function rosters(field) {
  const section=el('section',null,{'aria-label':'Drafted Friday field'}), grid=el('div',null,{class:'friday-rosters'});
  for (const side of sides) {
    const group=el('div',null,{'data-friday-roster':side}), list=el('ul'), people=field.people.filter(p=>p.side===side);
    group.append(el('h4',`${sideName[side]} roster`),el('small',`${people.length} drafted`));
    for (const p of people) list.append(el('li',p.name));
    group.append(list); grid.append(group);
  }
  section.append(grid);
  if (field.unpicked.length) section.append(el('p',`Unpicked when the draft closed: ${field.unpicked.map(p=>p.name).join(', ')}. These golfers are not part of the Friday field.`,{class:'friday-note','data-friday-unpicked':''}));
  if (field.outside.length) section.append(el('p',`Active but outside this draft: ${field.outside.map(p=>p.name).join(', ')}. These golfers are not assigned Friday scorecards.`,{class:'friday-note'}));
  return section;
}
export function issueList(issues) {
  const list=el('ul'); for (const text of issues) list.append(el('li',text)); return list;
}

const clock=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'numeric',minute:'2-digit'});
const calendar=new Intl.DateTimeFormat('en-US',{timeZone:'UTC',weekday:'long',year:'numeric',month:'long',day:'numeric'});
export function previewRows(payload,courses) {
  return payload.groups.map(g=>{
    const settings=payload[g.kind], course=courses.find(c=>c.id===settings.course_id), tee=course.tees.find(t=>t.id===settings.tee_id);
    return {...g,course_name:course.name,tee_name:tee.name};
  });
}
// All groups from both rounds stay expanded. Only native card IDs appear on a published view.
export function sheetDocument({date,groups,texas,pairs,id:savedId},names) {
  const doc=el('section',null,savedId?{'data-friday-published':savedId}:{'data-friday-preview':''});
  const heading=el('h3',savedId?'Published Friday tee sheet':'Review Friday tee sheet',{tabindex:'-1'});
  doc.append(heading,el('p',`${calendar.format(new Date(`${date}T00:00:00Z`))} · Eastern time`),
    el('p',savedId?'These are the saved scorecards. Opening this sheet does not create another card.':'Check every time, player, course, tee and rule below. Nothing has been published.'));
  for (const kind of kinds) {
    const section=el('section',null,{class:'friday-read-round'});
    const rows=groups.filter(g=>g.kind===kind); // The reviewed payload and 047's native projection are already in tee-time order.
    section.append(el('h4',`${kind==='texas'?'Round 1':'Round 2'} · ${roundName[kind]}`),
      el('p',kind==='texas'?'18 holes · one Cup point per stroke under net par.':'Front and back nines · one Cup point available per nine.'));
    for (const g of rows) {
      const card=el('article',null,{'data-friday-row':kind}); if (savedId) card.dataset.fridayCard=g.card_id;
      card.append(el('h5',`${clock.format(new Date(g.starts_at))} ET`),el('p',`${g.course_name} · ${g.tee_name} tees`));
      for (const side of sides) if (g[side].length) card.append(el('p',`${sideName[side]}: ${g[side].map(id=>names.get(id)||'Name unavailable').join(' & ')}`));
      const rule=kind==='texas' ? `At least ${texas.required_tee_shots} selected drives per player.`
        : {split:'Tied nine: split, ½ point per side.',no_award:'Tied nine: no award, 0 points per side.'}[pairs.tie_rule];
      card.append(el('p',rule,{class:'friday-note'}));section.append(card);
    }
    doc.append(section);
  }
  return doc;
}
