import {createServer} from 'node:https';
import {networkInterfaces} from 'node:os';
import {randomBytes, generateKeyPairSync, X509Certificate} from 'node:crypto';
import {readFile,appendFile} from 'node:fs/promises';
import {join} from 'node:path';
import forge from 'node-forge';
import qr from 'qrcode-generator';

function certificate(ip) {
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,
    publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs1',format:'pem'}});
  const c=forge.pki.createCertificate();
  c.publicKey=forge.pki.publicKeyFromPem(publicKey);
  c.serialNumber='01'+randomBytes(15).toString('hex');
  c.validity.notBefore=new Date(Date.now()-60000);
  c.validity.notAfter=new Date(Date.now()+86400000);
  c.setSubject([{name:'commonName',value:ip}]);
  c.setIssuer(c.subject.attributes);
  c.setExtensions([{name:'subjectAltName',altNames:[{type:7,ip}]},{name:'extKeyUsage',serverAuth:true}]);
  c.sign(forge.pki.privateKeyFromPem(privateKey),forge.md.sha256.create());
  return {key:privateKey,cert:forge.pki.certificateToPem(c)};
}

export function ipadShare({projects,ai,dataDir,root}) {
  let active;
  function stop(){
    if(active){clearTimeout(active.timer);active.server.close();active.server.closeAllConnections();active=null;}
  }
  function status(){
    const ips=Object.values(networkInterfaces()).flat().filter(n=>n.family==='IPv4'&&!n.internal&&
      /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.address)).map(n=>n.address)
      .sort((a,b)=>Number(b.startsWith('192.168.'))-Number(a.startsWith('192.168.')));
    return {ips,share:active?.info};
  }
  async function notes(pid,message){
    if(!/^[a-f0-9]{24}$/.test(pid))throw Error('无效项目');
    const path=join(dataDir,'ipad-'+pid+'.jsonl');
    if(message!==undefined){
      if(typeof message!=='string'||!message.trim()||message.length>2000)throw Error('笔记限 1–2000 字');
      await appendFile(path,JSON.stringify({time:Date.now(),text:message.trim()})+'\n');
    }
    const data=await readFile(path,'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e;});
    return data.trim().split('\n').filter(Boolean).slice(-100).map(x=>JSON.parse(x));
  }
  async function start({ip,projectId}){
    if(!status().ips.includes(ip))throw Error('请选择本机局域网地址');
    const project=await projects.inspect(projectId);
    const build=project.build?.id;
    if(!build)throw Error('请先编译或导入 PDF');
    await projects.pdf(projectId,build);
    const tls=certificate(ip);
    const key=randomBytes(32).toString('hex');
    const origin='https://'+ip+':48637';
    const files={'/':['public/ipad.html','text/html; charset=utf-8'],
      '/ipad.mjs':['public/ipad.mjs','text/javascript'],
      '/pdf.mjs':['node_modules/pdfjs-dist/build/pdf.min.mjs','text/javascript'],
      '/pdf.worker.mjs':['node_modules/pdfjs-dist/build/pdf.worker.min.mjs','text/javascript']};
    const server=createServer(tls,async(req,res)=>{
      res.setHeader('Cache-Control','no-store');
      res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'");
      res.setHeader('Referrer-Policy','no-referrer');
      const fail=n=>{res.writeHead(n);res.end();};
      const send=(value,type='application/json')=>{res.setHeader('Content-Type',type);res.end(type==='application/json'?JSON.stringify(value):value);};
      try{
        if(req.headers.host!==origin.slice(8)||req.headers.origin&&req.headers.origin!==origin)return fail(403);
        const url=new URL(req.url,origin),path=url.pathname;
        if(req.method==='GET'&&Object.hasOwn(files,path)){
          const [file,type]=files[path];return send(await readFile(join(root,file)),type);
        }
        if(req.headers.authorization!=='Bearer '+key||active?.server!==server)return fail(401);
        if(req.method==='POST'&&path==='/notes'){
          let s='';req.setEncoding('utf8');
          for await(const part of req){s+=part;if(s.length>2000)return fail(413);}
          if(active?.server!==server)return fail(401);
          return send(await notes(projectId,s));
        }
        if(req.method!=='GET')return fail(405);
        if(path==='/state')return send({name:project.name,history:ai.listReviews(projectId),notes:await notes(projectId)});
        if(path==='/pdf')return send(await readFile(await projects.pdf(projectId,build)),'application/pdf');
        if(path==='/round'){
          const r=ai.getReview(projectId,url.searchParams.get('id'));
          if(!r)return fail(404);
          return send({matches:r.buildId===build,reports:r.reports.map(({model,externalSource,summary,findings,issues,peerConclusion,checklistCoverage})=>
            ({model:externalSource||model,summary,items:findings?.length?findings:issues||[],peer:peerConclusion?.verdict?.text,coverage:checklistCoverage}))});
        }
        fail(404);
      }catch{fail(400);}
    });
    stop();
    await new Promise((resolve,reject)=>server.once('error',reject).listen(48637,ip,resolve));
    const link=origin+'/#'+key;
    const code=qr(0,'M');code.addData(link);code.make();
    const info={link,qr:code.createDataURL(5),name:project.name,projectId,expires:Date.now()+8*3600000,
      fingerprint:new X509Certificate(tls.cert).fingerprint256};
    active={server,info,timer:setTimeout(stop,8*3600000).unref()};
    return status();
  }
  return {status,start,stop,notes};
}