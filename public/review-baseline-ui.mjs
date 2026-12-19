import {api} from '/client.mjs';
import {byId, button, closeDialog, copy, element, input, listen, visible, workspace} from '/ui.mjs';

const selectionLimit = 6;
const pdfFile = name => /\.pdf$/i.test(name || '');
const titleWords = value => (value || '').replace(/\.pdf$/i, '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const titleKey = value => titleWords(value).join('');
const sameTitle = (left, right) => Boolean(titleKey(left) && titleKey(left) === titleKey(right));
const commonWords = new Set(['a', 'an', 'and', 'by', 'for', 'from', 'in', 'of', 'on', 'the', 'to', 'with']);
const stalePeerCodes = new Set(['PAPER_PDF_NOT_FOUND', 'PEER_SELECTION_NOT_FOUND', 'PEER_SELECTION_NO_TEXT', 'PEER_SELECTION_SELF']);

function invalidLegacyPeer(error) {
  return error.status >= 400 && error.status < 500 && (stalePeerCodes.has(error.code) || error.code === 'INVALID_INPUT' &&
    ['所选同行证据标识无效', '参考论文页码超出范围'].includes(error.message));
}

function matchLocalPaper(item, baseline, query) {
  const {title, file, excerptEn} = item;
  const method = baseline?.method;
  const labels = [title, file].flatMap(name => {
    const [prefix, ...rest] = (name || '').split(' - ');
    return method && rest.length && sameTitle(prefix, method) ? [name, rest.join(' - ')] : [name];
  });
  const expected = baseline?.publication?.title;
  if (expected && labels.some(name => sameTitle(name, expected))) return 'original';
  if (baseline?.referenceTitle && labels.some(name => sameTitle(name, baseline.referenceTitle))) return 'citation';
  if (labels.some(name => sameTitle(name, baseline?.searchQuery || query))) return 'candidate';
  const words = titleWords(method);
  if (words.length) {
    const hasMethod = value => ` ${titleWords(value).join(' ')} `.includes(` ${words.join(' ')} `);
    if (hasMethod(title) || hasMethod(file)) return 'candidate';
    if (hasMethod(excerptEn)) return 'mention';
  }
  const important = new Set(titleWords(expected || query).filter(word => !commonWords.has(word) && word.length > 2));
  const matches = new Set(titleWords(title || file).filter(word => important.has(word)));
  if (matches.size >= 3 && matches.size / important.size >= 0.65) return 'candidate';
  return baseline ? '' : 'candidate';
}

function externalLink(label, url) {
  if (typeof url !== 'string') return null;
  const target = URL.parse(url);
  if (target?.protocol !== 'https:' || target.username || target.password) return null;
  const link = element('a', 'text-button', label);
  link.href = target.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

const paperUrl = item => item.url || (/^10\.\d{4,9}\/[^\s]+$/i.test(item.doi || '')
  ? `https://doi.org/${item.doi.split('/').map(encodeURIComponent).join('/')}` : '');

function citationUrl(identifier = '') {
  const arxiv = identifier.match(/^arXiv:(\d{4}\.\d{4,5}(?:v\d+)?)$/i)?.[1];
  if (arxiv) return `https://arxiv.org/abs/${arxiv}`;
  if (/^https:\/\/openreview\.net\/forum\?id=[\w-]+$/i.test(identifier)) return identifier;
  return paperUrl({doi:identifier});
}

export function setupReviewBaselines({getProject, onManuscript, onPeer, onSelection}) {
  const control = byId('reviewBaselineBtn');
  const cached = new Map();
  const reads = new Map();
  const writes = new Map();
  const skippedMigrations = new Set();
  const peerUrl = id => `/review-baselines/peers?${new URLSearchParams({projectId:id})}`;
  let displayedProject;

  function selection(id = getProject()?.id) {
    return cached.get(id) ?? [];
  }

  function updateControl() {
    const id = getProject()?.id;
    control.disabled = !id;
    const count = selection(id).length;
    control.textContent = count ? `基线论文检索 · 已绑定 ${count} 篇` : '基线论文检索';
  }

  function cacheSelection(id, {peers}) {
    cached.set(id, peers);
    updateControl();
    return peers;
  }

  async function loadSelection(id = getProject()?.id) {
    if (!id) return [];
    if (writes.has(id)) return writes.get(id);
    if (reads.has(id)) return reads.get(id);
    const read = (async () => {
      const url = peerUrl(id);
      const key = `paperstudio.reviewPeers.${id}`;
      let found = await api(url);
      if (!found.saved) {
        let legacy;
        try { legacy = JSON.parse(localStorage.getItem(key) ?? 'null'); } catch {}
        if (Array.isArray(legacy) && legacy.length) {
          const migrate = peers => api(url, {method:'PUT', body:{peers, ifUnsaved:true}});
          const peers = legacy.filter(item => typeof item?.paperId === 'string' && /^[0-9a-f]{64}$/u.test(item.paperId))
            .slice(0, selectionLimit).map(({paperId, page, chunkId, method}) => ({paperId, page, chunkId, method}));
          try {
            found = await migrate(peers);
            if (peers.length < legacy.length) skippedMigrations.add(id);
          } catch (error) {
            if (!invalidLegacyPeer(error)) throw error;
            found = await migrate([]);
            skippedMigrations.add(id);
          }
        }
      }
      if (found.saved) localStorage.removeItem(key);
      return cacheSelection(id, found);
    })().finally(() => reads.delete(id));
    reads.set(id, read);
    return read;
  }

  function saveSelection(id, entries) {
    const peers = entries.map(({paperId, page, chunkId, method}) => ({paperId, page, chunkId, method}));
    const read = reads.get(id);
    const write = (async () => {
      await read?.catch(() => {});
      const saved = await api(peerUrl(id), {method:'PUT', body:{peers}});
      skippedMigrations.delete(id);
      return cacheSelection(id, saved);
    })().finally(() => writes.delete(id));
    writes.set(id, write);
    return write;
  }

  function refresh() {
    updateControl();
    const id = getProject()?.id;
    if (id === displayedProject) return;
    displayedProject = id;
    if (id) void loadSelection(id).catch(() => {});
  }

  function open() {
    const project = getProject();
    if (!project) return;
    let active = true;
    let selectedBaseline;
    let selectedButton;
    let localResults = [];
    let localSearchId = 0;
    let onlineSearchId = 0;
    let loaded = false;
    let saving = false;
    const current = () => active && getProject()?.id === project.id;
    const pane = element('div', 'review-baseline-window');
    const columns = element('div', 'review-baseline-columns');
    const tablePane = element('section', 'review-baseline-section');
    const tableList = element('div', 'review-baseline-list');
    const tableStatus = element('p', 'studio-note', '正在扫描本稿对比表…');
    tableStatus.setAttribute('role', 'status');
    tablePane.append(element('h3', '', '本稿表格中的方法'), tableStatus, tableList);

    const library = element('section', 'review-baseline-section');
    const query = input('', 'search', '方法名、论文标题或 DOI');
    query.id = 'reviewBaselineQuery';
    query.maxLength = 240;
    query.setAttribute('aria-label', '方法名、论文标题或 DOI');
    const reference = element('div', 'review-baseline-reference hidden');
    reference.id = 'reviewBaselineReference';
    const localStatus = element('p', 'studio-note');
    const onlineStatus = element('p', 'studio-note');
    for (const status of [localStatus, onlineStatus]) status.setAttribute('role', 'status');
    const localList = element('div', 'review-baseline-list');
    localList.id = 'reviewBaselineLocalResults';
    const onlineList = element('div', 'review-baseline-list');
    onlineList.id = 'reviewBaselineOnlineResults';
    const picked = element('div', 'review-baseline-list');
    picked.id = 'reviewBaselineSelection';
    const peerStatus = element('p', 'studio-note', '正在载入本稿同行文库…');
    peerStatus.setAttribute('role', 'status');

    async function setEntries(entries) {
      if (!current() || !loaded || saving || writes.has(project.id)) return;
      saving = true;
      renderSelection();
      renderLocal();
      try {
        const saved = await saveSelection(project.id, entries);
        if (current()) peerStatus.textContent = '';
        if (getProject()?.id === project.id) onSelection(saved.length, project.id);
      } finally {
        saving = false;
        if (current()) {
          renderSelection();
          renderLocal();
        }
      }
    }

    const bindingMethod = () => selectedBaseline?.ownMethod ? undefined : selectedBaseline?.method.slice(0, 120);

    function add(item, method = bindingMethod()) {
      const entries = selection(project.id);
      if (entries.some(entry => entry.paperId === item.id)) return;
      if (entries.length >= selectionLimit) throw new Error(`每篇稿件最多绑定 ${selectionLimit} 篇同行论文。`);
      return setEntries([...entries, {paperId: item.id, ...(method ? {method} : {})}]);
    }

    function renderSelection() {
      const entries = selection(project.id);
      if (!entries.length) {
        picked.replaceChildren(...(loaded ? [element('p', 'studio-note', '本稿尚未绑定同行论文。可搜索本地资料或导入 PDF。')] : []));
        return;
      }
      picked.replaceChildren(...entries.map(entry => {
        const row = element('div', 'review-baseline-selected');
        const title = [entry.title, entry.method].filter(Boolean).join(' · ');
        const remove = button('解除绑定', () => setEntries(selection(project.id).filter(item => item.paperId !== entry.paperId)), 'text-button');
        remove.disabled = !loaded || saving;
        remove.setAttribute('aria-label', `解除绑定 ${entry.title}`);
        const preview = button('查看原文', () => {
          closeDialog('workspaceModal');
          return onPeer({paperId:entry.paperId, title:entry.title, file:entry.file, page:entry.page ?? 1});
        }, 'text-button');
        const actions = element('div', 'review-baseline-actions');
        actions.append(preview, remove);
        row.append(element('span', '', title), actions);
        return row;
      }));
    }

    function renderLocal() {
      const selected = new Set(selection(project.id).map(entry => entry.paperId));
      const labels = {original: '原文题名匹配', citation: '引文题名匹配', candidate: '相关候选', mention: '正文提及'};
      localList.replaceChildren(...localResults.map(item => {
        const article = element('article', 'review-baseline-item');
        const actions = element('div', 'review-baseline-actions');
        const addButton = button(selected.has(item.id) ? '已绑定' : '绑定到本稿', () => add(item), 'secondary-button');
        addButton.disabled = !loaded || saving || selected.has(item.id);
        actions.append(button('查看原文', () => {
          closeDialog('workspaceModal');
          return onPeer({paperId:item.id, title:item.title, file:item.file, page:item.page, quote:item.excerptEn});
        }, 'text-button'), addButton);
        if (labels[item.match]) {
          const label = element('span', 'review-baseline-match', labels[item.match]);
          label.dataset.match = item.match;
          article.append(label);
        }
        article.append(element('h4', '', item.title || item.file), element('p', 'studio-note',
          [item.page && `第 ${item.page} 页`, item.section, item.table].filter(Boolean).join(' · ')));
        if (item.excerptEn) article.append(element('blockquote', 'review-baseline-excerpt studio-prose', item.excerptEn.slice(0, 400)));
        article.append(actions);
        return article;
      }));
    }

    async function searchLocal() {
      const request = ++localSearchId;
      const keyword = query.value.trim();
      if (!keyword) return query.focus();
      const baseline = selectedBaseline;
      localStatus.textContent = '正在搜索本地资料…';
      try {
        const lookups = [keyword];
        if (baseline?.method && !sameTitle(keyword, baseline.method)) lookups.push(baseline.method);
        const results = (await Promise.all(lookups.map(q => api(`/knowledge?${new URLSearchParams({q})}`)))).flat();
        if (!current() || request !== localSearchId) return;
        const ranks = {original: 0, citation: 1, candidate: 2, mention: 3};
        const hits = new Map();
        for (const item of results) {
          if (!pdfFile(item.file) || !item.excerptEn) continue;
          const match = matchLocalPaper(item, baseline, keyword);
          if (!match || ranks[hits.get(item.id)?.match] <= ranks[match]) continue;
          hits.set(item.id, {...item, match});
        }
        const pdfs = [...hits.values()].sort((left, right) => ranks[left.match] - ranks[right.match]).slice(0, 16);
        const enriched = await Promise.all(pdfs.map(async item => {
          if ((item.excerptEn.match(/\p{L}/gu)?.length ?? 0) >= 24) return item;
          const page = await api(`/knowledge/${encodeURIComponent(item.id)}?${new URLSearchParams({page:item.page ?? 1})}`).catch(() => null);
          return page?.excerptEn ? {...item, excerptEn:page.excerptEn} : item;
        }));
        if (!current() || request !== localSearchId) return;
        localResults = enriched;
        if (!localResults.length) localStatus.textContent = '本地资料中暂无匹配的同行 PDF。';
        else if (baseline?.publication && !localResults.some(item => item.match === 'original')) {
          localStatus.textContent = '本地资料中未找到原文。下方为候选或提及该方法的论文。';
        } else localStatus.textContent = '';
        renderLocal();
      } catch (error) {
        if (current() && request === localSearchId) localStatus.textContent = error.message;
      }
    }

    const localSearch = button('搜索本地资料', searchLocal, 'primary-button');
    const onlineSearch = button('联网查论文', async () => {
      const keyword = query.value.trim();
      if (!keyword) return query.focus();
      const request = ++onlineSearchId;
      const publication = selectedBaseline?.publication;
      onlineSearch.disabled = true;
      onlineStatus.textContent = '正在检索 Crossref 和 arXiv 公开书目…';
      onlineList.replaceChildren();
      try {
        const results = await api('/review-baselines/search', {method:'POST', body:{query:keyword}});
        if (!current() || request !== onlineSearchId) return;
        onlineStatus.textContent = results.length ? '公开书目结果。可下载 PDF 并绑定到本稿。'
          : publication ? '公开检索暂无补充记录，可直接打开上方已核对的原始论文。' : '未找到匹配的公开书目。可尝试论文标题或作者与年份。';
        for (const item of results) {
          const row = element('article', 'review-baseline-item');
          const exact = publication && (sameTitle(item.title, publication.title) ||
            item.doi && publication.doi && item.doi.toLowerCase() === publication.doi.toLowerCase());
          const label = element('span', 'review-baseline-match', exact ? '与已核对原文一致' : '书目候选');
          label.dataset.match = exact ? 'original' : 'candidate';
          const identifier = item.doi || (item.arxivId && `arXiv:${item.arxivId}`);
          const details = [...new Set([item.venue, item.year, identifier, item.source].filter(Boolean))];
          row.append(label, element('h4', '', item.title), element('p', 'studio-note', details.join(' · ')));
          const links = element('div', 'review-baseline-actions');
          const link = externalLink('打开书目来源', paperUrl(item));
          const pdf = externalLink('打开 PDF', item.pdfUrl);
          for (const action of [link, pdf]) if (action) links.append(action);
          if (links.childElementCount) row.append(links);
          onlineList.append(row);
        }
      } catch (error) {
        if (current() && request === onlineSearchId) onlineStatus.textContent = error.message;
      } finally {
        if (request === onlineSearchId) onlineSearch.disabled = false;
      }
    }, 'secondary-button', '仅使用输入框里的检索词');

    function selectBaseline(item, pressedButton) {
      selectedButton?.setAttribute('aria-pressed', 'false');
      pressedButton?.setAttribute('aria-pressed', 'true');
      selectedButton = pressedButton;
      selectedBaseline = item;
      localSearchId++;
      onlineSearchId++;
      onlineSearch.disabled = false;
      onlineStatus.textContent = localStatus.textContent = '';
      onlineList.replaceChildren();
      localResults = [];
      renderLocal();
      reference.replaceChildren();
      visible(reference, Boolean(item));
      if (!item) return;
      const {publication} = item;
      if (item.ownMethod) {
        query.value = '';
        reference.append(element('h4', '', `${item.method} · 本稿方法`), element('p', 'studio-note', '可手动输入欲查找的同行方法或论文标题。'));
        return;
      }
      query.value = (publication?.title || item.referenceTitle || item.searchQuery || item.reference || item.method).slice(0, 240);
      if (publication) {
        reference.append(element('p', 'studio-note', `${item.method} · 已核对原始论文`), element('h4', '', publication.title));
        const identifier = publication.doi || (publication.arxivId && `arXiv:${publication.arxivId}`);
        const details = [...new Set([publication.venue, publication.year, identifier, publication.source].filter(Boolean))];
        if (details.length) reference.append(element('p', 'studio-note', details.join(' · ')));
        const links = element('div', 'review-baseline-actions');
        const original = externalLink('打开原始论文', paperUrl(publication));
        const pdf = externalLink('打开 PDF', publication.pdfUrl);
        for (const link of [original, pdf]) if (link) links.append(link);
        if (links.childElementCount) reference.append(links);
      } else {
        const cited = item.referenceTitle || item.reference;
        reference.append(element('p', 'studio-note', `${item.method} · ${cited ? '本稿参考文献' : '原始论文待核对'}`));
        if (item.referenceTitle) reference.append(element('h4', '', item.referenceTitle));
        if (item.reference) reference.append(element('p', 'studio-prose', item.reference));
        const link = externalLink('打开本稿所引文献', citationUrl(item.identifier));
        if (link) reference.append(link);
        reference.append(button('复制核对任务给 Codex', () => copy(
          `请核对方法「${item.method}」对应的原始论文。优先使用会议论文集、出版社或作者发布的预印本，提供完整题名、作者、年份及 DOI 或 arXiv 链接。如有多个同名候选，请区分并标明未核对的部分。`,
        ), 'text-button'));
      }
      if (Number.isInteger(item.referencePage) && item.referencePage > 0) {
        reference.append(button(`查看本稿参考文献 · 第 ${item.referencePage} 页`, () => {
          closeDialog('workspaceModal');
          return onManuscript({page:item.referencePage, quote:item.reference || item.referenceTitle || ''});
        }, 'text-button'));
      }
    }
    const picker = input('', 'file');
    picker.id = 'reviewBaselinePdfPicker';
    picker.hidden = true;
    picker.accept = '.pdf,application/pdf';
    const importPaper = button('导入 PDF 并绑定', () => picker.click());
    importPaper.disabled = true;
    listen(picker, 'change', async () => {
      const [file] = picker.files;
      picker.value = '';
      if (!file || !current() || !loaded || saving) return;
      if (!pdfFile(file.name)) throw new Error('请选择同行论文 PDF。');
      if (selection(project.id).length >= selectionLimit) throw new Error(`每篇稿件最多绑定 ${selectionLimit} 篇同行论文。`);
      const method = bindingMethod() ?? '';
      importPaper.disabled = true;
      try {
        const item = await api(`/knowledge/import?${new URLSearchParams({name:file.name})}`, {method:'POST', body:file});
        if (!current()) return;
        if (!item.indexedChunks) throw new Error('此 PDF 暂无可检索文本。');
        await add(item, method);
      } finally {
        importPaper.disabled = false;
      }
    });
    listen(query, 'input', () => selectBaseline());
    listen(query, 'keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) return searchLocal();
    });
    const actions = element('div', 'review-baseline-actions');
    actions.append(localSearch, onlineSearch, importPaper, picker);
    library.append(element('h3', '', '本稿同行文库'), peerStatus, picked,
      element('h3', '', '检索同行论文'), query, actions,
      element('p', 'studio-note', '联网查论文只发送输入框中的检索词，来源包括 Crossref 和 arXiv。'),
      reference, localStatus, localList, onlineStatus, onlineList);
    columns.append(tablePane, library);
    pane.append(columns);
    workspace('基线论文检索', pane, {wide:true, onClose:() => { active = false; }});
    renderSelection();
    void loadSelection(project.id).then(() => {
      if (!current()) return;
      loaded = true;
      peerStatus.textContent = skippedMigrations.has(project.id) ? '旧记录中有无法迁移的绑定，可重新绑定所需论文。' : '';
      importPaper.disabled = false;
      renderSelection();
      renderLocal();
    }).catch(error => {
      if (current()) peerStatus.textContent = error.message;
    });

    if (!project.build || project.build.revision !== project.revision) {
      tableStatus.textContent = '当前项目暂无可核对的 PDF，可手动检索。';
      return;
    }
    const params = new URLSearchParams({projectId:project.id, buildId:project.build.id});
    return api(`/review-baselines?${params}`).then(({baselines}) => {
      if (!current()) return;
      tableStatus.textContent = baselines.length ? '' : '未识别到对比表中的方法，可手动输入。';
      tableList.replaceChildren(...baselines.map(item => {
        const row = element('article', 'review-baseline-item');
        const use = button(item.method, () => selectBaseline(item, use), 'text-button review-baseline-method');
        use.setAttribute('aria-pressed', 'false');
        const locate = button([item.table, `第 ${item.page} 页`].filter(Boolean).join(' · '), () => {
          closeDialog('workspaceModal');
          return onManuscript(item);
        }, 'text-button');
        row.append(use);
        const citedTitle = item.publication?.title || item.referenceTitle;
        if (citedTitle) row.append(element('p', 'review-baseline-reference-title', citedTitle));
        else if (item.ownMethod) row.append(element('p', 'studio-note', '本稿方法'));
        row.append(locate, element('p', 'studio-note studio-prose', item.quote));
        return row;
      }));
    }).catch(error => {
      if (current()) tableStatus.textContent = error.message;
    });
  }

  listen(control, 'click', open);
  refresh();
  return {selection, loadSelection, refresh};
}
