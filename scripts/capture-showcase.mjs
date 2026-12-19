// Run after npm run build. Requires Google Chrome or Microsoft Edge, and FFmpeg on PATH.
import {mkdir,stat,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {studio,workspace,stop} from '../test/fixtures.mjs';

const out=resolve('docs/media');
const width=1440, height=916;
const ffmpeg=process.env.FFMPEG_PATH || 'ffmpeg';
const probe=spawnSync(ffmpeg,['-version'],{windowsHide:true});
if (probe.status!==0) throw Error('请安装 FFmpeg 或指定 FFMPEG_PATH');
await mkdir(out,{recursive:true});
const app=await studio(await workspace('showcase-capture-'));
let browser;
try {
  const project=await app.request('/projects/showcase',{method:'POST',body:{}});
  const candidates=await app.request('/candidates?projectId='+project.id);
  const prefix=candidates[0].target.text.split(/\s+/).slice(0,4).join(' ');
  browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL || (process.platform==='win32'?'msedge':'chrome')});
  const page=await browser.newPage({viewport:{width,height},locale:'zh-CN',deviceScaleFactor:1.5});
  page.setDefaultTimeout(12000);
  await page.route('**/*',route=>route.request().url().startsWith(app.origin+'/')?route.continue():route.abort());
  await page.addInitScript(id=>localStorage.setItem('paperstudio.currentProject',id),project.id);
  await page.goto(app.origin+'/#session='+app.sessionToken);
  const find=s=>page.locator(s).first();
  const wait=ms=>page.waitForTimeout(ms);
  const paragraph=page.locator('.pdf-page .textLayer span').filter({hasText:prefix}).first();
  await paragraph.waitFor();
  await page.evaluate(()=>document.fonts.ready);
  for(let i=0;i<4;i++)await find('#rightResize').press('ArrowLeft');
  await find('#rightResize').blur();
  await wait(800);

  // Headless browser screenshots omit the pointer. Follow real mouse events only in the GIFs.
  await page.evaluate(()=>{
    const pointer=document.createElement('div');
    pointer.id='recorder-pointer';
    pointer.style.cssText='position:fixed;z-index:2147483647;pointer-events:none;top:-30px;left:-30px';
    pointer.innerHTML='<svg width="22" height="26" viewBox="0 0 22 26"><path d="M2 2V21L7 16L11 24L15 22L11 14L19 14Z" stroke="white" stroke-width="1.5" fill="#141823"/></svg>';
    document.body.append(pointer);
    addEventListener('mousemove',e=>{
      pointer.style.left=e.clientX-2+'px';pointer.style.top=e.clientY-2+'px';
    },true);
    addEventListener('mousedown',()=>pointer.style.filter='drop-shadow(0 0 5px #007aff)',true);
    addEventListener('mouseup',()=>pointer.style.filter='',true);
  });

  const frames=[];
  async function snapshot(name,selector) {
    await wait(300);
    const clip=selector?await find(selector).boundingBox():undefined;
    await page.screenshot({clip,path:join(out,name+'.png'),style:'#recorder-pointer{display:none}',animations:'disabled'});
    console.log('PNG',name);
  }
  async function frame(ticks=1) {
    const png=await page.screenshot({scale:'css',animations:'disabled'});
    for(let i=0;i<ticks;i++)frames.push(png);
  }
  async function gif(name,clip={x:0,y:0,width,height}) {
    const crop=[clip.width,clip.height,clip.x,clip.y].map(Math.round).join(':');
    const filter='crop='+crop+',split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle';
    const file=join(out,name+'.gif');
    const run=spawnSync(ffmpeg,['-loglevel','error','-y','-f','image2pipe','-framerate','10','-vcodec','png','-i','-',
      '-filter_complex',filter,'-loop','0',file],{input:Buffer.concat(frames),windowsHide:true});
    if(run.status!==0)throw run.error||Error(run.stderr.toString());
    console.log('GIF',name,frames.length/10+'s',Math.round((await stat(file)).size/1024)+' KiB');
    frames.length=0;
  }

  let pos;
  async function move(x,y,steps=5) {
    const start=pos || {x,y};
    for(let i=1;i<=steps;i++){
      const t=0.5-0.5*Math.cos(i*Math.PI/steps);
      await page.mouse.move(start.x+(x-start.x)*t,start.y+(y-start.y)*t);
      await frame();
    }
    pos={x,y};
  }
  async function press(target) {
    await target.scrollIntoViewIfNeeded();
    const b=await target.boundingBox();
    await move(b.x+b.width/2,b.y+b.height/2);
    await page.mouse.down();await frame();await page.mouse.up();
    await wait(440);
  }

  await snapshot('overview');
  await find('#openApiModalBtn').click();
  await find('#apiKeysPanel input').waitFor();
  assert(await page.locator('#apiKeysPanel input[type="password"]').evaluateAll(fields=>fields.every(f=>!f.value)));
  await snapshot('api-settings','#apiModal .glass-popover');
  await find('#closeApiModalBtn').click();
  await find('#globalBilingualBtn').click();
  await find('#workspaceBody .studio-split').waitFor();
  await page.waitForFunction(()=>!document.getElementById('workspaceBody').textContent.includes('读取缓存中'));
  await snapshot('bilingual','#workspaceDialog');
  await find('#closeWorkspaceBtn').click();
  await paragraph.scrollIntoViewIfNeeded();
  const line=await paragraph.boundingBox();
  const y=line.y+line.height/2;
  await frame(9);
  await move(line.x+1,y,2);
  await page.mouse.down();
  await move(line.x+line.width-3,y,8);
  await page.mouse.up();
  await find('#translationCacheState').waitFor();
  await wait(400);
  assert.match(await find('#translationCacheState').textContent(),/已缓存|缓存命中/);
  await frame(24);
  await snapshot('translation');
  const pdf=await find('.pdf-page').boundingBox();
  const pop=await find('#translationPopover').boundingBox();
  await gif('translation',{x:pdf.x-20,y:pdf.y-18,width:width-pdf.x+20,
    height:Math.min(height-pdf.y+18,Math.max(625,pop.y+pop.height-pdf.y+45))});

  await find('#closeTransPopoverBtn').click();
  const expand=page.getByText('展开版本对比',{exact:true});
  await expand.waitFor();
  await wait(250);
  await frame(8);
  await press(expand);
  const cards=page.locator('.candidate-choice');
  assert.equal(await cards.count(),3);
  await frame(16);
  await press(page.locator('.candidate-toolbar label').filter({hasText:'显示原文'}));
  await frame(13);
  await press(cards.nth(1).locator('.candidate-select'));
  await frame(22);
  await snapshot('candidates');
  await gif('candidates');

  await find('#closeWorkspaceBtn').click();
  await find('#modeReviewBtn').click();
  const issue=find('.review-issue-title');
  await issue.waitFor();
  await wait(700);
  await frame(10);
  await press(issue);
  await find('.pdf-review-mark').waitFor();
  await wait(350);
  await frame(20);
  await snapshot('review');
  await page.keyboard.press('j');
  await wait(700);
  await frame(20);
  const reviewTop=(await find('#reviewPeerTabs').boundingBox()).y;
  const reading={x:48,y:reviewTop,width:width-48,height:height-reviewTop};
  await gif('review',reading);

  await page.locator('.review-filter-pill[data-filter="summary"]').click();
  const explanations=page.getByText('逐项查看示例判定依据',{exact:true});
  await explanations.click();
  assert.equal(await explanations.locator('..').locator('p').count(),91);
  await explanations.evaluate(node=>node.scrollIntoView({block:'center'}));
  await snapshot('review-coverage');
  await page.locator('.review-filter-pill[data-filter="all"]').click();
  await frame(7);
  await press(page.locator('.review-filter-pill').filter({hasText:'同行对照'}));
  const link=find('.review-peer-conclusions .review-peer-evidence-link');
  await link.waitFor();
  await frame(16);
  await press(link);
  await find('#reviewPeerPanel canvas').waitFor();
  await wait(850);
  await frame(24);
  await snapshot('peers');
  await gif('peers',reading);

  await find('#reviewPeerClose').click();
  const settings=find('#toggleReviewSetupBtn');
  await page.locator('.review-filter-pill[data-filter="all"]').click();
  await frame(8);
  await press(settings);
  await find('#reviewHistorySelect').waitFor();
  await snapshot('review-settings');
  const slider=find('#reviewProfileSelectSlider');
  await frame(9);
  const track=await slider.boundingBox();
  await move(track.x+track.width-8,track.y+track.height/2);
  await page.mouse.down();
  await move(track.x+track.width*2/3,track.y+track.height/2,6);
  await page.mouse.up();
  await frame(8);
  assert.equal(await slider.inputValue(),'2');
  const prompt=find('#reviewProfileSelectPrompt');
  await press(prompt.locator('..').locator('summary'));
  await press(prompt);
  for(const phrase of ['请重点核对','两篇配套实验的时间窗口','是否一致，','以及报警延迟','是否改变了结论。']){
    await page.keyboard.insertText(phrase);
    await frame(2);
  }
  await prompt.blur();
  await frame(21);
  const right=await find('#rightInspector').boundingBox();
  await gif('review-prompt',{...right,height:Math.min(right.height,620)});
  await snapshot('review-prompt');
  const other=await page.locator('#reviewHistorySelect option').filter({hasText:'综合评议'}).first().getAttribute('value');
  await find('#reviewHistorySelect').selectOption(other);
  await find('.review-issue[data-kind="strength"]').waitFor();
  await settings.click();
  await page.setViewportSize({width:1760,height:1024});
  await find('#reviewRailToggle').click();
  await wait(480);
  await find('.review-issue-title').click();
  await wait(500);
  await snapshot('review-comprehensive');

  // Keep all local directory names out of the images. Only list bundled PDFs in this isolated workspace.
  await app.request('/project-library/placements',{method:'PUT',body:{projectIds:[project.id],archived:true}});
  for(const [file,name] of [['main','When Smoothing Hides a Signal'],['peers/duration','How Long Must a Jolt Last'],['peers/lookahead','The Cost of Looking Ahead']]){
    await app.request('/projects/import-pdf?name='+encodeURIComponent(name+'.pdf'),{
      method:'POST',body:await readFile('examples/showcase/'+file+'.pdf')});
  }
  await page.setViewportSize({width,height:1136});
  await find('#projectMenuBtn').click();
  await find('#projectBatchReview').waitFor();
  assert.doesNotMatch(await find('#projectLibraryList').innerText(),/([A-Z]:\\|\/Users\/|\/home\/|\.artifacts)/i);
  await snapshot('project-menu','#workspaceDialog');
  await find('#projectSelectAll').check();
  await find('#projectBatchReview summary').click();
  await find('#projectBatchReview input[value="qwen"]').check();
  await find('#projectBatchReview input[value="deepseek"]').check();
  await find('#batchReviewTier').selectOption('1');
  await page.setViewportSize({width,height:1500});
  await snapshot('batch-review','#workspaceDialog');

} finally {
  await browser?.close();
  await stop(app.server);
}
