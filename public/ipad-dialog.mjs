import {api} from './client.mjs';
import {button,element} from './ui.mjs';

export async function openIPad(project){
  let state=await api('/ipad');
  const box=element('dialog','glass-popover rounded-2xl p-5 select-text');
  box.style.cssText='margin:auto;width:min(520px,95vw);max-height:90vh;overflow:auto;background:white;color:#27272a';
  document.body.append(box);
  let timer;
  box.onclose=()=>{clearInterval(timer);box.remove();};
  async function render(){
    clearInterval(timer);
    const {share,ips}=state;
    const close=button('关闭窗口',()=>box.close());
    const ip=element('select','apple-input');
    for(const address of ips)ip.add(new Option(address,address));
    const note=element('textarea','apple-input');
    note.placeholder='写一条同步笔记';note.maxLength=2000;
    const list=element('div');
    list.style.cssText='max-height:160px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere';
    const pid=share?.projectId||project?.id;
    const refresh=async()=>{
      const rows=await api('/ipad/notes/'+pid);
      list.textContent=rows.reverse().map(n=>new Date(n.time).toLocaleTimeString()+'  '+n.text).join('\n');
    };
    const title=element('h2','font-semibold','iPad 局域网同步');
    const actions=element('div','flex gap-2 items-center');
    box.replaceChildren(title,element('p','my-3',share?.name||project?.name||'请先打开论文'),actions);
    if(share){
      actions.append(button('停止共享',async()=>{state=await api('/ipad',{method:'DELETE'});await render();}),close);
      const img=element('img','mx-auto');img.src=share.qr;img.alt='iPad 扫码连接';
      const fp=element('small','block');fp.style.overflowWrap='anywhere';
      fp.textContent='SHA-256  '+share.fingerprint;
      box.append(img,element('p','',new URL(share.link).origin+' · '+new Date(share.expires).toLocaleTimeString()+' 到期'),
        element('p','my-2','用 iPad 相机扫码，在 Safari 打开。首次使用自签名证书，请核对地址与证书指纹。持二维码者可访问，请勿转发。'),fp);
    }else{
      if(project&&ips.length)actions.append(ip,button('共享当前论文',async()=>{
        state=await api('/ipad',{method:'POST',body:{ip:ip.value,projectId:project.id}});await render();
      },'primary-button'));
      actions.append(close);
      box.append(element('p','my-3',ips.length?'请在可信的家庭或办公网络使用。共享当前 PDF、全部审稿历史和笔记，8 小时后自动关闭。':'未检测到局域网地址'));
    }
    if(pid){
      box.append(element('h3','mt-3 font-semibold','同步笔记'),list,note,button('添加笔记',async()=>{
        if(!note.value.trim())return;
        await api('/ipad/notes/'+pid,{method:'POST',body:{text:note.value}});note.value='';await refresh();
      }));
      await refresh();
      if(box.open)timer=setInterval(()=>refresh().catch(()=>clearInterval(timer)),4000);
    }
  }
  box.showModal();await render();
}