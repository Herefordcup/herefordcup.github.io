import { el, button, field, select } from './pair-scramble-dom.js?v=pair-scramble-1';
import { allowedCupTee, isCup2027 } from './cup-2027-rules.js?v=cup-rules-2027-1';

const eligible = tee => {
  const permutation = values => values.length === 18 && new Set(values).size === 18 && values.every(n => Number.isInteger(n) && n >= 1 && n <= 18);
  return ['M','U'].includes(tee.rating_category) && tee.rating != null && Number(tee.rating) >= 20 && Number(tee.rating) <= 90 &&
    Number(tee.slope) >= 55 && Number(tee.slope) <= 155 && Array.isArray(tee.holes) &&
    permutation(tee.holes.map(h => h?.hole_number)) && permutation(tee.holes.map(h => h?.stroke_index));
};

// Keep a stored identifier visible without offering it as a new choice.
function showSaved(control,id,label) {
  if (!id || [...control.options].some(o=>o.value===id)) return;
  const option=new Option(`Saved: ${label}`,id); option.disabled=true; control.add(option);
}

export function planForm(ctx, existing, save, cancel) {
  const cup=isCup2027(ctx.tournament);
  const form = el('form', null, { 'data-pair-plan':'', class:'panel pair-plan' });
  form.append(el('h3', existing ? 'Edit match setup' : 'New paired match'),
    el('p','Pick the four partners and one rated tee for everyone. Saving takes a snapshot of their indexes and the stroke sheet. The first submitted score locks setup.'));
  const name = el('input', null, {name:'matchName',required:'',maxlength:'100',placeholder:'e.g. No. 4 • 8:10 group'});
  name.value = existing?.name ?? '';
  form.append(field('Match name',name));
  const pickers = [];
  for (const [team,label,key] of [['cardinal','Blue','blue'],['silver','White','white']]) {
    const group = el('fieldset'); group.append(el('legend',`${label} pair`));
    const choices = ctx.players.filter(p => p.team===team && (!p.status || p.status==='active'));
    for (let i=0;i<2;i++) {
      const picker = select(`${key}${i+1}`,'Choose a partner');
      for (const p of choices) picker.add(new Option(p.name, p.id));
      picker.value = existing?.roster.filter(p => p.side===team)[i]?.user_id ?? '';
      pickers.push(picker); group.append(field(`${label} partner ${i+1}`,picker));
    }
    form.append(group);
  }
  function updatePartners() {
    for (const picker of pickers) for (const option of picker.options) {
      option.disabled = !!option.value && pickers.some(other => other !== picker && other.value===option.value);
    }
  }
  updatePartners(); pickers.forEach(p => p.addEventListener('change',updatePartners));

  const venues = ctx.courses.filter(c => c.active !== false);
  const course = select('course','Choose course'); venues.forEach(c => course.add(new Option(c.name,c.id)));
  const no4 = venues.filter(c => /^Pinehurst No\.\s*4$/i.test(c.name.trim()));
  if (cup && existing) showSaved(course,existing.course_id,existing.course_name || 'Unavailable course');
  course.value = existing ? existing.course_id ?? '' : (no4.length===1 ? no4[0].id : venues.length===1 ? venues[0].id : '');
  const tee = select('tee','Choose rated tee');
  const confirmed = el('input',null,{type:'checkbox',name:'teeConfirmed',required:''});
  const hint = el('p',null,{'aria-live':'polite'});
  form.append(field('Course',course),field('Shared rated tee',tee),hint,field('I confirm this tee for all four players.',confirmed));
  const cache = new Map(); let request=0, options=[], optionsCourse='';
  const permittedTee=()=>optionsCourse===course.value && options.some(t=>t.id===tee.value);
  function checkSelection() {
    if (!cup) return;
    const permitted=permittedTee();
    tee.setCustomValidity(permitted?'':'Choose an eligible tee for this course before confirming.');
    confirmed.disabled=!permitted;
    if (!permitted) confirmed.checked=false;
  }
  async function loadTees(restore = false) {
    const current = ++request; confirmed.checked=false; options=[]; optionsCourse='';
    tee.replaceChildren(new Option('Choose rated tee',''));
    const saved=existing && existing.course_id===course.value && (restore || cup);
    if (cup && saved) {showSaved(tee,existing.tee_id,existing.tee_name || 'Unavailable tee'); tee.value=existing.tee_id;}
    checkSelection();
    const c = venues.find(v => v.id===course.value);
    if (!c) { hint.textContent='Choose a course to see eligible tees.'; return; }
    let tees = cache.get(c.id) ?? c.tees;
    if (!Array.isArray(tees) || tees.some(t => t && !Object.hasOwn(t,'holes'))) {
      // Some existing Admin loaders omit hole geometry. Fetch only after opening setup and choosing this course.
      hint.textContent='Checking tee ratings and stroke indexes…';
      try {
        const {data,error} = await ctx.client.from('tees').select('id,course_id,name,rating_category,rating,slope,par,rating_par,holes(hole_number,stroke_index,par)').eq('course_id',c.id);
        if (error) throw error;
        if (ctx.signal?.aborted || current!==request) return;
        if (!Array.isArray(data)) throw Error('Invalid tee catalog');
        tees=data; cache.set(c.id,tees);
      } catch (e) {
        if (current===request && !ctx.signal?.aborted) hint.textContent=`Tee data unavailable: ${e.message}. Select the course again to retry.`;
        return;
      }
    }
    // Native pairs have no scheduled date: No. 4 identifies the Friday venue here.
    const whiteOnly=cup && no4.includes(c);
    options=tees.filter(t=>t && (t.course_id===undefined || t.course_id===c.id) && eligible(t) && allowedCupTee(ctx.tournament,t,{whiteOnly})).sort((a,b)=>a.name.localeCompare(b.name));
    const ambiguous=whiteOnly && options.length>1;
    if (ambiguous) options=[];
    optionsCourse=c.id;
    tee.replaceChildren(new Option('Choose rated tee',''));
    options.forEach(t => tee.add(new Option(`${t.name} · ${t.rating_category==='M' ? 'Men' : 'Unisex'} · ${t.rating} / ${t.slope}`,t.id)));
    if (saved) {
      if (cup) showSaved(tee,existing.tee_id,existing.tee_name || 'Unavailable tee');
      tee.value=existing.tee_id;
    } else {
      const whites=options.filter(t=>cup ? allowedCupTee(ctx.tournament,t,{whiteOnly:true}) : /^white(?: tees?)?$/i.test(t.name.trim()));
      tee.value=whites.length===1 ? whites[0].id : '';
    }
    if (ambiguous) hint.textContent='More than one eligible White tee is listed. Resolve the catalog before confirming.';
    else if (whiteOnly) hint.textContent=options.length ? 'Both pairs play the White tee at Pinehurst No. 4. Select and confirm that tee to save.' : 'Pinehurst No. 4 requires a rated White tee with 18 unique stroke indexes.';
    else if (cup) hint.textContent=options.length ? 'Select and confirm a non-Blue tee for both pairs.' : 'No eligible non-Blue tee with 18 unique stroke indexes is available.';
    else hint.textContent = !options.length ? 'No rated men’s or unisex tee with 18 unique stroke indexes is available.' :
        !tee.value ? 'No tee preselected. Choose and confirm the exact tee you will play.' : 'Verify the tee before confirming it.';
    checkSelection();
  }
  course.addEventListener('change',() => loadTees()); tee.addEventListener('change',() => {confirmed.checked=false;checkSelection();});
  void loadTees(true);
  const tie = select('tieRule',cup?null:'Choose how tied nines score');
  tie.add(new Option('Split: ½ point per side','split'));
  if (!cup) tie.add(new Option('No award: 0 points per side','no_award'));
  else if (existing?.tie_rule==='no_award') showSaved(tie,'no_award','No award (choose Split to update)');
  tie.value=existing ? existing.tie_rule ?? '' : cup ? 'split' : '';
  tie.disabled=cup && tie.value==='split';
  const checkTie=()=>tie.setCustomValidity(cup && tie.value!=='split'?'Choose Split to update this match.':'');
  tie.addEventListener('change',checkTie);checkTie();
  form.append(field('Tied nine (one point available per nine)',tie));
  const id = existing?.id ?? crypto.randomUUID(); // Stale/retried creates cannot manufacture another event.
  form.append(el('button','Save match',{type:'submit'}),button('Cancel','cancel-plan',cancel));
  form.addEventListener('submit',e => {
    e.preventDefault(); checkSelection();checkTie();
    if (!form.reportValidity() || cup && (!permittedTee() || !confirmed.checked || tie.value!=='split')) return;
    save({p_tournament_id:ctx.tournament.id,p_match_id:id,p_expected_version:existing?.plan_version ?? 0,
      p_name:name.value.trim(),p_blue:pickers.slice(0,2).map(p => p.value),p_white:pickers.slice(2).map(p => p.value),
      p_course_id:course.value,p_tee_id:tee.value,p_tie_rule:tie.value,p_tee_confirmed:confirmed.checked});
  });
  return form;
}
