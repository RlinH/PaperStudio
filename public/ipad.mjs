const $=id=>document.getElementById(id);
const key=location.hash.slice(1)||sessionStorage.getItem('pair');
if(location.hash){sessionStorage.setItem('pair',key);history.replaceState(null,'','/');}
let doc,raw,page=1,round,version,renderId=0;
function el(tag,text){const node=document.createElement(tag);node.textContent=text;return node;}
async function get(path,body){
  const r=await fetch('/'+path,{headers:{Authorization:'Bearer '+key},method:body?'POST':'GET',body});
  if(!r.ok)throw Error('连接失效，请重新扫码');
  return path==='pdf'?r.blob():r.json();
}
function tab(id){
  document.querySelector('main').classList.toggle('pdf',id==='pdfTab');
  $('reports').hidden=id==='notes';$('memo').hidden=id!=='notes';
  for(const b of document.querySelectorAll('nav button'))b.classList.toggle('active',b.id===id);
}
for(const b of document.querySelectorAll('nav button'))b.onclick=()=>tab(b.id);
async function draw(n){
  if(!doc||n<1||n>doc.numPages)return;
  const job=++renderId;page=n;
  const p=await doc.getPage(n),v=p.getViewport({scale:1});
  const view=p.getViewport({scale:Math.min(2000/v.width,Math.sqrt(6000000/(v.width*v.height)))});
  const canvas=document.createElement('canvas');canvas.width=view.width;canvas.height=view.height;
  await p.render({canvasContext:canvas.getContext('2d'),viewport:view}).promise;
  if(job!==renderId)return;
  $('sheet').replaceChildren(canvas);$('page').textContent=n+' / '+doc.numPages;
  document.querySelector('section').scrollTop=0;
}
$('prev').onclick=()=>draw(page-1);$('next').onclick=()=>draw(page+1);
$('open').onclick=()=>{if(raw)window.open(raw,'_blank','noopener');};
function show(){
  const r=round?.reports[$('model').selectedIndex],out=$('cards');out.replaceChildren();
  if(!r)return out.append(el('p','这篇论文还没有审稿记录'));
  if(!round.matches)out.append(el('p','此轮对应另一版 PDF，已关闭页码跳转。'));
  if(r.coverage)out.append(el('p','核查 '+r.coverage.checked+' / '+r.coverage.total+' · 弱点 '+r.coverage.present));
  for(const [label,text] of [['报告摘要',r.summary],['同行对照',r.peer]])if(text){
    const d=el('details','');d.append(el('summary',label),el('article',text));out.append(d);
  }
  const levels={critical:'关键',major:'重要',minor:'次要'},kinds={strength:'优势',weakness:'劣势',question:'问题'};
  for(const f of r.items){
    const a=el('article',''),n=f.location?.page;
    a.append(el('small',[kinds[f.kind],levels[f.priority||f.severity],f.checklistId].filter(Boolean).join(' · ')),el('h3',f.title),el('div',f.why));
    if(f.suggestion)a.append(el('p','建议 · '+f.suggestion));
    if(f.quote)a.append(el('blockquote',f.quote));
    if(n&&round.matches){
      const b=el('button','定位第 '+n+' 页');b.onclick=()=>{if(innerWidth<=900)tab('pdfTab');draw(n);};a.append(b);
    }
    out.append(a);
  }
}
async function load(){
  const id=$('history').value;
  const result=id?await get('round?id='+encodeURIComponent(id)):null;
  if(id!==$('history').value)return;
  round=result;
  $('model').replaceChildren(...(round?.reports||[]).map((r,i)=>new Option(r.model||'评审 '+(i+1),i)));show();
}
$('history').onchange=load;$('model').onchange=show;
let lastNotes;
async function sync(){
  try{
    const s=await get('state');
    $('name').textContent=s.name;$('status').textContent='已同步';
    const stamp=s.history.map(h=>h.id).join(',');
    if(stamp!==version){
      $('history').replaceChildren(...s.history.map(h=>new Option(new Date(h.createdAt).toLocaleString()+' · '+h.models.join(' / '),h.id)));
      await load();version=stamp;
    }
    if(lastNotes!==s.notes.at(-1)?.time){
      lastNotes=s.notes.at(-1)?.time;
      $('list').replaceChildren(...s.notes.reverse().map(n=>el('article',new Date(n.time).toLocaleString()+'\n'+n.text)));
    }
  }catch{$('status').textContent='连接中断，请检查共享';}
}
$('save').onclick=async()=>{
  const text=$('text').value.trim();if(!text)return;
  $('save').disabled=true;
  try{await get('notes',text);$('text').value='';await sync();}
  catch{$('status').textContent='未保存，请重试';}finally{$('save').disabled=false;}
};
sync();setInterval(()=>{if(!document.hidden)sync();},5000);
try{
  const blob=await get('pdf');raw=URL.createObjectURL(blob);
  const pdf=await import('/pdf.mjs');pdf.GlobalWorkerOptions.workerSrc='/pdf.worker.mjs';
  doc=await pdf.getDocument({data:new Uint8Array(await blob.arrayBuffer()),isEvalSupported:false}).promise;
  await draw(1);
}catch{$('sheet').textContent='无法预览，请尝试打开原 PDF 或重新扫码。';}