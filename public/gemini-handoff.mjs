import { api } from '/client.mjs';
import { byId, button, closeDialog, copy, element, field, input, toast, workspace } from '/ui.mjs';
import { buildRewritePrompt, rewriteSectionTitle } from '/rewrite-prompt.mjs';

function selectionOf(target) {
  if (!target || target.uncertain) return null;
  const scope = byId('rewriteScopeSelect').value;
  return {projectId: target.projectId, blockId: target.block.id, baseRevision: target.revision, scope,
    range: scope === 'sentence' ? target.range : undefined};
}

export async function openGeminiHandoff({getTarget, onImported}) {
  const target = getTarget();
  const selection = selectionOf(target);
  if (!selection) throw new Error('请先保存并编译项目，再选择一个已确认的重写范围。');
  const {scope, range} = selection;
  if (scope === 'artifact') throw new Error('请为 Gemini 桌面稿选择段落、选区或 Section。');
  if (scope === 'sentence' && !range) throw new Error('请在 PDF 中选择一段连续文字。');
  const prompt = buildRewritePrompt({
    sectionTitle: scope === 'section' ? rewriteSectionTitle(target.block) : undefined,
    extra: byId('agentPromptInput').value,
  });
  const pane = element('div', 'space-y-3');
  const isOpen = () => pane.isConnected && !byId('workspaceModal').classList.contains('hidden');
  pane.append(element('p', 'studio-note', '正在读取当前重写范围…'));
  workspace('Gemini 桌面稿', pane);
  let source;
  try {
    source = await api('/targets/preview', {method: 'POST', body: selection});
    if (!isOpen()) return;
    if (JSON.stringify(selectionOf(getTarget())) !== JSON.stringify(selection)) throw new Error('重写范围已变化，请重新打开 Gemini 桌面稿。');
  } catch (error) {
    if (!isOpen()) return;
    closeDialog('workspaceModal');
    throw error;
  }
  const task = [
    '请改写这段论文，保持原文语言和技术含义。保留原有 LaTeX 结构、公式、引用、标签、数字和已确认的结论。',
    '只返回一个 JSON 对象，包含 replacementLatex（可直接替换的 LaTeX）、replacementPlainText（供阅读的改写文本）、chineseTranslation（中文译文）和 changeSummary（改动摘要）。所有字段均为字符串。',
    JSON.stringify({instruction: prompt, sourceLatex: source.latex}),
  ].join('\n\n');

  const reply = element('textarea', 'form-input');
  reply.id = 'geminiDesktopReply';
  reply.rows = 8;
  reply.placeholder = '粘贴 Gemini 返回的 JSON';
  const model = input('', 'text', 'Gemini 窗口显示的型号');
  model.id = 'geminiDesktopModel';
  model.maxLength = 120;
  const actions = element('div', 'flex flex-wrap gap-2');
  actions.append(button('复制重写任务', () => copy(task)), button('打开 Gemini 桌面版', async () => {
    await api('/gemini/desktop/open', {method: 'POST'});
  }));
  const submit = button('加入候选对比', async () => {
    let result;
    try {
      const text = reply.value.trim().replace(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i, '$1');
      result = JSON.parse(text);
    } catch {
      throw new Error('请粘贴完整的 Gemini JSON 回答。');
    }
    if (typeof result?.replacementLatex !== 'string' || !result.replacementLatex.trim()) {
      throw new Error('Gemini 回答缺少有效的 replacementLatex。');
    }
    const {replacementLatex, replacementPlainText, chineseTranslation, changeSummary} = result;
    submit.disabled = true;
    try {
      const candidate = await api('/candidates', {method: 'POST', body: {...selection, source: 'gemini-desktop',
        model: model.value.trim(), replacementLatex, replacementPlainText, chineseTranslation, changeSummary}});
      if (!isOpen()) return;
      closeDialog('workspaceModal');
      toast('已加入 Gemini 桌面稿');
      await onImported(candidate);
    } finally {
      submit.disabled = false;
    }
  }, 'primary-button');
  pane.replaceChildren(element('p', 'studio-prose', '复制任务并在 Gemini 里发送，再把回答粘贴回来。任务包含下方范围的 LaTeX 和重写指令。'),
    element('p', 'studio-prose select-text bg-[#F5F5F7] rounded-lg p-2 max-h-36 overflow-auto', source.text),
    actions, field('Gemini 回答', reply), field('模型名称（可选）', model), submit);
}
