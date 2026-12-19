import {api} from '/client.mjs';
import {PdfReader} from '/pdf.mjs';
import {button, element, listen, visible} from '/ui.mjs';

export function setupReviewPeerWorkspace({manuscript}) {
  const tabs = element('div', 'review-peer-tabs hidden');
  tabs.id = 'reviewPeerTabs';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', '审稿阅读区');
  const deck = element('div', 'review-peer-deck');
  const panel = element('section', 'review-peer-panel hidden');
  panel.id = 'reviewPeerPanel';
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', 'reviewPeerTab');

  const manuscriptTab = button('本稿 PDF', showManuscript, 'review-peer-tab');
  manuscriptTab.id = 'reviewManuscriptTab';
  const peerTab = button('同行证据', () => selectTab(true), 'review-peer-tab');
  peerTab.id = 'reviewPeerTab';
  manuscriptTab.setAttribute('aria-controls', manuscript.id);
  peerTab.setAttribute('aria-controls', panel.id);
  for (const tab of [manuscriptTab, peerTab]) tab.setAttribute('role', 'tab');
  tabs.append(manuscriptTab, peerTab);

  const heading = element('h3', 'review-peer-title');
  const citation = element('p', 'review-peer-meta');
  const details = element('div', 'review-peer-citation');
  details.append(heading, citation);
  const previous = button('上一页', () => go(currentPage - 1), 'center-tool');
  const next = button('下一页', () => go(currentPage + 1), 'center-tool');
  const page = element('span', 'review-peer-page');
  const zoomOut = button('−', () => reader.setZoom(reader.zoom / 1.2), 'center-tool');
  const fit = button('适宽', () => reader.setZoom(1), 'center-tool');
  const zoomIn = button('+', () => reader.setZoom(reader.zoom * 1.2), 'center-tool');
  const close = button('关闭证据', () => { reset(); manuscriptTab.focus(); }, 'secondary-button');
  for (const [node, id] of [[previous, 'reviewPeerPreviousPage'], [next, 'reviewPeerNextPage'],
    [page, 'reviewPeerPage'], [zoomOut, 'reviewPeerZoomOut'], [zoomIn, 'reviewPeerZoomIn'], [fit, 'reviewPeerFit'], [close, 'reviewPeerClose']]) node.id = id;
  zoomOut.setAttribute('aria-label', '缩小同行 PDF');
  zoomIn.setAttribute('aria-label', '放大同行 PDF');
  fit.setAttribute('aria-label', '同行 PDF 适应宽度');
  page.setAttribute('aria-live', 'polite');
  const pageTools = element('div', 'review-peer-tools');
  pageTools.setAttribute('role', 'group');
  pageTools.setAttribute('aria-label', '同行 PDF 页码与缩放');
  pageTools.append(previous, page, next, zoomOut, fit, zoomIn);
  const header = element('header', 'review-peer-header');
  header.append(details, pageTools, close);
  const scroller = element('div', 'review-peer-scroll');
  scroller.id = 'reviewPeerScroll';
  const status = element('p', 'review-peer-status hidden');
  status.setAttribute('role', 'status');
  const excerpt = element('blockquote', 'review-peer-excerpt hidden');
  const host = element('div', 'review-peer-document');
  scroller.append(status, excerpt, host);
  panel.append(header, scroller);
  manuscript.before(tabs, deck);
  deck.append(manuscript, panel);

  let active = false;
  let selectedPeer = false;
  let evidence;
  let currentPage = 1;
  let generation = 0;
  let positioning = false;
  const reader = new PdfReader({
    host, scrollHost: scroller, sourceActions: () => false,
    onStatus: ({page: visiblePage, pages, zoom, error}) => {
      if (error) showStatus(error.message || String(error));
      if (!positioning && visiblePage) currentPage = visiblePage;
      updateTools(pages, zoom);
    },
  });

  function updateTools(pages = reader.pages.length, zoom = reader.zoom) {
    page.textContent = pages ? `第 ${currentPage} / ${pages} 页` : '—';
    fit.textContent = zoom === 1 ? '适宽' : `${Math.round(zoom * 100)}%`;
    previous.disabled = currentPage <= 1;
    next.disabled = !pages || currentPage >= pages;
    for (const control of [zoomOut, fit, zoomIn]) control.disabled = !pages;
  }

  function showStatus(message) {
    status.textContent = message;
    visible(status, Boolean(message));
  }

  function selectTab(peer) {
    selectedPeer = active && peer && Boolean(evidence);
    visible(tabs, active);
    visible(panel, active && Boolean(evidence));
    panel.classList.toggle('review-peer-suppressed', !selectedPeer);
    panel.inert = !selectedPeer;
    panel.setAttribute('aria-hidden', String(!selectedPeer));
    manuscript.classList.toggle('review-peer-suppressed', selectedPeer);
    manuscript.inert = selectedPeer;
    if (selectedPeer) manuscript.setAttribute('aria-hidden', 'true');
    else manuscript.removeAttribute('aria-hidden');
    if (active) {
      manuscript.setAttribute('role', 'tabpanel');
      manuscript.setAttribute('aria-labelledby', manuscriptTab.id);
    } else {
      manuscript.removeAttribute('role');
      manuscript.removeAttribute('aria-labelledby');
    }
    manuscriptTab.setAttribute('aria-selected', String(!selectedPeer));
    peerTab.setAttribute('aria-selected', String(selectedPeer));
    manuscriptTab.tabIndex = selectedPeer ? -1 : 0;
    peerTab.tabIndex = selectedPeer ? 0 : -1;
    peerTab.disabled = !evidence;
    if (selectedPeer) requestAnimationFrame(() => {
      if (selectedPeer) reader.resize();
    });
  }

  function showManuscript() {
    selectTab(false);
  }

  function go(requestedPage) {
    if (!reader.pages[requestedPage - 1]) return;
    currentPage = requestedPage;
    reader.jump({page: requestedPage});
    updateTools();
  }

  function reset() {
    generation++;
    evidence = undefined;
    positioning = false;
    currentPage = 1;
    reader.clear();
    peerTab.removeAttribute('title');
    showManuscript();
    updateTools();
  }

  function setActive(value) {
    active = value;
    if (active) selectTab(selectedPeer);
    else reset();
  }

  async function open(item) {
    if (!active || !item) return;
    const ticket = ++generation;
    evidence = item;
    const title = item.title || item.file || '同行论文';
    heading.textContent = title;
    peerTab.title = title;
    citation.textContent = [item.method, item.page && `引用第 ${item.page} 页`, item.table, item.section].filter(Boolean).join(' · ');
    excerpt.textContent = item.quote || '';
    const pdf = /\.pdf$/i.test(item.file || '') && item.paperId;
    visible(excerpt, !pdf && Boolean(item.quote));
    visible(pageTools, Boolean(pdf));
    visible(host, Boolean(pdf));
    selectTab(true);
    peerTab.focus({preventScroll: true});
    if (!pdf) {
      positioning = false;
      reader.clear();
      showStatus(item.quote ? '' : '当前证据没有可预览的原文。');
      return;
    }
    const url = `/knowledge/${encodeURIComponent(item.paperId)}/document`;
    if (reader.id !== url) reader.clear();
    positioning = true;
    currentPage = Number.isSafeInteger(item.page) && item.page > 0 ? item.page : 1;
    showStatus('正在加载同行 PDF…');
    updateTools();
    try {
      await reader.load({id: url, revision: 'knowledge', url}, path => api(path, {raw: true}));
      if (ticket !== generation) return;
      currentPage = Math.min(currentPage, reader.pages.length);
      showStatus('');
      if (selectedPeer) reader.resize();
      go(currentPage);
      if (item.quote) {
        const matched = await reader.locateReviewEvidence(item.quote, currentPage);
        if (ticket !== generation) return;
        if (!matched) {
          showStatus('已打开引用页，PDF 文本层未能精确匹配摘录。');
          visible(excerpt, true);
        }
      }
      updateTools();
    } catch (error) {
      if (ticket !== generation) return;
      reader.clear();
      showStatus(error.message || '无法预览同行 PDF。');
      visible(excerpt, Boolean(item.quote));
      updateTools();
    } finally {
      if (ticket === generation) positioning = false;
    }
  }

  listen(tabs, 'keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const usePeer = !peerTab.disabled && (event.key === 'End' || (event.key.startsWith('Arrow') && !selectedPeer));
    selectTab(usePeer);
    (usePeer ? peerTab : manuscriptTab).focus();
  });
  updateTools();
  selectTab(false);
  return {open, reset, setActive, showManuscript, refreshPaper: () => reader.refreshPaper?.()};
}
