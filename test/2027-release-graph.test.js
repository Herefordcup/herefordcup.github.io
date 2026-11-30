import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Follow the HTML through real static and literal lazy imports. A new HTML entry URL alone
// will not update an old cached module under an unchanged child URL.
const root=new URL('../',import.meta.url), key='cup-rules-2027-1';
const required=new Set(['src/admin.js','src/portal.js','src/cup-2027-rules.js','src/golf.js','src/match-results.js','src/match-planning.js','src/formats.js','src/supabase.js','src/weekend-next-cards.js',
  'src/skills-contests.js','src/friday-tee-sheet-editor.js','src/friday-tee-sheet-model.js','src/pair-scramble-plan.js']);

test('all released pages reach the 2027 competition rules without an old cached module on any path',async()=>{
  const inbound=new Map(), visited=new Set();
  async function visit(path){
    if(visited.has(path))return;visited.add(path);
    const text=await readFile(new URL(path,root),'utf8');
    const urls=path.endsWith('.html')?[...text.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)].map(m=>m[1]):
      [...text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["'](\.[^"']+)["']/g)].map(m=>m[1]);
    for(const spec of urls){
      const u=new URL(spec,'https://local.invalid/'+path);if(u.origin!=='https://local.invalid'||!u.pathname.endsWith('.js'))continue;
      const child=u.pathname.slice(1);if(!inbound.has(child))inbound.set(child,[]);
      inbound.get(child).push({path,version:u.searchParams.get('v')});await visit(child);
    }
  }
  for(const entry of ['admin.html','portal.html','index.html','past-trips.html'])await visit(entry);
  const covered=new Set();
  function fresh(path){
    if(covered.has(path)||path.endsWith('.html'))return;covered.add(path);
    const edges=inbound.get(path);assert.ok(edges?.length,`Missing release asset: ${path}`);
    for(const edge of edges){assert.equal(edge.version,key,`${edge.path} must load ${path} from the confirmed-rules release`);fresh(edge.path);}
  }
  for(const file of required)fresh(file);
});
