import { el, pairNames, nineName } from './pair-scramble-dom.js?v=pair-scramble-1';

export const tieDescription = m => m.tie_rule==='split' ? 'Tied nine: ½ point each.' : 'Tied nine: no points awarded.';
export function allocationText(m) {
  const side=m.blue_handicap>m.white_handicap ? 'Blue' : 'White';
  const gap=Math.abs(m.blue_handicap-m.white_handicap);
  if (!gap) return 'Both pairs play off zero. Neither side receives a stroke.';
  const count=m.holes.filter(h => side==='Blue' ? h.blue_strokes : h.white_strokes).length;
  return `${side} receives ${count} stroke${count===1 ? '' : 's'} on stroke index ${count===1 ? '1' : `1–${count}`}. `+
    `${side==='Blue' ? 'White' : 'Blue'} plays off zero.${gap>count ? ` Handicap gap ${gap}; capped at one stroke per hole.` : ''}`;
}

// A fresh same-origin blank document has no navigation, score controls, auth details or network requests.
export function printStrokeSheet(m, tournamentName) {
  const w=window.open('','_blank');
  if (!w) throw new Error('Allow the print window to open, then choose Print stroke sheet again.');
  w.opener=null;
  const doc=w.document; doc.documentElement.lang='en'; doc.title=`Stroke sheet — ${m.name}`;
  const css=doc.createElement('style'); css.textContent=`
    @page {size:auto;margin:12mm} * {box-sizing:border-box} body {color:#111;background:white;font:14px/1.3 system-ui,sans-serif;margin:1rem auto;max-width:48rem;padding:0 12px}
    h1 {font-size:1.55rem;margin:0} p {margin:.35em 0} table {border-collapse:collapse;width:100%;margin:.65em 0} th,td {border:1px solid #666;padding:.19em .4em;text-align:center}
    caption {font-weight:bold;text-align:left} thead {display:table-header-group} tr {break-inside:avoid} button {margin:0 .6em .7em 0;padding:.6em 1em}
    @media print {nav {display:none!important} body {font:10pt/1.2 sans-serif;max-width:none;padding:0;margin:0} th,td {padding:.18em} table {break-inside:avoid} }
  `; doc.head.append(css);
  const nav=el('nav'); const print=el('button','Print'); const close=el('button','Close');
  print.onclick=()=>w.print(); close.onclick=()=>w.close(); nav.append(print,close);
  const sheet=el('article',null,{'data-pair-sheet':''});
  sheet.append(el('h1',`${m.name} — stroke sheet`),el('p',`${tournamentName} · 2v2 net Scramble · ${m.course_name}, ${m.tee_name} tees`),
    el('p',`Blue: ${pairNames(m,'cardinal')} (playing handicap ${m.blue_handicap})`),el('p',`White: ${pairNames(m,'silver')} (playing handicap ${m.white_handicap})`),
    el('p',allocationText(m)),el('p',`One point per nine. ${tieDescription(m)} Write one shared gross for each pair on each hole actually played.`));
  for (const n of m.nines) {
    const table=el('table'); table.append(el('caption',nineName(n.nine)));
    const tr=table.createTHead().insertRow();
    for (const text of ['Hole','Par','Stroke index','Blue strokes','White strokes','Blue gross','White gross']) tr.append(el('th',text,{scope:'col'}));
    const body=table.createTBody();
    for (const h of m.holes.filter(h=>Math.ceil(h.hole/9)===n.nine)) {
      const row=body.insertRow();row.dataset.hole=h.hole;
      for (const value of [h.hole,h.par,h.stroke_index,h.blue_strokes,h.white_strokes,'','']) row.append(el('td',value));
    }
    sheet.append(table);
  }
  sheet.append(el('p',`Setup version ${m.plan_version} · Rating ${m.rating} / slope ${m.slope} / rating par ${m.rating_par}. Reprint if the organizer changes setup before play.`));
  doc.body.replaceChildren(nav,sheet); w.focus(); w.requestAnimationFrame(()=>{if (!w.closed) w.print();});
}
