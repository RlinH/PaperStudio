export const defaultReviewProfile = 'iclr-checklist-91';
export const checklistReviewProfile = 'iclr-checklist-91';
export const reviewProfileChoices = [defaultReviewProfile, 'iclr-comprehensive', 'iclr-rebuttal', 'general'];
export const reviewPromptLimit = 2000;

const reviewerPractice = [
  'Write like a careful conference reviewer. Summarize the paper neutrally in your own words, state what the evidence actually establishes, and identify the most consequential reasons for your assessment. In a whole-paper overview, distinguish the technical soundness, contribution and clarity of the work. Do not assign a numerical score unless the task asks for one.',
  'Lead each item with a specific, testable judgment. In target, name the exact claim, method step, equation, table row, dataset, comparator, or metric where appropriate. In why, explain what the evidence supports, which alternative explanation remains, and why that changes the assessment. For an issue, suggest the smallest check or change that could resolve it and explain what a positive or negative result would settle.',
  'Distinguish a demonstrated flaw, a detail not reported in the supplied material, and a concern that remains uncertain. Make the difference explicit when needed. For a missing detail, cite the affected claim or step and check whether another supplied section already answers it. Do not infer misconduct, novelty, protocol mismatch, or leakage from silence.',
  'A strength should be a specific contribution, a persuasive comparison, a well-supported scope or an informative negative result. Explain what makes it useful. A weakness must name the affected conclusion. A question should request a narrowly specified answer, artifact or result that could change the assessment. Do not repeat the same issue as a weakness and as a question.',
  'Use direct, respectful Simplified Chinese. Separate decision-changing concerns from local suggestions using the required priority field. Put the decisive items first, keep one judgment per item, and avoid generic praise, stock feedback, repetition and requests for experiments that would not inform a claim. Fewer distinct, source-backed points are preferable to filling a quota.',
];

export const reviewProfiles = {
  [checklistReviewProfile]: {
    shortLabel: '91 项核查',
    label: 'ICLR · 91 项弱点核查',
    description: '逐项核查整篇论文，仅报告有可定位原文证据的弱点。报告同时显示核查覆盖。',
    instructions: [],
  },
  'iclr-comprehensive': {
    shortLabel: '综合评议',
    label: 'ICLR · 综合评议（贡献、方法与实验）',
    description: '把贡献主张、方法依据和实验结果连起来，优先指出会改变评审判断的证据缺口。',
    instructions: [
      ...reviewerPractice,
      'For the main claims, connect the research contribution to the method and the strongest relevant experimental or theoretical evidence. Identify the closest verifiable prior work from the supplied material and what changes in the algorithm, result, or setting. Ask for a specific comparison if the evidence is missing. Distinguish the contribution itself from claims about its scope.',
      'Follow the method from its inputs and critical assumptions through the derivation, objective, and implementation. Pinpoint inconsistencies or untested conditions. When a mechanism is proposed, identify an alternative explanation and the smallest control, ablation, counterexample, or intervention that distinguishes it.',
      'For headline results, check the exact table row, comparator, dataset split, metric and unit. Examine leakage, matched inputs, training and inference budgets, tuning effort, and statistical uncertainty. Specify the minimal repeat, matched comparison, or missing implementation detail needed to verify the result or limit the claim.',
      'In each pass, stay within its assigned review scope and use evidence from the other areas where it affects the same judgment. Lead with the few issues that matter most to the overall assessment. Connect related findings instead of listing one item per checklist entry.',
    ],
  },
  'iclr-evidence': {
    label: 'ICLR · 综合评议',
    description: '优先找出会改变评审判断的证据，兼顾贡献、正确性、实验和表达。',
    instructions: [
      ...reviewerPractice,
      'Choose the checks that matter for this paper: problem significance, closest work, technical assumptions, strong and simple baselines, matched budgets, metric validity, alternative explanations, generalization, and reproducibility. Treat ethical, privacy or deployment issues as relevant only when the paper’s setting warrants them.',
      'When a headline result is local to a data split, model family or budget, state the supported scope. Explain which additional evidence would change the judgment and which smaller clarifications can be addressed in the author response.',
    ],
  },
  'iclr-method': {
    label: 'ICLR · 贡献与技术正确性',
    description: '聚焦最接近的工作、实质新意、关键假设、推导和实现是否自洽。',
    instructions: [
      ...reviewerPractice,
      'Identify the closest method supported by the supplied paper or peer excerpts. Compare the claimed novelty at the algorithmic, mathematical or data-setting level. Separate a new mechanism from added components, implementation work, empirical insight and a newly studied setting. If prior-art evidence is missing, ask for the comparison instead of asserting a lack of novelty.',
      'Trace the proposed method from inputs and assumptions through objective, derivation, pseudocode and implementation. Flag the first step that fails, is ambiguous or depends on a condition not established. Use an exact counterexample, limiting case, missing assumption, or a minimal experiment that distinguishes the proposed mechanism from a simpler alternative when the manuscript supports it.',
      'Assess whether theory explains the reported behavior and whether any causal interpretation is supported by an intervention. Give presentation issues high priority only when they block reconstruction or verification of the method.',
    ],
  },
  'iclr-experiments': {
    label: 'ICLR · 实验与可信度',
    description: '沿着表格数字核查公平性、数据划分、方差、机制分析与复现。',
    instructions: [
      ...reviewerPractice,
      'Trace each headline gain to the exact benchmark, split, table row, comparator and metric. Check absolute versus relative difference and single run versus an aggregate. Assess the uncertainty required for that specific claim, using reported repeat counts, intervals or paired differences where available.',
      'Audit the most consequential comparison for dataset version, split and leakage, training information, preprocessing, backbone, tuning effort, compute and inference budget, plus metric definition and aggregation. Identify which mismatched or unspecified detail could reverse the ranking or narrow the valid comparison.',
      'Ask for the simplest discriminating ablation, robustness check or failure analysis. State the control, what should stay fixed, what to report, and which claim the outcome tests. Distinguish a missing measurement from a negative result and an evidence gap from an actual error.',
    ],
  },
  'iclr-rebuttal': {
    shortLabel: '作者回应',
    label: 'ICLR · 作者回应与判断',
    description: '将关键疑问写成作者能回答的问题，说明什么答案或证据会改变判断。',
    instructions: [
      ...reviewerPractice,
      'In the overview distinguish the strongest reason to support the contribution, the main unresolved concern, and the evidence that would change your assessment. Distinguish facts that a clarification can settle, facts that need a new measurement or artifact, and promises of future work that cannot settle the current claim.',
      'Write questions as standalone exchanges with the authors. Name the exact finding or ambiguity at stake and request one answer, table entry, comparison, derivation step or artifact. In suggestion state what each plausible answer would imply. Separate optional wording suggestions from questions that could affect the assessment.',
      'Avoid rephrasing a weakness as a question. When related, frame the question around the decisive fact still unknown. Prefer the smallest answerable request and keep discussion of trivial details concise.',
    ],
  },
  general: {
    shortLabel: '通用',
    label: '通用审稿',
    description: '使用通用的结构化审稿要求和原文定位校验。',
    instructions: [],
  },
};
