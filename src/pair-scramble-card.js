import { el, button, field, sideName, nineName } from './pair-scramble-dom.js?v=pair-scramble-1';
import { allocationText, printStrokeSheet, tieDescription } from './pair-scramble-print.js?v=pair-scramble-1';

export function renderPlay(card, m, {ctx,nine,setNine,submit,say,editScore}) {
  card.append(el('p',`Playing handicaps: Blue ${m.blue_handicap} · White ${m.white_handicap}. ${allocationText(m)}`),
    el('p',`Both partners hit, choose the better shot, and both play again from that spot. Compare the two shared net scores on each hole. Front and back are separate one-point matches. ${tieDescription(m)}`));
  const detail=el('details'); detail.append(el('summary','How the strokes were set'),
    el('p',`Rating ${m.rating} / slope ${m.slope} / rating par ${m.rating_par}. Each pair gets 35% of the lower plus 15% of the higher unrounded course handicap, rounded once at the end. At most one relative stroke per hole.`));
  for (const p of m.roster) detail.append(el('p',`${p.name} · index ${p.handicap_index} · course handicap ${Number(p.course_handicap).toLocaleString(undefined,{maximumFractionDigits:2})} (displayed to two decimals)`));
  card.append(detail,button('Print stroke sheet','print',()=>{ try { printStrokeSheet(m,ctx.tournament.name); } catch(e) { say(e.message); } }));
  const n=m.nines.find(n=>n.nine===nine) ?? m.nines.find(n=>!n.settled) ?? m.nines[0];
  const nav=el('div',null,{'aria-label':'Select nine',role:'group'});
  for (const item of m.nines) {
    const b=button(nineName(item.nine),`nine-${item.nine}`,()=>setNine(item.nine));
    b.setAttribute('aria-pressed',String(item.nine===n.nine)); nav.append(b);
  }
  card.append(el('p',m.nines.map(i=>`${nineName(i.nine)}: ${i.result_label}`).join(' · ')),nav,el('h4',`${nineName(n.nine)} — ${n.result_label}`));
  const side=m.my_side;
  const next=(n.nine-1)*9+n.played+1;
  if (m.read_only) card.append(el('p','Published or completed tournament. Read-only card.'));
  else if (n.settled) card.append(el('p','This nine is settled. No remaining scores are required for it.'));
  else if (ctx.mode==='member' && side && m.roster.some(p=>p.user_id===ctx.userId && p.side===side)) {
    const h=m.holes.find(h=>h.hole===next);
    if ((side==='cardinal'?h.blue_score:h.white_score)) card.append(el('p',`Waiting for ${side==='cardinal' ? 'White' : 'Blue'} on hole ${next}. Your shared gross is locked.`));
    else {
      const form=el('form',null,{'data-pair-entry':side});
      const gross=el('input',null,{name:'gross',type:'number',inputmode:'numeric',min:1,max:15,step:1,required:''});
      form.append(field(`Hole ${next} · ${sideName(side)} team gross`,gross),el('p','Either partner may submit once. Saved scores lock; ask an organizer for corrections.'),el('button','Save team gross',{type:'submit'}));
      form.addEventListener('submit',e=>{ e.preventDefault(); if(form.reportValidity()) submit(side,next,gross.valueAsNumber); });
      card.append(form);
    }
  } else if (ctx.mode==='member') card.append(el('p','Viewing only. Scores are entered by the assigned partners.'));
  card.append(el('p','SI = stroke index. A stroke shown on an empty hole is its allocation, not a score.'));
  const wrap=el('div',null,{class:'pair-table-wrap'}); wrap.style.overflowX='auto';
  const table=el('table',null,{class:'pair-score-table'}); table.append(el('caption',`${nineName(n.nine)} shared scorecard`));
  const header=table.createTHead().insertRow();
  for (const label of ['Hole','SI','Blue','White','Result']) header.append(el('th',label,{scope:'col'}));
  const body=table.createTBody();
  for (const h of m.holes.filter(h=>Math.ceil(h.hole/9)===n.nine)) {
    const r=body.insertRow(); r.dataset.pairHole=h.hole;
    r.append(el('th',h.hole,{scope:'row'}),el('td',h.stroke_index));
    for (const team of ['blue','white']) {
      const score=h[`${team}_score`], strokes=h[`${team}_strokes`];
      const cell=el('td',score ? `${score.gross}${strokes ? ` (${h[`${team}_net`]} net)` : ''}` : strokes ? '— (1 stroke)' : '—');
      if (score && editScore && !m.read_only) {
        const b=button('Edit','edit-score',()=>editScore(score,b)); b.dataset.scoreId=score.id;
        b.setAttribute('aria-label',`Edit ${sideName(score.side)} hole ${score.hole}`); cell.append(' ',b);
      }
      r.append(cell);
    }
    const beyond=n.settled && h.hole>=(n.nine-1)*9+n.played+1;
    r.append(el('td',beyond ? (h.blue_score || h.white_score ? 'Outside result' : 'Not played') :
      h.winner==='halved' ? 'Halved' : h.winner ? sideName(h.winner) : '—',{'data-pair-result':''}));
  }
  wrap.append(table); card.append(wrap);
}
