// Standalone authenticated workspace. The database, not this leaderboard, settles the Cup.
import { isCup2027 } from './cup-2027-rules.js?v=cup-rules-2027-1';

const kinds = { long_drive: 'Long Drive', cradle: 'The Cradle' };
const stages = { qualifying: 'Qualifying', elimination: 'Elimination / knockout', final: 'Final', tiebreak: 'Tie-break / chip-off' };
const places = ['1st', '2nd', '3rd'];
const side = value => ({ cardinal: 'Blue', silver: 'White' })[value] || 'Unassigned';
const hasMark = e => e.best_yards != null || e.qualifying_strokes != null;
let instance = 0;
const css = `
.skills-contests{max-width:48rem;min-width:0;color:inherit;overflow-wrap:anywhere;line-height:1.45}
.skills-contests *{box-sizing:border-box;min-width:0}.skills-contests [hidden]{display:none!important}
.skills-contests h2,.skills-contests h3,.skills-contests h4,.skills-contests p{margin:.35rem 0 .65rem}
.skills-contests .sk-rail,.skills-contests .sk-grid{display:grid;gap:.45rem .8rem;align-items:end}
.skills-contests .sk-rail{grid-template-columns:minmax(0,1fr) auto}.skills-contests .sk-grid{grid-template-columns:repeat(auto-fit,minmax(min(13rem,100%),1fr))}
.skills-contests label{display:grid;gap:.2rem;font:inherit;font-weight:600}.skills-contests input,.skills-contests select,.skills-contests textarea{display:block;width:100%;margin:0;background:#fff;color:#252525;border:1px solid #899197;border-radius:4px;padding:.45rem;font:inherit}
.skills-contests textarea{resize:vertical}.skills-contests :is(select,input,textarea,button,summary){min-height:44px}
.skills-contests button{border:1px solid #750014;border-radius:4px;padding:.4rem .8rem;background:#fff;color:#750014;font:inherit;font-weight:650;cursor:pointer;max-width:100%;white-space:normal}
.skills-contests button[type=submit]{background:#750014;color:#fff}.skills-contests button:disabled{opacity:.55;cursor:default}
.skills-contests :focus-visible{outline:2px solid currentColor;outline-offset:2px}.skills-contests details{border-top:1px solid #c8cdd0}
.skills-contests summary{padding:.65rem .15rem;cursor:pointer;font-weight:650;line-height:1.5}.skills-contests form{display:grid;gap:.6rem;padding:.25rem .15rem .8rem}
.skills-contests .sk-actions{display:flex;flex-wrap:wrap;gap:.5rem}.skills-contests .sk-list{max-height:17rem;overflow:auto;list-style:none;padding:0;margin:0 0 .5rem}
.skills-contests .sk-list li{padding:.4rem .1rem;border-bottom:1px solid #e3e5e6}.skills-contests .sk-list small{display:block}.skills-contests [role=status]{min-height:1.5em}
.skills-contests [data-skills=official]{border-inline-start:3px solid #750014;padding-inline-start:.65rem}
.skills-contests .sk-place{display:grid;grid-template-columns:minmax(0,1fr) minmax(5rem,7rem);gap:.5rem;align-items:end}
.skills-contests .sk-place:has(>label[hidden]){grid-template-columns:minmax(0,1fr)}.skills-contests .sk-place+.sk-place{margin-top:.45rem}
`;
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function pick(name, choices) {
  const control = el('select'); control.name = name;
  for (const [value, label] of choices) { const opt = el('option', label); opt.value = value; control.append(opt); }
  return control;
}
function input(name, type = 'text') { const n = el('input'); n.name = name; n.type = type; return n; }
function note(name) { const n = el('textarea'); n.name = name; n.rows = 2; n.maxLength = 500; return n; }
function label(text, node) { const n = el('label'); n.append(el('span', text), node); return n; }
function button(text, type = 'button') { const b = el('button', text); b.type = type; return b; }
function grid(...nodes) { const n = el('div', null, 'sk-grid'); n.append(...nodes); return n; }
function details(title, child, open = false) { const n = el('details'); n.open = open; n.append(el('summary', title), child); return n; }
function show(control, visible) { control.parentElement.hidden = !visible; control.disabled = !visible; }
function parseDrives(text, stage) {
  if (!text.trim()) return null;
  const tokens = text.split(',').map(s => s.trim());
  if (stage !== 'tiebreak' && tokens.length > 3) throw new Error('Record no more than three attempts per qualifying or knockout round. A miss counts as an attempt.');
  if (tokens.length > 32 || tokens.some(s => !/^x$/i.test(s) && (!/^\d+(?:\.\d{1,2})?$/.test(s) || +s <= 0 || +s > 9999.99))) {
    throw new Error('Separate attempts with commas. Enter positive yards (up to two decimals) or X for a miss; no empty attempts.');
  }
  return tokens.map(s => /^x$/i.test(s) ? null : Number(s));
}

function board(event) {
  const box = el('section'); box.dataset.skills = 'board';
  box.append(el('h4', 'Recorded results'));
  if (!event.entries.length) box.append(el('p', 'No results entered yet.'));
  for (const [stage, title] of Object.entries(stages)) {
    const rows = event.entries.filter(e => e.stage === stage);
    if (!rows.length) continue;
    const list = el('ul', null, 'sk-list');
    const mark = e => e.best_yards ?? e.qualifying_strokes;
    let lastMark, rank;
    rows.forEach((row, i) => {
      const value = mark(row), li = el('li');
      if (value !== lastMark) rank = i + 1;
      lastMark = value;
      const tied = value != null && (value === mark(rows[i - 1] || {}) || value === mark(rows[i + 1] || {}));
      const prefix = stage === 'qualifying' && value != null ? `${tied ? 'T' : ''}${rank} · ` : '';
      const score = row.best_yards != null ? `${row.best_yards} yd` : row.qualifying_strokes != null ? `${row.qualifying_strokes} strokes`
        : row.drive_attempts ? (stage === 'qualifying' ? 'No qualifying distance' : 'No valid distance') : '';
      li.append(el('strong', `${prefix}${row.display_name}${score ? ` — ${score}` : ''}`));
      if (row.drive_attempts) li.append(el('small', `Attempts (yd): ${row.drive_attempts.map(v => v ?? 'miss').join(', ')}`));
      if (row.result_note) li.append(el('small', row.result_note));
      list.append(li);
    });
    const hint = stage === 'qualifying' ? event.kind === 'long_drive' ? ' · longest first' : ' · seven holes, lowest first' : '';
    box.append(details(`${title}${hint} (${rows.length})`, list, stage === 'qualifying' && event.state === 'running'));
  }
  return box;
}
const placeText = p => `${places[p.place-1]} · ${p.display_name} · ${side(p.side)} · ${p.points} Cup ${p.points===1?'point':'points'}`;
function official(event, outcome) {
  const box = el('section'); box.dataset.skills = 'official';
  const closed=event.state==='closed_no_points';
  box.append(outcome ? el('h3',closed ? 'Closed without an award' : 'Confirmed result') : el('h4',closed ? 'Ended without a podium' : 'Confirmed podium'));
  box.append(el('p', event.counts_for_cup ? 'Counts toward the Cup.' : 'Does not count toward the Cup.'));
  if (event.podium.length) {
    const list = el('ol', null, 'sk-list');
    for (const p of event.podium) list.append(el('li',placeText(p)));
    box.append(list);
  }
  if (event.decision_note) box.append(el('p', `Decision: ${event.decision_note}`));
  return box;
}

const assigned = p => p && ['cardinal','silver'].includes(p.team);
const validPoints = n => Number.isFinite(n) && n >= 0 && n <= 1000 && Number.isInteger(n * 2);

function outcomeForm(form, roster, event, draft, remember, submit) {
  const eligible=new Map(roster.filter(assigned).map(p=>[p.id,p.team]));
  const choices=[['','Choose a golfer'], ...roster.map(p=>[p.id,`${p.name} · ${side(p.team)}`])];
  const rows=['Winner','2nd place','3rd place'].map((title,i)=>{
    const player=pick(`place_${i+1}`,choices), points=input(`points_${i+1}`,'number'), row=el('div',null,'sk-place');
    player.required=i===0; points.min='0'; points.max='1000'; points.step='0.5'; points.required=true; points.inputMode='decimal';
    const amount=label('Points',points); points.setAttribute('aria-label',`${title} points`);
    row.append(label(title,player),amount); return {row,player,points};
  });
  const extraRows=el('div'), extra=details('Add 2nd or 3rd place',extraRows); extraRows.append(rows[1].row,rows[2].row);
  const save=button('Save result','submit'); save.disabled=!eligible.size;
  if (!eligible.size) form.append(el('p','No active golfers have an assigned team. Assign a team, then refresh results.'));
  form.append(rows[0].row,extra,save);
  function sync() {
    // A changed winner may now occupy a folded-away place. Never reveal or send it twice.
    const seen=new Set();
    rows.forEach(({player,points},i)=>{
      if (seen.has(player.value) || (i===2 && !rows[1].player.value)) {player.value=''; points.value='';}
      if (player.value) seen.add(player.value);
    });
    rows.forEach(({player,points,row},i)=>{
      const visible=i===0 || extra.open && (i===1 || Boolean(rows[1].player.value));
      row.hidden=!visible; player.disabled=!visible; show(points,visible && Boolean(player.value));
      for (const opt of player.options) opt.disabled=Boolean(opt.value) && (!eligible.has(opt.value)
        || rows.some((r,j)=>i!==j && (j===0 || extra.open) && r.player.value===opt.value));
    });
    extra.firstChild.textContent=extra.open ? 'Additional places (close for winner only)' : 'Add 2nd or 3rd place';
  }
  rows.forEach(({player,points},i)=>{
    player.onchange=()=>{
      if (!player.value) {points.value=''; if (i===1) {rows[2].player.value=''; rows[2].points.value='';}}
      else if (!points.value) points.value=i===0 ? '1' : '0.5';
      sync();
    };
  });
  const previous=event?.previous_decision, withdrawn=previous?.state==='confirmed' ? previous.podium : [];
  if (withdrawn?.length) form.prepend(el('p',`Previous result (withdrawn): ${withdrawn.map(placeText).join('; ')}.${previous.decision_note ? ` ${previous.decision_note}` : ''}`));
  extra.open=draft?.extra ?? (withdrawn?.length>1);
  (draft?.places || withdrawn || []).forEach((p,i)=>{
    if (!rows[i] || p.place!==i+1 || !eligible.has(p.player_id) || eligible.get(p.player_id)!==p.side || (i===2 && !rows[1].player.value)) return;
    rows[i].player.value=p.player_id; rows[i].points.value=String(p.points);
  });
  function rememberEdits() {
    if (!form.isConnected) return;
    form.dataset.routeEdited='true';
    remember({extra:extra.open, places:rows.map(({player,points},i)=>({place:i+1,player_id:player.value,side:eligible.get(player.value),points:points.value}))});
  }
  let wasOpen=extra.open;
  extra.ontoggle=()=>{
    sync();
    if (extra.open!==wasOpen && (form.dataset.routeEdited==='true' || rows[1].player.value)) rememberEdits();
    wasOpen=extra.open;
  };
  form.addEventListener('input',rememberEdits); form.addEventListener('change',rememberEdits); sync();
  if (draft) rememberEdits(); // Forget invalidated roster choices; a later refresh must not resurrect them.
  form.onsubmit=e=>{e.preventDefault(); submit(()=>{
    const ids=[], amounts=[];
    for (const [i,{player,points}] of rows.entries()) {
      if (i>0 && (!extra.open || !player.value)) continue;
      if (ids.length!==i || ids.includes(player.value) || !eligible.has(player.value)) throw new Error('Choose distinct golfers with assigned teams, in place order.');
      if (!validPoints(points.valueAsNumber)) throw new Error('Enter 0–1000 points in half-point steps for each selected place.');
      ids.push(player.value); amounts.push(points.valueAsNumber);
    }
    return {podium_players:ids,place_points:amounts};
  },eligible);};
}

function matchesOutcome(saved, receipt, event, fields, sides) {
  return receipt?.event_id && receipt.event_id===saved.id && Number.isSafeInteger(receipt.revision) && receipt.revision>0
    && saved.revision===receipt.revision && (!event || (saved.id===event.id && saved.revision===event.revision+1))
    && saved.state==='confirmed' && saved.counts_for_cup===true && saved.podium.length===fields.podium_players.length
    && saved.podium.every((p,i)=>p.place===i+1 && p.player_id===fields.podium_players[i] && p.points===fields.place_points[i] && p.side===sides[i]);
}

function validDecision(event, decision) {
  const {state,podium,counts_for_cup:counted}=decision;
  if (!Array.isArray(podium)) return false;
  if (state==='running') return counted===null && !podium.length;
  if (state==='closed_no_points') return counted===false && !podium.length;
  return state==='confirmed' && typeof counted==='boolean' && podium.length>=1 && podium.length<=3
    && new Set(podium.map(p=>p?.player_id)).size===podium.length
    && podium.every((p,i)=>p && p.event_id===event.id && p.tournament_id===event.tournament_id && p.place===i+1
      && typeof p.player_id==='string' && p.player_id && typeof p.display_name==='string' && p.display_name.trim()
      && (['cardinal','silver'].includes(p.side) || (!counted && p.side===null)) && validPoints(p.points));
}

function entryForm(form, event, roster, submit) {
  const stage = pick('stage', Object.entries(stages)), entrant = pick('entrant', []);
  const drives = input('drive_attempts'); drives.placeholder = 'X, 242.5, 251'; drives.maxLength = 350;
  const strokes = input('qualifying_strokes', 'number'); strokes.min = '7'; strokes.max = '999'; strokes.step = '1';
  const result = note('result_note'), reason = note('change_reason');
  const save = button('Save entry', 'submit'), remove = button('Remove this entry');
  const drive = event.kind === 'long_drive', help = el('p');
  const buttons = el('div', null, 'sk-actions'); buttons.append(save, remove);
  form.append(grid(label('Stage', stage), label('Entrant', entrant)), help, label('Drive attempts (yards)', drives), label('Seven-hole stroke total', strokes),
    label('Stage result / tie-break note', result), label('Correction reason (organizers only)', reason), buttons);
  const existing = () => event.entries.find(e => e.player_id === entrant.value && e.stage === stage.value);
  function updateFields() {
    const saved = existing(), qualifying = stage.value === 'qualifying';
    show(drives, drive); drives.required = drive && qualifying; drives.value = saved?.drive_attempts?.map(v => v ?? 'X').join(', ') ?? '';
    show(strokes, !drive && qualifying); strokes.required = !drive && qualifying; strokes.value = saved?.qualifying_strokes ?? '';
    result.required = !drive && !qualifying; result.value = saved?.result_note ?? '';
    show(reason, Boolean(saved)); reason.value = ''; reason.required = Boolean(saved); remove.hidden = !saved;
    save.disabled = !roster.some(p => p.id === entrant.value);
    help.textContent = drive ? 'Use X for each attempt without a valid distance. Leave unknown results unentered.'
      : qualifying ? 'Record the gross total for the seven qualifying holes, not a nine-hole score.' : 'Record the actual elimination, final or chip-off outcome.';
  }
  function updatePlayers() {
    const current = entrant.value, available = roster.filter(p => stage.value === 'qualifying' || event.entries.some(e => e.player_id === p.id && e.stage === 'qualifying' && hasMark(e)));
    const candidates = available.map(p => [p.id, `${p.name} · ${side(p.team)}`]);
    for (const e of event.entries.filter(e => e.stage === stage.value && !available.some(p => p.id === e.player_id))) candidates.push([e.player_id, `${e.display_name} · recorded entry only`]);
    entrant.replaceChildren(...pick('unused', [['','Choose entrant'], ...candidates]).children); entrant.required = true;
    if (candidates.some(([id]) => id === current)) entrant.value = current;
    updateFields();
  }
  stage.onchange = updatePlayers; entrant.onchange = updateFields; updatePlayers();
  const ids = () => ({target_player_id: entrant.value, target_stage: stage.value});
  form.onsubmit = e => { e.preventDefault(); submit('save_skills_entry', () => {
    if (!roster.some(p => p.id === entrant.value)) throw new Error('Choose an active entrant.');
    const attempts = drive ? parseDrives(drives.value, stage.value) : null;
    if (drive && !attempts && (stage.value === 'qualifying' || !result.value.trim())) throw new Error('Enter attempts or a later-stage result.');
    return {...ids(), drive_attempts: attempts, qualifying_strokes: strokes.disabled ? null : strokes.valueAsNumber,
      result_note: result.value.trim() || null, change_reason: existing() ? reason.value.trim() : null};
  }, 'Entry saved.'); };
  remove.onclick = () => { if (!existing()) return; submit('remove_skills_entry', () => {
    if (!reason.value.trim()) throw new Error('Enter a reason to remove this recorded entry.');
    return {...ids(), change_reason: reason.value.trim()};
  }, 'Entry removed.'); };
}

function awardSettings(form, kind, fixed, onTreatmentChange) {
  if (fixed) {
    form.append(el('p','This podium counts toward the 2027 Cup once confirmed. Fixed awards for each finisher’s team: 1st: 1 point, 2nd: 0.5, 3rd: 0.5.'));
    return { counted: () => true, readPoints: () => [1, 0.5, 0.5] };
  }
  const cup = pick('cup_choice', [['','Choose whether it counts'], ['count','Counts toward the Cup'], ['no_count','Does not count · 0 / 0 / 0']]);
  const presets = kind === 'cradle' ? ['1.5/1/0.5','1/0.5/0.5'] : ['1/0.5/0.5'];
  const preset = pick('point_preset', [['','Choose an allocation'], ...presets.map(v=>[v, v.replaceAll('/',' / ')]), ['custom','Custom points']]);
  const points = places.map((_,i) => {const n = input(`points_${i+1}`,'number'); n.min='0'; n.max='1000'; n.step='0.5'; n.required=true; return n;});
  cup.required=true;
  form.append(grid(label('Cup treatment',cup),label('Points choice (1st / 2nd / 3rd)',preset)),grid(...points.map((p,i) => label(`${places[i]} points`,p))));
  const counted = () => cup.value==='count';
  function setPoints() {
    show(preset,counted()); preset.required=counted();
    const values=cup.value==='no_count' ? ['0','0','0'] : presets.includes(preset.value) ? preset.value.split('/') : ['','',''];
    points.forEach((n,i)=>{n.value=values[i]; n.readOnly=!(counted() && preset.value==='custom');});
  }
  cup.onchange=()=>{preset.value=''; setPoints(); onTreatmentChange();}; preset.onchange=setPoints; setPoints();
  return {
    counted,
    readPoints() {
      const values=points.map(p=>p.valueAsNumber);
      if (!cup.value || (counted() && !preset.value) || values.some(v=>!Number.isFinite(v) || v<0 || v>1000 || !Number.isInteger(2*v))) throw new Error('Choose three explicit nonnegative half-point amounts.');
      return values;
    },
    restore(previous) {
      cup.value=previous.counts_for_cup ? 'count' : 'no_count';
      const allocation=previous.podium.map(p=>p.points).join('/');
      preset.value=previous.counts_for_cup ? (presets.includes(allocation) ? allocation : 'custom') : '';
      setPoints(); previous.podium.forEach((p,i)=>{points[i].value=String(p.points);});
    },
  };
}

function podiumForm(form, event, roster, submit, readTeams, fixed) {
  const qualified = new Set(event.entries.filter(e => e.stage === 'qualifying' && hasMark(e)).map(e => e.player_id));
  const entrants = rows => rows.filter(p => qualified.has(p.id) && (p.status === undefined || p.status === 'active'));
  let eligible = entrants(roster);
  const choices = () => [['','Choose entrant'], ...eligible.map(p => [p.id,`${p.name} · ${side(p.team)}`])];
  const players = places.map((_,i) => pick(`place_${i+1}`, choices()));
  const reason = note('decision_note'); reason.required=true;
  const confirm = button('Confirm podium','submit'), teamStatus = el('span'), retry = button('Retry team check');
  teamStatus.setAttribute('aria-live','polite'); retry.hidden=true;
  const box = form.parentElement;
  let request=0, checking=false, verified=false;
  form.append(el('p','Select the actual finishers after qualifying and elimination play. Nothing here is chosen from the leaderboard.'),
    grid(...players.map((p,i) => label(`${places[i]} place`,p))));
  const awards=awardSettings(form,event.kind,fixed,()=>{invalidateTeams(); void checkTeams();});
  form.append(label('Placing / tie-break decision (visible to members)',reason),teamStatus,retry,confirm);
  const assigned = id => eligible.some(p => p.id===id && ['cardinal','silver'].includes(p.team));
  function restrictPlayers() {
    const counted=awards.counted();
    confirm.disabled=counted && !verified;
    for (const p of players) {
      p.required = true; p.disabled=confirm.disabled;
      if (counted && verified && !assigned(p.value)) p.value='';
      for(const opt of p.options) opt.disabled = Boolean(opt.value) && (players.some(other=>other!==p && opt.value===other.value)
        || (counted && (!verified || !assigned(opt.value))));
    }
  }
  function invalidateTeams() {
    ++request; checking=false; verified=false; retry.hidden=true; teamStatus.textContent=''; restrictPlayers();
  }
  async function checkTeams() {
    if (verified || checking || !awards.counted() || !box.open || !form.isConnected) return;
    const current=++request;
    checking=true; verified=false; restrictPlayers(); retry.hidden=true; teamStatus.textContent='Checking current teams…';
    try {
      const rows=await readTeams();
      if (current!==request || !box.open || !form.isConnected) return;
      eligible=entrants(rows);
      // Only replace the choices. Keep still-eligible places, points and the decision as they are now.
      for (const p of players) {
        const selected=p.value;
        p.replaceChildren(...pick('unused',choices()).children);
        p.value=assigned(selected) ? selected : '';
      }
      verified=true; teamStatus.textContent='';
    } catch {
      if (current!==request || !form.isConnected) return;
      teamStatus.textContent='Current teams could not be verified. Your decision has been kept.'; retry.hidden=false;
    } finally { if (current===request) { checking=false; restrictPlayers(); } }
  }
  box.addEventListener('toggle',()=>{ if (box.open) void checkTeams(); else invalidateTeams(); });
  retry.onclick=checkTeams;
  for(const p of players) p.onchange=restrictPlayers; restrictPlayers();
  const previous=event.previous_decision;
  if(previous?.state==='confirmed' && previous.podium?.length===3) {
    const use=button(fixed ? 'Use previous finishers for review' : 'Use previous podium for review');
    const summary=previous.podium.map(p=>`${places[p.place-1]}: ${p.display_name} (${p.points})`).join(' · ');
    form.prepend(el('p',`Withdrawn decision: ${summary}. ${previous.decision_note}`),use);
    use.onclick=()=>{
      awards.restore?.(previous);
      previous.podium.forEach((p,i)=>{players[i].value=eligible.some(x=>x.id===p.player_id) ? p.player_id : '';});
      invalidateTeams(); void checkTeams(); reason.value=''; reason.focus();
    };
  }

  form.onsubmit=e=>{e.preventDefault(); submit('confirm_skills_podium',()=>{
    const ids=players.map(p=>p.value), counted=awards.counted();
    if (counted && !verified) throw new Error('Check current teams before confirming the podium.');
    const values=awards.readPoints();
    if(new Set(ids).size!==3 || ids.some(id=>!eligible.some(p=>p.id===id) || (counted && !assigned(id)))) throw new Error('Choose three distinct eligible entrants.');
    if(!reason.value.trim()) throw new Error('Explain the placings and any tie-break decision.');
    return {podium_players:ids, counts_for_cup:counted, place_points:values, decision_note:reason.value.trim()};
  },'Podium confirmed.');};
}

// Verify submitted facts only at the exact acknowledged revision. If another
// organizer has already advanced it, show that newer authoritative sheet instead.
function matchesWrite(name, saved, fields) {
  if (name==='save_skills_entry' || name==='remove_skills_entry') {
    const entry=saved.entries.find(e=>e.player_id===fields.target_player_id && e.stage===fields.target_stage);
    if(name==='remove_skills_entry') return !entry;
    return entry && entry.qualifying_strokes===fields.qualifying_strokes && entry.result_note===fields.result_note
      && JSON.stringify(entry.drive_attempts)===JSON.stringify(fields.drive_attempts);
  }
  if(name==='reopen_skills_contest') return saved.state==='running' && saved.counts_for_cup===null && !saved.podium.length;
  if(name==='end_skills_without_points') return saved.state==='closed_no_points' && saved.counts_for_cup===false && !saved.podium.length && saved.decision_note===fields.decision_note;
  if(name==='confirm_skills_podium') return saved.state==='confirmed' && saved.counts_for_cup===fields.counts_for_cup && saved.decision_note===fields.decision_note
    && saved.podium.length===3 && saved.podium.every((p,i)=>p.place===i+1 && p.player_id===fields.podium_players[i] && p.points===fields.place_points[i]);
  return false;
}

function matchesReceipt(name, saved, result, event, fields, sides, exact) {
  if (!saved) return false;
  if (name==='record_skills_outcome') return matchesOutcome(saved,result,event,fields,sides);
  if (!event) return saved.id===result; // The legacy Start RPC returns an event ID, not a revision.
  if (saved.id!==event.id || result!==event.revision+1) return false;
  if (saved.revision!==result) return !exact && saved.revision>result;
  if (exact && name==='reopen_skills_contest') {
    const prior=saved.previous_decision;
    if (!prior || prior.state!==event.state || prior.counts_for_cup!==event.counts_for_cup || prior.decision_note!==event.decision_note
      || prior.podium.length!==event.podium.length || !prior.podium.every((p,i)=>['place','player_id','side','display_name','points'].every(k=>p[k]===event.podium[i][k]))) return false;
  }
  return matchesWrite(name,saved,fields);
}

class InvalidSkillsSheet extends Error {}

// Mount in an empty workspace, not inside another form. Return only after the
// first scoped snapshot (or a visible error); aborted/replaced mounts cannot write.
export async function mount(container, ctx) {
  if (ctx.signal?.aborted) return;
  const id=ctx.tournament?.id, fixed=isCup2027(ctx.tournament), group=`skills-tools-${++instance}`;
  const {userId,mode}=ctx;
  const outcomeEnabled=data=>fixed && data?.outcome_entry===true;
  const shell=el('section',null,'skills-contests'), body=el('div'), content=el('div'), status=el('p');
  const refresh=button('Refresh results'), choose=pick('contest_kind',Object.entries(kinds)), rail=el('div',null,'sk-rail');
  rail.append(label('Contest',choose),refresh); status.setAttribute('role','status'); status.tabIndex=-1;
  const heading=el('h2','Saturday skills contests');
  shell.append(el('style',css),heading,rail,status,body); body.append(content); container.replaceChildren(shell);
  const owned=()=>container.contains(shell) && !ctx.signal?.aborted;
  const sameScope=()=>ctx.userId===userId && ctx.mode===mode && ctx.tournament?.id===id && isCup2027(ctx.tournament)===fixed;
  const visible=()=>owned() && sameScope() && container.isConnected && (ctx.isVisible?.() ?? true);
  ctx.signal?.addEventListener('abort',()=>{if(container.contains(shell)) shell.remove();},{once:true});
  let sheet, recovery, busy=false, stale=false, openTask='', renderedKind='';
  const drafts=new Map(); // Only this mount: never persist private golfer choices across accounts or editions.
  const editable=()=>ctx.mode==='admin' && sheet?.editable===true && Boolean(ctx.userId) && !['complete','archived'].includes(ctx.tournament?.status);
  const roster=()=> (ctx.players || []).filter(p=>p.id && (p.status===undefined || p.status==='active'));
  async function readPodiumTeams() {
    const current=()=>visible() && editable() && !stale && ctx.tournament?.id===id;
    if (!current()) throw new Error('Roster unavailable');
    const players=await ctx.refreshPlayers(); // The hub binds this read to the mounted tournament.
    if (!current()) throw new Error('Tournament changed');
    return players;
  }
  function leftWorkspace(message) {
    if(visible()) return false;
    if(owned()){stale=true; content.replaceChildren(); status.textContent=message;}
    return true;
  }
  function gate() {
    refresh.disabled=busy; choose.disabled=busy || stale; body.inert=busy || stale; shell.setAttribute('aria-busy',String(busy));
    if (recovery && stale && !busy) refresh.dataset.skillsRecovery=recovery.event.id;
    else delete refresh.dataset.skillsRecovery;
  }
  async function rpc(name,args) {
    let request=ctx.client.rpc(name,{target_tournament_id:id,...args});
    if(name==='get_skills_contests' && ctx.signal && request.abortSignal) request=request.abortSignal(ctx.signal);
    const reply=await request;
    if (reply.error) {
      const bookmark=recovery?.bookmark || ctx.skillsBookmark?.();
      if (bookmark?.denied(reply,name)) throw new InvalidSkillsSheet(reply.error.message);
      throw reply.error;
    }
    return reply.data;
  }
  async function read() {
    if(!id || !ctx.userId) throw new Error('Sign in to this tournament to view skills contests.');
    const data=await rpc('get_skills_contests',{});
    if(!data || data.tournament_id!==id || !Array.isArray(data.contests) || data.contests.some(e=>e?.tournament_id!==id || !Object.hasOwn(kinds,e.kind)
      || !Number.isSafeInteger(e.revision) || !Array.isArray(e.entries) || !Array.isArray(e.podium) || [...e.entries,...e.podium].some(p=>!p || p.event_id!==e.id || p.tournament_id!==id))) {
      throw new InvalidSkillsSheet('The saved tournament results could not be verified.');
    }
    if (outcomeEnabled(data) && (new Set(data.contests.map(e=>e.kind)).size!==data.contests.length
      || new Set(data.contests.map(e=>e.id)).size!==data.contests.length
      || data.contests.some(e=>typeof e.id!=='string' || !e.id || e.revision<1 || !validDecision(e,e)
        || (e.previous_decision && !validDecision(e,e.previous_decision))))) {
      throw new InvalidSkillsSheet('The contest or its recorded places could not be verified.');
    }
    return data;
  }
  async function verifyBookmark(bookmark,data) {
    const prior=recovery?.event || sheet?.contests.find(e=>e.kind===bookmark.contest);
    if ((recovery || outcomeEnabled(sheet)) && !outcomeEnabled(data)) throw new InvalidSkillsSheet('That linked contest is no longer available.');
    let event;
    try { event=await bookmark.verify(data,prior?.id); }
    catch { throw new InvalidSkillsSheet('The linked contest or organizer access could not be verified.'); }
    // A committed write or stale-revision refusal must have advanced. With no
    // acknowledgement the request might never have arrived: a fresh read of
    // the very same state/revision permits review, not an automatic resubmit.
    if (recovery && (event.revision<prior.revision || (event.revision===prior.revision && (recovery.mustAdvance || event.state!==prior.state)))) {
      throw new Error('The updated result is not visible yet. Refresh results before editing.');
    }
    return event;
  }
  async function reload(manual=false) {
    if(busy || !visible()) return;
    busy=true; gate(); status.textContent='Loading results…';
    try {
      const bookmark=ctx.skillsBookmark?.() || recovery?.bookmark;
      const [data,players]=await Promise.all([read(),manual && ctx.mode==='admin' && ctx.refreshPlayers ? ctx.refreshPlayers() : null]);
      const verified=bookmark && await verifyBookmark(bookmark,data); // Recheck the actor after both reads.
      if(leftWorkspace('Refresh results to load this workspace.')) return;
      if(players) ctx.players=players;
      const unchanged=recovery && verified?.revision===recovery.event.revision, recovered=Boolean(recovery); recovery=null;
      sheet=data; stale=false;
      const target=container.dataset.flowContest;
      if (target!==undefined) {
        const event=sheet.contests.find(e=>e.kind===target);
        if (ctx.mode!=='admin' || container.dataset.flowEdition!==id || !sheet.editable || !event) {
          stale=true;content.replaceChildren();status.textContent='That contest is no longer available here. Refresh results or return to the checklist.';return;
        }
        choose.value=target;openTask=event.state==='running' ? 'podium' : '';
        delete container.dataset.flowContest;delete container.dataset.flowEdition;
      }
      render(); status.textContent=unchanged ? 'The stored result is unchanged. Review it before saving again.' : recovered ? 'Latest contest result loaded.' : '';
    }
    catch(e) {if(owned()){
      if (e instanceof InvalidSkillsSheet) recovery=null;
      stale=true; sheet=null; content.replaceChildren(); status.textContent=`Results unavailable. ${e.message || 'Refresh to retry.'}`;
    }}
    finally {busy=false; if(owned()) gate();}
  }
  async function mutate(origin,event,name,makeArgs,message,displayedTeams) {
    if(!visible() || busy || stale || !editable() || !content.contains(origin) || choose.value!==renderedKind) return;
    let fields;
    try {fields=makeArgs();} catch(e){status.textContent=e.message; return;}
    const kind=renderedKind, outcome=name==='record_skills_outcome', exact=outcomeEnabled(sheet);
    const sides=outcome ? fields.podium_players.map(id=>displayedTeams.get(id)) : null;
    busy=true; gate(); status.textContent='Saving…';
    let sent=false, committed=false;
    try {
      if (outcome) {
        // Compare with the teams the organizer actually saw, not labels from a later roster.
        const players=ctx.refreshPlayers ? await ctx.refreshPlayers() : ctx.players;
        if (leftWorkspace('No result was sent. Refresh results before editing.')) return;
        if (!editable() || choose.value!==kind || !content.contains(origin)) throw new Error('The active result changed. No result was sent.');
        if (!Array.isArray(players)) throw new Error('The active roster could not be checked. No result was sent.');
        ctx.players=players;
        const teams=new Map(roster().filter(assigned).map(p=>[p.id,p.team]));
        if (fields.podium_players.some((id,i)=>teams.get(id)!==sides[i])) {
          render(); status.textContent='Teams or active golfers changed. Review your selections before saving.'; status.focus({preventScroll:true}); return;
        }
      }
      const target=outcome ? {contest_kind:kind,target_event_id:event?.id ?? null,expected_revision:event?.revision ?? null}
        : event ? {target_event_id:event.id,expected_revision:event.revision} : {};
      sent=true;
      const result=await rpc(name,{...target,...fields}); committed=true;
      const leftMessage=exact ? 'Result not verified. Refresh results before editing.' : 'Saved. Refresh results before editing.';
      if(leftWorkspace(leftMessage)) return;
      const data=await read(), bookmark=ctx.skillsBookmark?.();
      if (bookmark) await verifyBookmark(bookmark,data);
      if(leftWorkspace(leftMessage)) return;
      const saved=data.contests.find(e=>e.kind===kind);
      if (choose.value!==kind || (exact && !outcomeEnabled(data)) || !matchesReceipt(name,saved,result,event,fields,sides,exact)) throw new Error('Saved facts were not visible.');
      if (exact) {drafts.delete(kind); openTask='';}
      sheet=data; stale=false; render(); status.textContent=message+(!outcome && event && saved.revision>result ? ' A newer revision is shown.' : ''); status.focus({preventScroll:true});
    } catch(e) {
      if(!owned()) return;
      // A connection failure can arrive after COMMIT. Never offer a blind repeat.
      const refused=/^[0-9A-Z]{5}$/.test(e.code || '');
      stale=exact || committed || !refused || /revision changed|read-only|access required|reopen this contest/i.test(e.message || '');
      // Only a previously verified bookmarked record can offer this read-only recovery.
      // An unavailable target or denied role must not acquire it just because its form is gone.
      const bookmark=ctx.skillsBookmark?.();
      if (exact && sent && event && bookmark?.edition===id && bookmark.contest===kind && !(e instanceof InvalidSkillsSheet)
        && (committed || !refused || /revision changed|reopen this contest/i.test(e.message || ''))) recovery={event,bookmark,mustAdvance:committed || refused};
      if(stale) content.replaceChildren();
      let issue=e.message || 'Save outcome unknown.';
      if (committed) issue=exact ? 'Result not verified.' : 'Saved, but readback failed.';
      else if (exact && sent && !refused) issue='The result may have been saved.';
      status.textContent=stale ? `${issue} Refresh results before editing.` : issue;
      if (stale && visible()) status.focus({preventScroll:true});
    } finally {busy=false; if(owned()) gate();}
  }
  function render() {
    content.replaceChildren();
    const oldKind=choose.value, outcome=outcomeEnabled(sheet);
    if (!outcome || !editable()) drafts.clear();
    heading.textContent=outcome ? 'Skills results' : 'Saturday skills contests';
    const options=Object.entries(kinds).filter(([k])=>editable() || sheet.contests.some(e=>e.kind===k));
    choose.replaceChildren(...pick('unused',options).children); choose.parentElement.hidden=!options.length;
    if (outcome) for (const opt of choose.options) if (!sheet.contests.some(e=>e.kind===opt.value)) opt.dataset.skillsUnrecorded='true';
    if (options.length) choose.value=options.some(([k])=>k===oldKind) ? oldKind : options[0][0];
    if(!options.length){content.append(el('p',outcome ? 'No skills results have been recorded yet.' : 'No Saturday skills contests have started.')); return;}
    const kind=renderedKind=choose.value, event=sheet.contests.find(e=>e.kind===kind);
    content.dataset.skillsEdition=id;
    content.dataset.skillsKind=kind;
    content.dataset.skillsEvent=event?.id || '';
    content.dataset.skillsRevision=event ? String(event.revision) : '';
    const key=`${event?.id ?? ''}:${event?.revision ?? ''}`;
    if (drafts.has(kind) && drafts.get(kind).key!==key) {
      drafts.delete(kind); content.append(el('p','This contest changed. Your earlier draft was not applied.'));
    }
    if (outcome && editable() && (!event || event.state==='running')) {
      const f=el('form'); f.dataset.skills='outcome'; f.setAttribute('aria-label',`${kinds[kind]} result`); content.append(f);
      // Only a confirmed Discard resets this form; ordinary picker changes keep per-contest drafts.
      f.addEventListener('reset',()=>drafts.delete(kind));
      outcomeForm(f,roster(),event,drafts.get(kind),edits=>drafts.set(kind,{key,...edits}),
        (args,teams)=>mutate(f,event,'record_skills_outcome',args,'Result saved.',teams));
    }
    if (!outcome) content.append(el('h3',kinds[kind]), el('p',kind==='long_drive'
      ? 'Three qualifying drives per player. The top 10 seed the knockout bracket; the top 5 reach the final. Each knockout round allows three drives. Record the results before confirming places.'
      : 'Seven qualifying holes of the twelve, lowest total first. The top 6 advance to elimination; use a chip-off to break ties. Record the outcome before confirming places.'));
    if(!event) {
      if (outcome) return;
      content.append(el('p',fixed && kind==='long_drive'
        ? 'Long Drive is optional. If there is no time to play, leave it unstarted. It earns no Cup points and does not hold up tournament completion.'
        : 'Not started. No Cup points or completion requirement.'));
      if(editable()){const start=button(`Start ${kinds[kind]}`); content.append(start); start.onclick=()=>mutate(start,null,'start_skills_contest',()=>({contest_kind:kind}),'Contest started.');}
      return;
    }
    if(event.state==='running') {
      if (!outcome || !editable()) content.append(el('p',outcome ? 'No result recorded yet.' : 'In progress. Recorded results are provisional; no Cup points are awarded.'));
    } else content.append(official(event,outcome));
    if(editable()) {
      function tool(key,title,build) {
        const f=el('form'); f.dataset.skills=key; const box=details(title,f,openTask===key); box.name=group;
        build(f,(name,args,msg)=>{openTask=key; return mutate(f,event,name,args,msg);}); content.append(box);
      }
      if(event.state==='running') {
        if (!outcome) {
          tool('entry','Record or correct an entry',(f,submit)=>entryForm(f,event,roster(),submit));
          tool('podium','Confirm podium & points',(f,submit)=>podiumForm(f,event,roster(),submit,readPodiumTeams,fixed));
        }
        tool('end',outcome ? 'Close without an award' : 'End without a podium',(f,submit)=>{
          if (outcome) {
            f.append(el('p','Neither team will receive points.'),button('Close without an award','submit'));
            f.onsubmit=e=>{e.preventDefault(); submit('end_skills_without_points',()=>({place_points:[0,0,0],decision_note:'Closed without an award.'}),'Contest closed without an award.');};
            return;
          }
          const why=note('decision_note'); why.required=true;
          const help = fixed && kind==='long_drive'
            ? 'If time runs out before a podium is decided, end Long Drive here. Neither team earns Cup points. There is no need to enter finishers.'
            : 'Use only if no podium will be awarded. This ends the contest at 0 / 0 / 0 Cup points.';
          f.append(el('p',help),label('Reason (visible to members)',why),button('End contest · 0 / 0 / 0','submit'));
          f.onsubmit=e=>{e.preventDefault(); submit('end_skills_without_points',()=>({place_points:[0,0,0],decision_note:why.value.trim()}),'Contest ended without points.');};
        });
      } else tool('reopen',outcome ? 'Correct this result' : 'Correct a confirmed decision',(f,submit)=>{
        const why=note('change_reason'); why.required=true;
        f.append(el('p',outcome ? 'Reopening withdraws the points until you save the corrected result.' : 'Reopening withdraws any Cup points until you confirm a new podium.'),label('Correction reason (organizers only)',why),button('Reopen for correction','submit'));
        f.onsubmit=e=>{e.preventDefault(); submit('reopen_skills_contest',()=>{
          if (!why.value.trim()) throw new Error('Enter a reason for reopening this result.');
          return {change_reason:why.value.trim()};
        },'Reopened. Previous awards withdrawn.');};
      });
    }
    if (!outcome) content.append(board(event));
    else if (event.entries.length) content.append(details('Earlier entries',board(event)));
    if(ctx.mode==='admin' && Array.isArray(event.history)) {
      const list=el('ul',null,'sk-list'), labels={start:'Started',entry:'Entry recorded',correct_entry:'Entry corrected',remove_entry:'Entry removed',confirm:'Podium confirmed',end_no_points:'Ended without points',reopen:'Reopened'};
      for(const a of event.history) list.append(el('li',`Revision ${a.revision} · ${labels[a.action] || 'Updated'}${a.reason ? ` — ${a.reason}` : ''}`));
      content.append(details('Recent organizer changes',list));
    }
  }
  choose.onchange=()=>{if(visible() && !busy && !stale && sheet){openTask=''; render(); status.textContent='';}};
  if (mode==='member' && ctx.bindCupSkills) {
    const visit=ctx.bindCupSkills({edition:id,userId,visible,read,
      checking() {
        stale=true; gate(); shell.setAttribute('aria-busy','true'); // Refresh may supersede this read; there is no Save here.
        content.replaceChildren(); status.textContent='Loading results…';
      },
      show(data) {
        stale=!data; sheet=data;
        if (sheet) render();
        status.textContent=sheet ? '' : 'Results unavailable. Refresh results to retry.'; gate();
      },
    });
    refresh.onclick=visit;
    container.closest('details')?.addEventListener('toggle',event=>{ if (event.currentTarget.open) void visit(); },{signal:ctx.signal});
    await visit(); return;
  }
  refresh.onclick=()=>reload(true); await reload();
}
