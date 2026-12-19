import {randomUUID} from 'node:crypto';
import {mkdir, copyFile, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {reviewLocator} from './review.mjs';
import {groundChecklistReview} from './review-checklist.mjs';
import {iclrChecklist91} from '../public/review-checklist-91.mjs';

const rewrites = [
  ['精简叙述', 'A parcel monitor records a sudden jolt. A drop and a sensor slip can produce the same spike. The monitor must detect real impacts while limiting false alarms.',
    '包裹监测器记录到一次突发震动。包裹跌落和传感器滑动可能产生相同的尖峰。监测器既要检出真实冲击，也要控制误报。','合并两个设问，直接点明检测目标。'],
  ['突出问题', 'Did the parcel fall, or did the sensor slip? Either event can produce a single high reading. To tune the monitor, an engineer must measure both false alarms and missed impacts.',
    '是包裹跌落了，还是传感器滑动了？两者都可能产生单个高读数。工程师调校监测器时，必须同时衡量误报和漏检。','保留设问，用读者的疑问引出两项评价指标。'],
  ['强调代价', 'A single high reading from a parcel monitor can indicate either a real impact or a sensor slip. Suppressing such readings may reduce false alarms at the cost of missing a dropped parcel.',
    '包裹监测器的一个高读数既可能代表真实冲击，也可能来自传感器滑动。抑制这些读数可能减少误报，却也可能漏掉包裹跌落。','从抑制尖峰的实际代价切入，为后文实验铺垫。'],
];

function reports(project, pages, evidence, notes) {
  const locate = reviewLocator(project.blocks, pages);
  function anchor(quote) {
    const location = locate(quote);
    if (!location?.page) throw Error('示例原文定位失败 · ' + quote);
    return {quote, location};
  }
  const result = anchor('The trailing median returns zero at every step. It removes both artifacts and erases the impact.');
  const window = anchor('The other monitors take the mean or the median of the current reading and the previous two.');
  const trace = anchor('The true value is 6 at step 10 and zero elsewhere.');
  const threshold = anchor('An alarm fires whenever the reported value reaches or exceeds 4.');
  const common = {
    providerId: 'showcase', provider: '教学示例', model: '预置评议', issues: [],
    summary: '这是一篇用合成信号演示评价指标局限的短文。滤波器降低了平均误差，却漏报了唯一一次冲击。以下预置意见供练习定位和对照，不代表真实会议评审。',
    background: {
      task: '包裹监测器要认出真正的跌落，同时忽略传感器滑动造成的假信号。',
      painPoint: '真实冲击和干扰都可能只有一个尖峰。把尖峰全抹掉，曲线会更平滑，监测器却失去了报警能力。',
      prerequisites: [{term:'平均绝对误差', explanation:'逐点计算读数偏离真值多远，再求平均。它不区分误报和漏报的代价。'},
        {term:'后向中位数', explanation:'把当前及前两个读数排序，取中间的值。'}],
      method: '在同一条合成信号上，对比原始读数、后向均值和后向中位数，再分别检查误差、命中和误报。',
    },
    claims: [{kind:'performance', claim:'平均绝对误差减半，但唯一的冲击也被过滤掉了。', conditions:'只有一个单步冲击和两个同高的干扰尖峰。',
      ...anchor('The trailing median halves the mean absolute error, yet misses the only true event.'),
      evidence:[{label:'结果 · 表 1 下方', ...result}]}],
    peerConclusion: {
      verdict:{status:'conditional', text:'本稿的三个方法看到相同的历史读数，可以直接比较。两篇配套实验改变了冲击时长或可用信息，不能拿它们更低的误差证明实时监测更好。',
        manuscriptLocation:window.location,peerEvidence:evidence},
      findings:[
        {kind:'different_dataset',status:'documented',text:'本稿的冲击只占一个时刻，时长实验把它延长到五个时刻。后向中位数能保留长冲击，但报警晚了一步。',manuscriptLocation:trace.location,peerEvidence:[evidence[0]]},
        {kind:'difference',status:'documented',text:'居中窗口把首次报警标在第 10 步，但要等到第 11 步才能输出。对实时监测而言，标记时间和发出警报的时间不同。',manuscriptLocation:window.location,peerEvidence:[evidence[1]]},
        {kind:'experiment_gap',status:'documented',text:'把两种时长放进同一张表，固定阈值和可用信息，再分别报告首次报警延迟与误报次数。',manuscriptLocation:result.location,peerEvidence:[evidence[0]]},
      ],
    },
  };
  const weaknesses = [
    {id:'ICLR-26',title:'单一冲击不足以估计实际漏检率',...trace,
      why:'所有结论来自同一条轨迹。它能说明漏检可能发生，却无法说明在真实运输中有多常见。作者在局限性中也承认了这一点。',
      suggestion:'保持干扰位置不变，分别测试短冲击和持续冲击，再报告每种条件下的命中率。'},
    {id:'ICLR-47',title:'报警阈值会改变方法排名吗？',...threshold,
      why:'均值滤波把尖峰摊薄。当前阈值下它不会报警，换一个阈值，命中和误报可能同时增加。',
      suggestion:'用同一组阈值分别测试原始读数与两种滤波器，画出命中率和误报次数的变化。'},
    {id:'ICLR-33',title:'还需要衡量报警延迟',...window,
      why:'当前时刻的输出依赖此前的读数。对持续冲击，即使最终能检出，报警也可能已经晚了。',
      suggestion:'增加首次报警相对冲击起点的延迟。漏检单独计数，避免记成零延迟。'},
  ];
  const checks = iclrChecklist91.map(({id}) => {
    const finding = weaknesses.find(item => item.id === id);
    return {id, status:notes[id].status, quote:finding?.quote, why:finding?.why, suggestion:finding?.suggestion};
  });
  const checklist = groundChecklistReview([{checks:iclrChecklist91,result:{checks}}], {blocks:project.blocks,pages});
  if (checklist.findings.length !== weaknesses.length) throw Error('示例核查证据未通过定位校验');
  for (const entry of checklist.checklistResults) entry.note = notes[entry.id].note;
  const comprehensive = [
    {kind:'strength',priority:'major',title:'用一个反例揭示平均误差的盲点',...result,
      why:'输出全为零反而能减小平均误差。作者同时列出命中与误报，让读者看到这个代价。'},
    ...weaknesses.map(({id,...item})=>({...item,kind:'weakness',priority:'major'})),
    {kind:'question',priority:'critical',title:'什么才算一次有效报警？',...threshold,
      why:'若同一次冲击连续触发多次警报，逐点计数和按事件计数会产生不同结果。',
      suggestion:'请给出连续报警的合并规则，并说明在冲击结束后才触发的报警如何计数。'},
  ];
  return [['iclr-comprehensive',{...common,findings:comprehensive}],['iclr-checklist-91',{...common,...checklist}]];
}

export async function createShowcase({root,dataDir,projects,ai,knowledge,reviewPeerLibrary}) {
  const src=join(root,'examples','showcase');
  const json=async name=>JSON.parse(await readFile(join(src,name+'.json'),'utf8'));
  const [extracted,translations,prebuiltPdf]=await Promise.all([json('extracted'),json('translations'),readFile(join(src,'main.pdf'))]);
  const folder=join(dataDir,'examples',randomUUID(),'Signal');
  await mkdir(folder,{recursive:true});
  for (const file of ['main.tex','fieldnote.sty']) await copyFile(join(src,file),join(folder,file));
  const project=await projects.importFolder(folder,{name:'教学示例 · When Smoothing Hides a Signal',prebuiltPdf});
  const peers=[], evidence=[];
  for (const [key,method,quote] of [
    ['duration','冲击时长','The trailing median first reaches 6 at step 11.'],
    ['lookahead','未来读数','It assigns the first alarm to step 10 but cannot release that alarm until step 11.'],
  ]) {
    const data=extracted[key];
    const paper=await knowledge.importBytes(key+'.pdf',await readFile(join(src,'peers',key+'.pdf')),{year:null,...data});
    const ref={paperId:paper.id,method};
    peers.push(ref);
    evidence.push({...ref,title:paper.title,file:paper.file,page:1,quote});
  }
  await reviewPeerLibrary.save(project,{peers});
  for (const block of project.blocks) {
    if (Object.hasOwn(translations,block.latex)) ai.seedTranslation(project.id,block.latex,translations[block.latex]);
  }
  const block=project.blocks.find(b=>b.type==='paragraph');
  const target=await projects.target(project.id,{blockId:block.id,scope:'paragraph',baseRevision:project.revision});
  for (const [model,replacementLatex,chineseTranslation,changeSummary] of rewrites) {
    ai.submitCandidate({target,provider:'教学示例',model,replacementLatex,chineseTranslation,changeSummary});
  }
  for (const [reviewProfile,report] of reports(project,extracted.main.pages,evidence,await json('checklist'))) {
    ai.finishReview({projectId:project.id,revision:project.revision,buildId:project.build.id,scope:'paper',
      section:'教学示例',createdAt:new Date().toISOString(),reviewProfile,reports:[report]});
  }
  return project;
}
