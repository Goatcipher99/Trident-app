"use strict";
/* ===================== state ===================== */
let backend=null;          // {type, list, read, write, mkfolders}
let files=[];              // [{path,name,mtime,sha}]
let treeRoot=null;
let current=null;          // {path}
let rawText="", dirty=false, viewMode="preview";
let noteIndex={};          // basename lower -> path
let autosaveTimer=null;
let localHandle=null;
const GH={owner:'',repo:'',branch:'main',token:''};

const HABITS=["AI copywriting","Discord outreach","Gym","Cold shower","Dharam","Reading","Newspaper","Meditation","Chess"];
const TAG_COLORS=['#ff7edb','#5ef1d6','#b98aff','#ffb38a','#7ad7ff','#ffe07a','#9dffb0','#ff8aa6'];

/* ===================== helpers ===================== */
const $=s=>document.querySelector(s);
const $$=s=>Array.from(document.querySelectorAll(s));
function esc(s){return (s==null?'':String(s)).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
function pad(n){return n<10?'0'+n:''+n;}
function ymd(d){return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());}
function toast(m){const t=$('#toast');t.textContent=m;t.classList.add('show');clearTimeout(t._t);t._t=setTimeout(()=>t.classList.remove('show'),2000);}
function ago(ms){if(!ms)return '';const s=(Date.now()-ms)/1000;if(s<60)return 'now';if(s<3600)return Math.floor(s/60)+'m';if(s<86400)return Math.floor(s/3600)+'h';return Math.floor(s/86400)+'d';}
function tagColor(t){let h=0;for(let i=0;i<t.length;i++)h=(h*31+t.charCodeAt(i))>>>0;return TAG_COLORS[h%TAG_COLORS.length];}
function tagStyle(t){const c=tagColor(t);return 'background:'+c+'22;color:'+c+';border-color:'+c+'66;text-shadow:0 0 6px '+c+'66;';}

/* base64 <-> utf8 */
function b64encode(str){const bytes=new TextEncoder().encode(str);let bin='';bytes.forEach(b=>bin+=String.fromCharCode(b));return btoa(bin);}
function b64decode(b64){const bin=atob(b64.replace(/\n/g,''));const bytes=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)bytes[i]=bin.charCodeAt(i);return new TextDecoder().decode(bytes);}

/* ===================== GitHub backend ===================== */
function ghHeaders(){return {'Authorization':'Bearer '+GH.token,'Accept':'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'};}
async function ghApi(path,opts){
  const r=await fetch('https://api.github.com'+path,Object.assign({headers:ghHeaders()},opts||{}));
  if(!r.ok){let msg=r.status+' '+r.statusText;try{const j=await r.json();if(j.message)msg=j.message;}catch(e){}throw new Error(msg);}
  return r.json();
}
function makeGithubBackend(){
  const shaMap={};
  return {
    type:'github',
    label:GH.owner+'/'+GH.repo,
    async list(){
      const tree=await ghApi('/repos/'+GH.owner+'/'+GH.repo+'/git/trees/'+encodeURIComponent(GH.branch)+'?recursive=1');
      const out=[];
      (tree.tree||[]).forEach(n=>{
        if(n.type==='blob'&&/\.md$/i.test(n.path)){
          shaMap[n.path]=n.sha;
          out.push({path:n.path,name:n.path.split('/').pop(),sha:n.sha,mtime:0});
        }
      });
      return out;
    },
    async read(path){
      const j=await ghApi('/repos/'+GH.owner+'/'+GH.repo+'/contents/'+encodeURIComponent(path).replace(/%2F/g,'/')+'?ref='+encodeURIComponent(GH.branch));
      shaMap[path]=j.sha;
      return {text:b64decode(j.content||''),sha:j.sha};
    },
    async write(path,text){
      const body={message:'Update '+path+' via Trident',content:b64encode(text),branch:GH.branch};
      if(shaMap[path])body.sha=shaMap[path];
      let j;
      try{
        j=await ghApi('/repos/'+GH.owner+'/'+GH.repo+'/contents/'+encodeURIComponent(path).replace(/%2F/g,'/'),{method:'PUT',body:JSON.stringify(body)});
      }catch(e){
        // sha conflict — refetch sha then retry once
        if(/sha|409|conflict/i.test(e.message)){
          try{const cur=await ghApi('/repos/'+GH.owner+'/'+GH.repo+'/contents/'+encodeURIComponent(path).replace(/%2F/g,'/')+'?ref='+encodeURIComponent(GH.branch));body.sha=cur.sha;j=await ghApi('/repos/'+GH.owner+'/'+GH.repo+'/contents/'+encodeURIComponent(path).replace(/%2F/g,'/'),{method:'PUT',body:JSON.stringify(body)});}
          catch(e2){throw e2;}
        }else throw e;
      }
      shaMap[path]=j.content&&j.content.sha;
      return {sha:shaMap[path]};
    }
  };
}

/* ===================== Local backend (File System Access) ===================== */
const SKIP=new Set(['.obsidian','.trash','.git','node_modules','.smart-env','Trident Web']);
function idb(){return new Promise((res,rej)=>{const r=indexedDB.open('tridentweb',1);r.onupgradeneeded=()=>r.result.createObjectStore('kv');r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});}
async function idbSet(k,v){const db=await idb();return new Promise((res,rej)=>{const tx=db.transaction('kv','readwrite');tx.objectStore('kv').put(v,k);tx.oncomplete=()=>res();tx.onerror=()=>rej(tx.error);});}
async function idbGet(k){const db=await idb();return new Promise((res,rej)=>{const tx=db.transaction('kv','readonly');const rq=tx.objectStore('kv').get(k);rq.onsuccess=()=>res(rq.result);rq.onerror=()=>rej(rq.error);});}
async function verifyPerm(h,w){const o={mode:w?'readwrite':'read'};if((await h.queryPermission(o))==='granted')return true;return (await h.requestPermission(o))==='granted';}

function makeLocalBackend(rootHandle){
  const handles={}; // path -> fileHandle
  async function walk(handle,prefix,acc){
    for await(const [name,h] of handle.entries()){
      if(SKIP.has(name)||name.startsWith('.'))continue;
      const path=prefix?prefix+'/'+name:name;
      if(h.kind==='directory')await walk(h,path,acc);
      else if(/\.md$/i.test(name)){let mt=0;try{const f=await h.getFile();mt=f.lastModified;}catch(e){}handles[path]=h;acc.push({path,name,mtime:mt,sha:null});}
    }
  }
  async function dirFor(folderPath,create){let h=rootHandle;if(folderPath)for(const p of folderPath.split('/'))h=await h.getDirectoryHandle(p,{create:!!create});return h;}
  return{
    type:'local',label:rootHandle.name,handles,
    async list(){const acc=[];await walk(rootHandle,'',acc);return acc;},
    async read(path){const h=handles[path];const f=await h.getFile();return {text:await f.text(),sha:null};},
    async write(path,text){
      let h=handles[path];
      if(!h){const folder=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';const name=path.split('/').pop();const dh=await dirFor(folder,true);h=await dh.getFileHandle(name,{create:true});handles[path]=h;}
      const w=await h.createWritable();await w.write(text);await w.close();return {sha:null};
    }
  };
}

/* ===================== connect flows ===================== */
async function connectGithub(){
  GH.owner=$('#ghOwner').value.trim();GH.repo=$('#ghRepo').value.trim();
  GH.branch=$('#ghBranch').value.trim()||'main';GH.token=$('#ghToken').value.trim();
  if(!GH.owner||!GH.repo||!GH.token){toast('Fill owner, repo and token');return;}
  $('#connModal').classList.remove('show');
  toast('Connecting to GitHub…');
  backend=makeGithubBackend();
  try{
    await loadAll();
    localStorage.setItem('gh',JSON.stringify({owner:GH.owner,repo:GH.repo,branch:GH.branch,token:GH.token}));
    setVault(backend.label);
  }catch(e){toast('GitHub error: '+e.message);backend=null;}
}
function forgetGithub(){localStorage.removeItem('gh');GH.token='';$('#connModal').classList.remove('show');toast('Disconnected');location.reload();}
async function connectLocal(){
  if(!window.showDirectoryPicker){toast('Local mode needs Chrome/Edge desktop');return;}
  let h;try{h=await window.showDirectoryPicker({mode:'readwrite'});}catch(e){return;}
  if(!await verifyPerm(h,true)){toast('Permission denied');return;}
  localHandle=h;await idbSet('vault',h);
  backend=makeLocalBackend(h);
  await loadAll();setVault(h.name);
}
async function tryAutoConnect(){
  const gh=localStorage.getItem('gh');
  if(gh){try{Object.assign(GH,JSON.parse(gh));if(GH.token){backend=makeGithubBackend();await loadAll();setVault(backend.label);return;}}catch(e){}}
  const h=await idbGet('vault');
  if(h&&await h.queryPermission({mode:'readwrite'})==='granted'){localHandle=h;backend=makeLocalBackend(h);await loadAll();setVault(h.name);}
}
function setVault(name){$('#vaultName').textContent='· '+name;$('#connBtn').textContent='⚡ '+name;}

/* ===================== load + tree ===================== */
async function loadAll(){
  toast('Loading notes…');
  files=await backend.list();
  noteIndex={};files.forEach(f=>noteIndex[f.name.replace(/\.md$/i,'').toLowerCase()]=f.path);
  buildTree();renderTree($('#search').value);
  $('#welcome').classList.add('hide');$('#edbar').classList.remove('hide');$('#edwrap').classList.remove('hide');
  buildDashboard();renderHabits();
  toast(files.length+' notes loaded');
}
function buildTree(){
  treeRoot={name:'vault',dir:true,children:[],path:''};
  const map={'':treeRoot};
  files.slice().sort((a,b)=>a.path.localeCompare(b.path)).forEach(f=>{
    const parts=f.path.split('/');let cur='';let node=treeRoot;
    for(let i=0;i<parts.length-1;i++){const next=cur?cur+'/'+parts[i]:parts[i];if(!map[next]){const c={name:parts[i],dir:true,children:[],path:next};map[next]=c;node.children.push(c);}node=map[next];cur=next;}
    node.children.push({name:f.name,dir:false,path:f.path,mtime:f.mtime});
  });
  sortNode(treeRoot);
}
function sortNode(n){n.children.sort((a,b)=>(b.dir?1:0)-(a.dir?1:0)||a.name.localeCompare(b.name));n.children.forEach(c=>c.dir&&sortNode(c));}
function renderTree(filter){
  const el=$('#tree');el.innerHTML='';
  if(!treeRoot){el.innerHTML='<div class="subtle" style="padding:8px;">Connect to load notes.</div>';return;}
  const f=(filter||'').trim().toLowerCase();
  treeRoot.children.forEach(c=>{const e=nodeEl(c,f);if(e)el.appendChild(e);});
}
function nodeEl(node,filter){
  const wrap=document.createElement('div');wrap.className='tnode '+(node.dir?'tfolder':'tfile');
  if(node.dir){
    const kids=document.createElement('div');kids.className='children';let any=false;
    node.children.forEach(c=>{const ce=nodeEl(c,filter);if(ce){kids.appendChild(ce);any=true;}});
    if(filter&&!any&&!node.name.toLowerCase().includes(filter))return null;
    const row=document.createElement('div');row.className='trow';
    row.innerHTML='<span class="ic">▾</span><span class="nm">'+esc(node.name)+'</span>';
    row.onclick=()=>wrap.classList.toggle('collapsed');
    wrap.appendChild(row);wrap.appendChild(kids);
    if(!filter)wrap.classList.add('collapsed');
    return wrap;
  }else{
    if(filter&&!node.name.toLowerCase().includes(filter))return null;
    const row=document.createElement('div');row.className='trow';row.dataset.path=node.path;
    row.innerHTML='<span class="ic">📄</span><span class="nm">'+esc(node.name.replace(/\.md$/i,''))+'</span>';
    row.onclick=()=>{openFile(node.path);if(window.innerWidth<=740)$('#sidebar').classList.remove('open');};
    wrap.appendChild(row);return wrap;
  }
}
function markActive(p){$$('.trow').forEach(r=>r.classList.toggle('active',r.dataset.path===p));}

/* ===================== open / save ===================== */
async function openFile(path){
  if(dirty&&!confirm('Discard unsaved changes?'))return;
  try{
    const {text}=await backend.read(path);
    rawText=text;current={path};dirty=false;updateDirty();
    $('#welcome').classList.add('hide');$('#edbar').classList.remove('hide');$('#edwrap').classList.remove('hide');
    $('#edpath').textContent=path;$('#editor').value=text;renderPreview();markActive(path);switchView('editor');
  }catch(e){toast('Open failed: '+e.message);}
}
async function saveFile(silent){
  if(!current)return;
  try{await backend.write(current.path,rawText);dirty=false;updateDirty();
    const rec=files.find(f=>f.path===current.path);if(rec)rec.mtime=Date.now();
    if(!silent)toast('Saved ✓');}
  catch(e){toast('Save failed: '+e.message);}
}
function updateDirty(){$('#dirty').classList.toggle('hide',!dirty);}
function onEdit(){rawText=$('#editor').value;dirty=true;updateDirty();renderPreview();clearTimeout(autosaveTimer);autosaveTimer=setTimeout(()=>saveFile(true),2500);}

/* ===================== markdown ===================== */
const CALLOUT_COLORS={note:'--cyan',info:'--cyan',tip:'--teal',success:'--green',question:'--yellow',
  warning:'--peach',failure:'--red',danger:'--red',bug:'--red',example:'--lav',quote:'--dim',
  map:'--lav',calendar:'--cyan',training:'--peach',box:'--pink',edit:'--green',abstract:'--teal',todo:'--cyan'};
function inline(s){
  s=esc(s);
  s=s.replace(/!\[\[([^\]]+?)\]\]/g,(m,f)=>'<span class="imgph">🖼 '+esc(f.split('|')[0])+'</span>');
  s=s.replace(/\[\[([^\]]+?)\]\]/g,(m,inner)=>{const p=inner.split('|');const t=p[0].trim();const a=(p[1]||p[0]).trim();return '<a class="wikilink" data-wl="'+esc(t.toLowerCase())+'" href="#">'+esc(a)+'</a>';});
  s=s.replace(/\[([^\]]+)\]\(([^)]+)\)/g,(m,t,u)=>'<a href="'+esc(u)+'" target="_blank" rel="noopener">'+t+'</a>');
  s=s.replace(/`([^`]+)`/g,'<code>$1</code>');
  s=s.replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>');
  s=s.replace(/(^|[^*])\*([^*\n]+)\*/g,'$1<em>$2</em>');
  s=s.replace(/__([^_]+)__/g,'<strong>$1</strong>');
  s=s.replace(/==([^=]+)==/g,'<mark>$1</mark>');
  s=s.replace(/~~([^~]+)~~/g,'<del>$1</del>');
  s=s.replace(/(^|\s)#([A-Za-z0-9_\/-]+)/g,(m,sp,t)=>sp+'<span class="tag" style="'+tagStyle('#'+t)+'">#'+t+'</span>');
  return s;
}
function renderMarkdown(md){
  const lines=md.split('\n');let html='';let i=0;
  if(lines[0]&&lines[0].trim()==='---'){let j=1;const fm=[];while(j<lines.length&&lines[j].trim()!=='---'){fm.push(lines[j]);j++;}
    if(j<lines.length){html+='<div class="frontmatter">'+fm.map(l=>{const m=l.match(/^(\s*[\w-]+):(.*)$/);return m?('<span class="k">'+esc(m[1])+'</span>:'+esc(m[2])):esc(l);}).join('<br>')+'</div>';i=j+1;}}
  function block(arr,startLine){
    let out='';let k=0;
    while(k<arr.length){
      let line=arr[k];const ln=(startLine!=null)?startLine+k:null;
      if(line.trim()===''){k++;continue;}
      const co=line.match(/^>\s?\[!(\w+)\]([+-]?)(.*)$/i);
      if(co){const type=co[1].toLowerCase();const fold=co[2];const title=co[3].trim();const inner=[];k++;
        while(k<arr.length&&/^>/.test(arr[k])){inner.push(arr[k].replace(/^>\s?/,''));k++;}
        const color=CALLOUT_COLORS[type]||'--lav';const foldable=fold==='-'||fold==='+';const folded=fold==='-';
        out+='<div class="callout '+(foldable?'foldable ':'')+(folded?'folded':'')+'" style="--cc:var('+color+')"><div class="cohead">'+ic(type)+' '+(title?inline(title):cap(type))+(foldable?'<span class="fold">▾</span>':'')+'</div><div class="cobody">'+block(inner,null)+'</div></div>';continue;}
      if(/^>/.test(line)){const q=[];while(k<arr.length&&/^>/.test(arr[k])){q.push(arr[k].replace(/^>\s?/,''));k++;}out+='<blockquote>'+block(q,null)+'</blockquote>';continue;}
      const h=line.match(/^(#{1,6})\s+(.*)$/);if(h){out+='<h'+h[1].length+'>'+inline(h[2])+'</h'+h[1].length+'>';k++;continue;}
      if(/^(---|\*\*\*|___)\s*$/.test(line)){out+='<hr>';k++;continue;}
      if(/^```/.test(line)){const code=[];k++;while(k<arr.length&&!/^```/.test(arr[k])){code.push(arr[k]);k++;}k++;out+='<pre><code>'+esc(code.join('\n'))+'</code></pre>';continue;}
      if(/^\|/.test(line)&&k+1<arr.length&&/^\|?[\s:|-]+\|/.test(arr[k+1])){const rows=[];while(k<arr.length&&/^\|/.test(arr[k])){rows.push(arr[k]);k++;}out+=table(rows);continue;}
      if(/^(\s*)([-*+]|\d+\.)\s+/.test(line)){const items=[];const ordered=/^\s*\d+\./.test(line);while(k<arr.length&&/^(\s*)([-*+]|\d+\.)\s+/.test(arr[k])){items.push(arr[k]);k++;}out+=list(items,ordered,ln);continue;}
      const para=[];while(k<arr.length&&arr[k].trim()!==''&&!/^(#{1,6}\s|>|```|\||\s*[-*+]\s|\s*\d+\.\s|---)/.test(arr[k])){para.push(arr[k]);k++;}out+='<p>'+inline(para.join(' '))+'</p>';
    }
    return out;
  }
  function list(items,ordered,baseLn){let out=ordered?'<ol>':'<ul>';items.forEach((it,idx)=>{const task=it.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/);if(task){const ch=task[1].toLowerCase()==='x';const lnAbs=baseLn!=null?baseLn+idx:'';out+='<li class="task '+(ch?'checked':'')+'"><input type="checkbox" '+(ch?'checked':'')+' data-task="'+lnAbs+'"><span>'+inline(task[2])+'</span></li>';}else{const m=it.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);out+='<li>'+inline(m?m[1]:it)+'</li>';}});return out+(ordered?'</ol>':'</ul>');}
  function table(rows){const cells=r=>r.replace(/^\||\|$/g,'').split('|').map(c=>c.trim());const head=cells(rows[0]);const body=rows.slice(2).map(cells);let h='<table><thead><tr>'+head.map(c=>'<th>'+inline(c)+'</th>').join('')+'</tr></thead><tbody>';body.forEach(r=>h+='<tr>'+r.map(c=>'<td>'+inline(c)+'</td>').join('')+'</tr>');return h+'</tbody></table>';}
  html+=block(lines.slice(i),i);return html;
}
function ic(t){const m={note:'📝',map:'🗺️',calendar:'📅',training:'🏋️',box:'📦',edit:'✏️',tip:'💡',warning:'⚠️',quote:'❝',todo:'☑️',info:'ℹ️',success:'✅',question:'❓',example:'🔹',danger:'🔥',bug:'🐛',abstract:'📄'};return m[t]||'🔹';}
function cap(s){return s.charAt(0).toUpperCase()+s.slice(1);}
function renderPreview(){
  const el=$('#preview');el.innerHTML=renderMarkdown(rawText);
  el.querySelectorAll('a.wikilink').forEach(a=>a.onclick=ev=>{ev.preventDefault();const p=noteIndex[a.dataset.wl];if(p)openFile(p);else toast('No note "'+a.dataset.wl+'"');});
  el.querySelectorAll('.callout.foldable .cohead').forEach(h=>h.onclick=()=>h.parentElement.classList.toggle('folded'));
  el.querySelectorAll('input[data-task]').forEach(cb=>cb.onchange=()=>toggleTask(parseInt(cb.dataset.task,10),cb.checked));
}
function toggleTask(lineNo,checked){
  if(isNaN(lineNo))return;const lines=rawText.split('\n');if(!lines[lineNo])return;
  lines[lineNo]=lines[lineNo].replace(/\[([ xX])\]/,'['+(checked?'x':' ')+']');
  rawText=lines.join('\n');$('#editor').value=rawText;saveFile(true);renderPreview();
  if(current&&/Calendar\/\d{4}-\d{2}-\d{2}\.md$/i.test(current.path)){renderHabits();buildDashboard();}
}

/* ===================== view modes ===================== */
function cycleMode(){viewMode=viewMode==='preview'?'edit':viewMode==='edit'?'split':'preview';applyMode();}
function applyMode(){const ed=$('#editor'),pv=$('#preview'),w=$('#edwrap');w.classList.toggle('split',viewMode==='split');
  if(viewMode==='preview'){ed.classList.add('hidden');pv.classList.remove('hidden');pv.classList.add('full');}
  else if(viewMode==='edit'){ed.classList.remove('hidden');pv.classList.add('hidden');}
  else{ed.classList.remove('hidden');pv.classList.remove('hidden');pv.classList.remove('full');}}
function switchView(v){$$('.tab').forEach(t=>t.classList.toggle('active',t.dataset.view===v));$$('.view').forEach(x=>x.classList.remove('active'));$('#view-'+v).classList.add('active');if(v==='dash')buildDashboard();if(v==='habits')renderHabits();}

/* ===================== habits ===================== */
function dailyPath(d){return 'Calendar/'+ymd(d)+'.md';}
function fileExists(p){return files.some(f=>f.path===p);}
async function readDaily(d){const p=dailyPath(d);if(!fileExists(p))return null;const {text}=await backend.read(p);return {path:p,text};}
function parseHabits(text){const res={};HABITS.forEach(h=>res[h]=null);text.split('\n').forEach(l=>{const m=l.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/);if(m){const name=m[2].trim();const hit=HABITS.find(h=>name.toLowerCase().startsWith(h.toLowerCase()));if(hit)res[hit]=m[1].toLowerCase()==='x';}});return res;}
async function computeStreak(){let s=0;const d=new Date();for(let i=0;i<120;i++){const day=new Date(d);day.setDate(d.getDate()-i);const dn=await readDaily(day);if(!dn){if(i===0)continue;else break;}const h=parseHabits(dn.text);const complete=HABITS.every(x=>h[x]===true);if(i===0&&!complete)continue;if(complete)s++;else break;}return s;}
async function renderHabits(){
  const el=$('#habwrap');if(!backend){el.innerHTML='<div class="subtle">Connect to track habits.</div>';return;}
  const today=new Date();let dn=await readDaily(today);
  if(!dn){el.innerHTML='<div class="subtle">No daily note for today.</div><button class="btn accent" id="mkDaily" style="margin-top:12px;">＋ Create today\'s note</button>';$('#mkDaily').onclick=async()=>{await createDaily(today);await loadAll();renderHabits();};return;}
  const h=parseHabits(dn.text);const done=HABITS.filter(x=>h[x]===true).length;const pct=Math.round(done/HABITS.length*100);
  const C=2*Math.PI*33,off=C*(1-done/HABITS.length);const streak=await computeStreak();
  const focus=(dn.text.match(/##[^\n]*Today'?s Focus[^\n]*\n([\s\S]*?)(?:\n##|\n---|$)/i)||[])[1]||'';
  let html='<div class="habhead"><div class="ring"><svg width="78" height="78"><circle cx="39" cy="39" r="33" fill="none" stroke="var(--panel2)" stroke-width="7"/><circle cx="39" cy="39" r="33" fill="none" stroke="var(--pink)" stroke-width="7" stroke-linecap="round" stroke-dasharray="'+C.toFixed(1)+'" stroke-dashoffset="'+off.toFixed(1)+'"/></svg><div class="pct">'+pct+'%</div></div><div class="meta"><div style="font-size:17px;font-weight:800;">'+today.toLocaleDateString(undefined,{weekday:'long',month:'long',day:'numeric'})+'</div><div class="cnt"><b>'+done+'</b> / '+HABITS.length+' habits done</div><div class="streak">🔥 <b>'+streak+'</b> day streak</div></div></div>';
  HABITS.forEach((name,idx)=>{const on=h[name]===true;const miss=h[name]===null;html+='<label class="hrow '+(on?'done':'')+'"><input type="checkbox" '+(on?'checked':'')+' data-h="'+idx+'">'+'<span class="nm">'+esc(name)+'</span>'+(miss?'<span class="subtle" style="margin-left:auto;">add</span>':'')+'</label>';});
  html+='<div class="sectit">🎯 Today\'s focus</div><textarea class="focusbox" id="focusBox" placeholder="One thing that would make today a win…">'+esc(focus.replace(/^\s*-\s*/,'').trim())+'</textarea><div class="subtle" style="margin-top:6px;">Writes to <code>'+dailyPath(today)+'</code></div>';
  el.innerHTML=html;
  el.querySelectorAll('input[data-h]').forEach(cb=>cb.onchange=()=>toggleHabit(parseInt(cb.dataset.h,10),cb.checked));
  $('#focusBox').onblur=()=>saveFocus($('#focusBox').value);
}
async function toggleHabit(idx,checked){
  const name=HABITS[idx];const today=new Date();const dn=await readDaily(today);if(!dn)return;
  let lines=dn.text.split('\n');let found=false;
  lines=lines.map(l=>{const m=l.match(/^(\s*[-*+]\s+)\[([ xX])\](\s+)(.*)$/);if(m&&m[4].trim().toLowerCase().startsWith(name.toLowerCase())){found=true;return m[1]+'['+(checked?'x':' ')+']'+m[3]+m[4];}return l;});
  if(!found){const hi=lines.findIndex(l=>/##[^\n]*Daily Habits/i.test(l));const ins='- ['+(checked?'x':' ')+'] '+name;if(hi>=0)lines.splice(hi+1,0,ins);else lines.push(ins);}
  await backend.write(dn.path,lines.join('\n'));
  if(current&&current.path===dn.path){rawText=lines.join('\n');$('#editor').value=rawText;renderPreview();}
  renderHabits();buildDashboard();
}
async function saveFocus(val){
  const today=new Date();const dn=await readDaily(today);if(!dn)return;let text=dn.text;const block='## 🎯 Today\'s Focus\n- '+val.trim()+'\n';
  if(/##[^\n]*Today'?s Focus[^\n]*\n[\s\S]*?(?=\n##|\n---|$)/i.test(text))text=text.replace(/##[^\n]*Today'?s Focus[^\n]*\n[\s\S]*?(?=\n##|\n---|$)/i,block);
  else{text=text.replace(/(##[^\n]*Daily Habits[\s\S]*?)(\n##|\n---|$)/i,'$1\n'+block+'$2');if(!/Today'?s Focus/i.test(text))text+='\n'+block;}
  await backend.write(dn.path,text);if(current&&current.path===dn.path){rawText=text;$('#editor').value=text;renderPreview();}
  toast('Focus saved ✓');
}

/* ===================== dashboard ===================== */
async function buildDashboard(){
  const el=$('#dash');if(!backend){el.innerHTML='<div class="subtle">Connect to build the dashboard.</div>';return;}
  const today=new Date();const dn=await readDaily(today);
  let hbHtml='<div class="subtle">No daily note today. <a href="#" id="dashMk">Create it</a></div>';
  if(dn){const h=parseHabits(dn.text);const done=HABITS.filter(x=>h[x]===true).length;const streak=await computeStreak();const pct=Math.round(done/HABITS.length*100);
    hbHtml='<div class="stat"><div><div class="n">'+done+'/'+HABITS.length+'</div><div class="l">today</div></div><div><div class="n">'+streak+'</div><div class="l">streak</div></div><div><div class="n">'+pct+'%</div><div class="l">done</div></div></div>';}
  const recent=[...files].sort((a,b)=>b.mtime-a.mtime).slice(0,8);
  const recHtml='<ul class="reclist">'+recent.map(f=>'<li data-p="'+esc(f.path)+'"><span>'+esc(f.name.replace(/\.md$/i,''))+'</span><span class="ago">'+(f.mtime?ago(f.mtime):'')+'</span></li>').join('')+'</ul>';
  // tags + words (cap scan for perf, esp. over GitHub API)
  let tagCount={},totalWords=0;const scanN=Math.min(files.length,backend.type==='github'?120:400);
  for(let i=0;i<scanN;i++){try{const {text}=await backend.read(files[i].path);totalWords+=(text.match(/\b\w+\b/g)||[]).length;(text.match(/(^|\s)#([A-Za-z0-9_\/-]+)/g)||[]).forEach(tg=>{const k=tg.trim();tagCount[k]=(tagCount[k]||0)+1;});const fm=text.match(/^---\n([\s\S]*?)\n---/);if(fm){const tl=fm[1].match(/tags:\s*\[([^\]]*)\]/);if(tl)tl[1].split(',').forEach(x=>{const k='#'+x.trim();if(x.trim())tagCount[k]=(tagCount[k]||0)+1;});}}catch(e){}}
  const topTags=Object.entries(tagCount).sort((a,b)=>b[1]-a[1]).slice(0,24);
  const tagHtml='<div class="tagcloud">'+(topTags.length?topTags.map(([t,c])=>'<span class="tg" style="'+tagStyle(t)+'" data-tag="'+esc(t)+'">'+esc(t)+'</span>').join(''):'<span class="subtle">No tags found</span>')+'</div>';
  let heat='<div class="heat">';
  for(let i=69;i>=0;i--){const d=new Date(today);d.setDate(today.getDate()-i);let lvl=0;const dd=await readDaily(d);if(dd){const h=parseHabits(dd.text);const done=HABITS.filter(x=>h[x]===true).length;lvl=done>=8?4:done>=5?3:done>=1?2:1;}heat+='<div class="d '+(lvl?'l'+lvl:'')+'" title="'+ymd(d)+'"></div>';}
  heat+='</div><div class="subtle" style="margin-top:6px;">Daily notes · habit completion (last 10 weeks)</div>';
  const keyNotes=['Home','Vault Map','Me','Habits Map','Life Map','AI Prompts Learning'];
  const links=keyNotes.map(n=>{const p=noteIndex[n.toLowerCase()];return p?'<span class="tg" style="'+tagStyle(n)+'" data-p="'+esc(p)+'">'+esc(n)+'</span>':'';}).filter(Boolean).join('');
  el.innerHTML='<h2 class="dh">🔱 '+esc(backend.label)+'</h2><div class="dgrid">'
    +'<div class="dcard"><h3>Habits today</h3>'+hbHtml+'</div>'
    +'<div class="dcard"><h3>Vault</h3><div class="stat"><div><div class="n">'+files.length+'</div><div class="l">notes</div></div><div><div class="n">'+(totalWords>9999?(totalWords/1000).toFixed(0)+'k':totalWords)+(scanN<files.length?'+':'')+'</div><div class="l">words</div></div></div></div>'
    +'<div class="dcard" style="grid-column:span 2;min-width:0;"><h3>Recent notes</h3>'+recHtml+'</div>'
    +'<div class="dcard" style="grid-column:1/-1;"><h3>Daily-note calendar</h3>'+heat+'</div>'
    +'<div class="dcard" style="grid-column:1/-1;"><h3>Tags</h3>'+tagHtml+'</div>'
    +'<div class="dcard" style="grid-column:1/-1;"><h3>Quick links</h3><div class="tagcloud">'+links+'</div></div></div>';
  el.querySelectorAll('[data-p]').forEach(x=>x.onclick=()=>openFile(x.dataset.p));
  el.querySelectorAll('[data-tag]').forEach(x=>x.onclick=()=>{$('#search').value=x.dataset.tag;switchView('editor');renderTree(x.dataset.tag.replace('#',''));});
  const mk=$('#dashMk');if(mk)mk.onclick=async e=>{e.preventDefault();await createDaily(today);await loadAll();buildDashboard();renderHabits();};
}

/* ===================== create notes ===================== */
function templates(title){const d=new Date();const date=ymd(d);const wd=d.toLocaleDateString(undefined,{weekday:'long'});
  return{blank:'# '+title+'\n\n',
  daily:'---\ntype: daily-brief\nsystem: Daily Trident\nsystem-emoji: 🔱\nup:\n  - "[[me]]"\nrelated: []\ncreated: '+date+'\ntags: [daily, brief, trident, habits]\n---\n\n# 🔱 Daily Brief — '+date+' ('+wd+')\n\n## ✅ Daily Habits\n'+HABITS.map(h=>'- [ ] '+h).join('\n')+'\n\n## 🎯 Today\'s Focus\n- \n\n## 📧 Emails / Logistics\n- \n\n## ✈️ Calendar\n- \n\n## 🗒️ Open Notes\n-\n',
  note:'---\nup: \nrelated: []\ncreated: '+date+'\ntags: []\n---\n\n# '+title+'\n\n'};}
async function createDaily(d){const path=dailyPath(d);if(fileExists(path)){toast('Already exists');return path;}await backend.write(path,templates('').daily);return path;}
async function createNoteAt(folder,title,content){const fname=title.replace(/[\\/:*?"<>|]/g,'-')+'.md';const path=(folder?folder+'/':'')+fname;await backend.write(path,content);return path;}
function openNewModal(){const sel=$('#nmFolder');sel.innerHTML='';const folders=new Set(['']);files.forEach(f=>{const dir=f.path.includes('/')?f.path.slice(0,f.path.lastIndexOf('/')):'';folders.add(dir);});[...folders].sort().forEach(d=>{const o=document.createElement('option');o.value=d;o.textContent=d||'(vault root)';sel.appendChild(o);});$('#nmTitle').value='';$('#newModal').classList.add('show');$('#nmTitle').focus();}
async function doCreate(){const title=$('#nmTitle').value.trim();if(!title){toast('Enter a title');return;}const folder=$('#nmFolder').value;const tpl=$('#nmTemplate').value;$('#newModal').classList.remove('show');try{const path=await createNoteAt(folder,title,templates(title)[tpl]);await loadAll();openFile(path);toast('Created ✓');}catch(e){toast('Create failed: '+e.message);}}

/* ===================== events ===================== */
$('#connBtn').onclick=()=>{const gh=JSON.parse(localStorage.getItem('gh')||'{}');$('#ghOwner').value=gh.owner||GH.owner||'';$('#ghRepo').value=gh.repo||GH.repo||'';$('#ghBranch').value=gh.branch||'main';$('#ghToken').value=gh.token||'';$('#connModal').classList.add('show');};
$('#pickGit').onclick=()=>$('#connBtn').click();
$('#pickLocal').onclick=connectLocal;
$('#connSave').onclick=connectGithub;
$('#connForget').onclick=forgetGithub;
$('#connCancel').onclick=()=>$('#connModal').classList.remove('show');
$('#newBtn').onclick=()=>{if(!backend){toast('Connect first');return;}openNewModal();};
$('#saveBtn').onclick=()=>saveFile();$('#edSave').onclick=()=>saveFile();
$('#modeBtn').onclick=cycleMode;
$('#helpBtn').onclick=()=>$('#helpModal').classList.add('show');
$('#helpClose').onclick=()=>$('#helpModal').classList.remove('show');
$('#nmCancel').onclick=()=>$('#newModal').classList.remove('show');
$('#nmCreate').onclick=doCreate;
$('#editor').oninput=onEdit;
$('#search').oninput=e=>renderTree(e.target.value);
$('#reloadBtn').onclick=()=>{if(backend)loadAll();};
$('#hambBtn').onclick=()=>$('#sidebar').classList.toggle('open');
$$('.tab').forEach(t=>t.onclick=()=>{switchView(t.dataset.view);if(window.innerWidth<=740)$('#sidebar').classList.remove('open');});
document.addEventListener('keydown',e=>{const mod=e.ctrlKey||e.metaKey;if(mod&&e.key.toLowerCase()==='s'){e.preventDefault();saveFile();}if(mod&&e.key.toLowerCase()==='n'){e.preventDefault();if(backend)openNewModal();}if(e.key==='Escape'){$$('.modal').forEach(m=>m.classList.remove('show'));}});
if('serviceWorker' in navigator && location.protocol==='https:'){navigator.serviceWorker.register('sw.js').catch(()=>{});}
applyMode();
tryAutoConnect();
