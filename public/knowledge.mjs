import { api } from '/client.mjs';
import {
  byId, button, closeDialog, confirmAction, element, icon, icons, listen, showDialog, toast, visible, workspace,
} from '/ui.mjs';
import { providerName, remoteProvider, translationProvider } from '/providers.mjs';

const citationKey = excerpt => `${excerpt.id}:${excerpt.page ?? 1}:${excerpt.chunkId ?? ''}`;

export function setupKnowledge({ getProject, showPdf, reviewEvidence, onChange }) {
  let projectId;
  let selected;
  let attached = [];
  let items = [];
  let queryId = 0;
  let searchTimer;
  let embedding;

  function pills() {
    const holder = byId('kbContextPills');
    holder.replaceChildren(...attached.map(excerpt => {
      const pill = element('span', 'inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-[#007AFF]/30 text-[10px] font-medium text-[#007AFF]');
      const remove = button('×', () => {
        attached = attached.filter(value => citationKey(value) !== citationKey(excerpt));
        persist();
      }, 'hover:text-red-500 ml-0.5', '移除参考');
      pill.append(icon('book-open', 'w-2.5 h-2.5'), element('span', 'truncate', `参考 ${excerpt.file} · p.${excerpt.page ?? 1}`), remove);
      return pill;
    }));
    icons();
  }

  function render() {
    const holder = byId('kbList');
    if (!items.length) {
      const message = byId('kbSearchInput').value.trim() ? '未找到匹配同行论文' : '导入同行论文以建立本地索引';
      holder.replaceChildren(element('p', 'text-[11px] text-neutral-400 px-2 py-2', message));
      return;
    }
    holder.replaceChildren(...items.map(excerpt => {
      const active = attached.some(value => citationKey(value) === citationKey(excerpt));
      const row = button('', () => open(excerpt), 'w-full text-left px-2 py-1.5 rounded-lg hover:bg-black/[0.05] transition flex items-center gap-2 group');
      row.title = `${excerpt.title || excerpt.file} · p.${excerpt.page ?? 1}`;
      row.append(
        icon('file-text', `w-3.5 h-3.5 shrink-0 ${active ? 'text-[#007AFF]' : 'text-neutral-400'}`),
        element('span', `min-w-0 flex-1 text-[12px] truncate ${active ? 'font-semibold text-[#007AFF]' : 'text-neutral-700'}`, excerpt.file || excerpt.title),
      );
      if (active) row.append(element('span', 'text-[9px] px-1.5 py-0.5 rounded bg-[#007AFF]/10 text-[#007AFF] font-medium shrink-0', '已引用'));
      return row;
    }));
    icons();
  }

  function persist() {
    if (projectId) localStorage.setItem(`paperstudio.references.${projectId}`, JSON.stringify(attached));
    pills();
    render();
    onChange?.();
  }

  function setProject(id) {
    projectId = id;
    try {
      attached = JSON.parse(localStorage.getItem(`paperstudio.references.${id}`) || '[]');
    } catch {
      attached = [];
    }
    pills();
    render();
  }

  async function search() {
    const call = ++queryId;
    const q = byId('kbSearchInput').value.trim();
    embedding ??= await api('/knowledge/embedding').catch(() => ({configured: false}));
    let result;
    if (q && embedding.configured) {
      try {
        result = (await api('/knowledge/search', {method: 'POST', body: {query: q, mode: 'hybrid'}})).results;
      } catch (failure) {
        if (failure.status !== 429 && call === queryId) toast(failure.message, true);
      }
    }
    result ??= await api(`/knowledge?q=${encodeURIComponent(q)}`);
    if (call !== queryId) return;
    items = result;
    render();
  }

  function renderExcerpt(excerpt) {
    const source = [excerpt.file, excerpt.pageCount > 1 ? `第 ${excerpt.page ?? 1} / ${excerpt.pageCount} 页` : `第 ${excerpt.page ?? 1} 页`, excerpt.section, excerpt.author, excerpt.year].filter(Boolean);
    byId('kbModalTitle').textContent = excerpt.title || excerpt.file;
    byId('kbModalMeta').textContent = source.join(' · ');
    byId('kbModalExcerptEn').textContent = excerpt.excerptEn || '这一页没有可提取的文本';
    byId('kbModalExcerptZh').textContent = excerpt.excerptZh || '暂无缓存译文';
    byId('kbTranslateBtn').disabled = !excerpt.excerptEn;
    byId('kbAttachBtn').disabled = !getProject() || !excerpt.excerptEn || attached.some(value => citationKey(value) === citationKey(excerpt));
  }

  async function open(excerpt) {
    selected = excerpt;
    renderExcerpt(excerpt);
    showDialog('kbModal');
    const query = new URLSearchParams({page: excerpt.page ?? 1, ...(excerpt.chunkId ? {chunkId: excerpt.chunkId} : {})});
    const loaded = await api(`/knowledge/${encodeURIComponent(excerpt.id)}?${query}`);
    if (selected !== excerpt) return;
    selected = loaded;
    renderExcerpt(loaded);
  }

  listen('kbSearchInput', 'input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => search().catch(error => toast(error.message, true)), 175);
  });
  listen('addPaperBtn', 'click', () => byId('kbPicker').click());
  listen('kbPicker', 'change', async event => {
    const files = [...event.target.files];
    event.target.value = '';
    if (!files.length) return;
    byId('addPaperBtn').disabled = true;
    let successes = 0;
    const errors = [];
    toast(`正在索引 ${files.length} 个文件…`);
    try {
      for (const file of files) {
        try {
          await api(`/knowledge/import?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
          successes++;
        } catch (error) {
          errors.push(`${file.name} · ${error.message}`);
        }
      }
      await search();
      if (errors.length) {
        const content = element('div', 'space-y-2');
        content.append(element('p', 'studio-note', `已导入 ${successes} 个文件`), ...errors.map(message => element('p', 'studio-error select-text', message)));
        workspace('导入知识库', content);
      } else toast(`已索引 ${successes} 个文件`);
    } finally {
      byId('addPaperBtn').disabled = false;
    }
  });
  listen('closeKbModalBtn', 'click', () => closeDialog('kbModal'));
  listen('kbCancelBtn', 'click', () => closeDialog('kbModal'));
  listen('kbAttachBtn', 'click', () => {
    if (!selected || !getProject()) return;
    if (!attached.some(value => citationKey(value) === citationKey(selected))) {
      const { id, page, file, title, excerptEn, chunkId } = selected;
      attached.push({ id, page: page ?? 1, file, title, excerptEn, chunkId });
      persist();
    }
    closeDialog('kbModal');
    toast('已附加当前页摘录作为改写参考');
  });
  listen('kbTranslateBtn', 'click', async () => {
    if (!selected) return;
    const provider = translationProvider();
    if (!provider?.configured) throw new Error('请先在 API 接口中配置翻译 Provider');
    const excerpt = selected;
    const allowRemote = remoteProvider(provider);
    if (allowRemote && !await confirmAction('翻译文献摘录', `将 ${excerpt.file} 第 ${excerpt.page ?? 1} 页的摘录发送给 ${providerName(provider)}。`, '发送并翻译')) return;
    const control = byId('kbTranslateBtn');
    control.disabled = true;
    try {
      const data = await api(`/knowledge/${encodeURIComponent(excerpt.id)}/translation`, {
        method: 'POST', body: { page: excerpt.page ?? 1, chunkId: excerpt.chunkId, providerId: provider.id, allowRemote },
      });
      if (selected === excerpt) {
        selected = { ...excerpt, excerptZh: data.translation };
        renderExcerpt(selected);
      }
      toast(data.cacheHit ? '已读取本地译文缓存' : '已翻译并缓存摘录');
    } finally {
      control.disabled = false;
    }
  });
  listen('kbReadBtn', 'click', async () => {
    const excerpt = selected;
    if (!excerpt) return;
    closeDialog('kbModal');
    const review = reviewEvidence?.(excerpt);
    if (review) return review;
    if (/\.pdf$/i.test(excerpt.file)) {
      await showPdf(`${excerpt.title || excerpt.file} · 第 ${excerpt.page ?? 1} 页`,
        `/knowledge/${encodeURIComponent(excerpt.id)}/document`, excerpt.page ?? 1);
    } else {
      const content = element('div', 'space-y-2 select-text');
      content.append(element('p', 'studio-note', excerpt.source || excerpt.file), element('p', 'studio-prose', excerpt.excerptEn));
      workspace('已索引原文', content);
    }
  });
  return { search, setProject, references: () => attached.map(({ id, page, chunkId }) => ({ id, page, chunkId })), context: () => [...attached] };
}
