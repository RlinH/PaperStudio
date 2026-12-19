import { getDocument, GlobalWorkerOptions, TextLayer } from '/vendor/pdf/build/pdf.min.mjs';
import {pdfQuoteRanges, reviewWords} from '/review-evidence.mjs';

GlobalWorkerOptions.workerSrc = '/vendor/pdf/build/pdf.worker.min.mjs';

function openPdf(data) {
  return getDocument({
    data, isEvalSupported: false, enableXfa: false,
    cMapUrl: '/vendor/pdf/cmaps/', cMapPacked: true,
    standardFontDataUrl: '/vendor/pdf/standard_fonts/', wasmUrl: '/vendor/pdf/wasm/',
    iccUrl: '/vendor/pdf/iccs/',
  });
}

export async function validateReviewPdf(file) {
  if (!file.size || file.size > 64 * 1024 * 1024) throw new Error('请选择包含内容且不超过 64 MiB 的 PDF。');
  const task = openPdf(new Uint8Array(await file.arrayBuffer()));
  try {
    const pdf = await task.promise;
    await pdf.getPage(1);
  } catch (error) {
    throw new Error(error.name === 'PasswordException' ? '请先用本地 PDF 阅读器保存一份解除密码保护的副本。' : '无法读取此 PDF，请检查文件是否完整。');
  } finally {
    await task.destroy().catch(() => {});
  }
}

const words = value => String(value || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const termsFor = block => words(block.plainText ?? block.text ?? block.latex ?? block.source);
const sameWords = (left, right) => left.length === right.length && left.every((word, index) => word === right[index]);

function clauseIndex(blocks) {
  const index = new Map();
  for (const block of blocks) {
    const tokens = termsFor(block);
    for (let offset = 0; offset <= tokens.length - 4; offset++) {
      const key = tokens.slice(offset, offset + 4).join(' ');
      const sources = index.get(key) || new Set();
      sources.add(block);
      index.set(key, sources);
    }
  }
  return index;
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text) element.textContent = text;
  return element;
}

export class PdfReader {
  constructor({host, scrollHost, onSelect, onTranslate, onRewrite, onStatus, sourceActions = () => true}) {
    Object.assign(this, {host, scrollHost, onSelect, onTranslate, onRewrite, onStatus, sourceActions});
    this.pages = [];
    this.zoom = 1;
    this.index = new Map();
    this.documentKey = null;
    this.loadVersion = 0;
    this.reviewSearch = 0;
    this.observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const slot = this.pages[Number(entry.target.dataset.page) - 1];
        if (!slot || slot.element !== entry.target) continue;
        slot.visible = entry.isIntersecting;
        if (slot.visible) this.render(slot);
        else this.evict(slot);
      }
    }, {root: scrollHost, rootMargin: '750px 0px'});
    this.resizer = new ResizeObserver(() => this.resize());
    this.resizer.observe(host);
    scrollHost.addEventListener('scroll', () => this.status(), {passive: true});
    host.addEventListener('pointerup', event => this.hit(event));
    host.addEventListener('pointermove', event => this.hover(event), {passive: true});
    host.addEventListener('pointerleave', () => this.hideTools());
    host.addEventListener('pointerdown', event => this.startPan(event));
    scrollHost.addEventListener('pointermove', event => this.movePan(event));
    scrollHost.addEventListener('lostpointercapture', event => {
      if (this.drag?.pointerId !== event.pointerId) return;
      this.drag = null;
      scrollHost.classList.remove('pdf-panning');
    });
    scrollHost.addEventListener('wheel', event => {
      if (!(event.ctrlKey || event.metaKey) || !this.pdf || !host.clientWidth) return;
      event.preventDefault();
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      const zoom = this.wheelZoom?.value ?? this.zoom;
      this.wheelZoom = {value: zoom * Math.exp(-Math.max(-160, Math.min(160, delta)) * .0025),
        point: {x: event.clientX, y: event.clientY}};
      if (this.wheelFrame) return;
      this.wheelFrame = requestAnimationFrame(() => {
        const next = this.wheelZoom;
        this.wheelFrame = null;
        this.wheelZoom = null;
        if (next) this.setZoom(next.value, next.point);
      });
    }, {passive: false});
  }

  setBlocks(blocks) {
    this.index = clauseIndex(blocks || []);
    for (const slot of this.pages) this.align(slot);
  }

  select(blockId) {
    this.selected = blockId;
    for (const slot of this.pages) this.highlight(slot);
  }

  clearReviewEvidence() {
    this.reviewSearch++;
    this.reviewEvidence = undefined;
    for (const slot of this.pages) this.highlight(slot);
  }

  async locateReviewEvidence(quote, pageNumber) {
    this.clearReviewEvidence();
    const search = this.reviewSearch;
    const pdf = this.pdf;
    const needle = reviewWords(quote);
    if (!pdf || needle.length < 5) return null;
    let match;
    const target = Number.isSafeInteger(pageNumber) ? this.pages[pageNumber - 1] : null;
    for (const slot of target ? [target] : this.pages) {
      const page = await pdf.getPage(slot.number);
      const content = await page.getTextContent();
      if (this.pdf !== pdf || search !== this.reviewSearch) return null;
      const ranges = pdfQuoteRanges(content.items.map(item => item.str), needle);
      if (!ranges.length) continue;
      if (match || ranges.length > 1) return null;
      const range = ranges[0];
      const first = content.items[range.start].transform;
      const last = content.items[range.end].transform;
      const [x, y] = page.getViewport({scale: 1}).convertToViewportPoint(first[4], (first[5] + last[5]) / 2);
      match = {page: slot.number, x, y};
    }
    if (!match) return null;
    this.reviewEvidence = {page: match.page, needle};
    this.jump({...match, center: true});
    this.highlight(this.pages[match.page - 1]);
    return match.page;
  }

  async load({id, revision, url}, fetchBytes) {
    const key = `${id}:${revision}:${url}`;
    if (this.documentKey === key) return;
    const anchor = this.id === id ? this.position() : null;
    const version = ++this.loadVersion;
    const got = await fetchBytes(url);
    if (version !== this.loadVersion) return;
    const bytes = got instanceof Response ? new Uint8Array(await got.arrayBuffer()) : new Uint8Array(got);
    const task = openPdf(bytes);
    const pdf = await task.promise;
    const first = await pdf.getPage(1);
    if (version !== this.loadVersion) {
      await task.destroy();
      return;
    }
    this.clear(false);
    Object.assign(this, {id, documentKey: key, task, pdf});
    const viewport = first.getViewport({scale: 1});
    this.baseWidth = viewport.width;
    this.baseHeight = viewport.height;
    this.pages = Array.from({length: pdf.numPages}, (_, index) => {
      const element = node('article', 'paper-sheet pdf-page');
      element.dataset.page = String(index + 1);
      element.setAttribute('aria-label', `第 ${index + 1} 页`);
      return {number: index + 1, element, epoch: 0};
    });
    this.host.replaceChildren(...this.pages.map(slot => slot.element));
    this.fitWidth = 0;
    this.resize(anchor);
    for (const slot of this.pages) this.observer.observe(slot.element);
    this.status();
  }

  clear(invalidate = true) {
    if (invalidate) this.loadVersion++;
    this.reviewSearch++;
    this.reviewEvidence = undefined;
    for (const slot of this.pages) {
      this.observer.unobserve(slot.element);
      this.evict(slot);
    }
    this.task?.destroy().catch(() => {});
    this.task = null;
    this.pdf = null;
    this.id = null;
    this.documentKey = null;
    this.pages = [];
    this.wheelZoom = null;
    this.hideTools();
    this.host.replaceChildren();
  }

  position(point) {
    const bounds = this.scrollHost.getBoundingClientRect();
    const y = point?.y ?? bounds.top;
    const x = point?.x ?? bounds.left + this.scrollHost.clientWidth / 2;
    const slot = this.pages.find(page => page.element.getBoundingClientRect().bottom > y) || this.pages.at(-1);
    if (!slot) return null;
    const rect = slot.element.getBoundingClientRect();
    return {page: slot.number, offset: (y - rect.top) / Math.max(1, rect.height),
      xOffset: (x - rect.left) / Math.max(1, rect.width), x: x - bounds.left, y: y - bounds.top};
  }

  restore(anchor) {
    if (!anchor) return;
    const slot = this.pages[Math.min(anchor.page, this.pages.length) - 1];
    if (!slot) return;
    const rect = slot.element.getBoundingClientRect();
    const bounds = this.scrollHost.getBoundingClientRect();
    this.scrollHost.scrollTop += rect.top - bounds.top + rect.height * anchor.offset - (anchor.y ?? 0);
    if (Number.isFinite(anchor.xOffset)) {
      this.scrollHost.scrollLeft += rect.left - bounds.left + rect.width * anchor.xOffset - anchor.x;
    }
  }

  resize(anchor = this.position()) {
    const width = this.host.clientWidth;
    if (!width || !this.pdf || this.fitWidth === width) return;
    this.fitWidth = width;
    for (const slot of this.pages) {
      this.size(slot);
      const visible = slot.visible;
      this.evict(slot);
      if (visible) this.render(slot);
    }
    this.restore(anchor);
  }

  paperBackground() {
    return getComputedStyle(this.host).getPropertyValue('--pdf-paper-background').trim() || '#FFFFFF';
  }

  refreshPaper() {
    const background = this.paperBackground();
    if (background === this.paperBackgroundColor) return;
    this.paperBackgroundColor = background;
    for (const slot of this.pages) {
      if (!slot.visible) continue;
      this.evict(slot);
      this.render(slot);
    }
  }

  size(slot) {
    const base = slot.base || {width: this.baseWidth, height: this.baseHeight};
    slot.scale = (this.fitWidth - 2) * this.zoom / base.width;
    slot.element.style.width = `${Math.ceil(base.width * slot.scale) + 2}px`;
    slot.element.style.height = `${Math.ceil(base.height * slot.scale) + 2}px`;
  }

  setZoom(value, point) {
    const next = Math.min(3, Math.max(0.5, Number(value) || 1));
    if (next === this.zoom) return;
    const bounds = this.scrollHost.getBoundingClientRect();
    const anchor = this.position(point ?? {y: bounds.top + Math.min(250, this.scrollHost.clientHeight / 2)});
    this.zoom = next;
    this.fitWidth = 0;
    this.resize(anchor);
    this.status();
  }

  setPan(enabled) {
    this.panMode = enabled;
    this.scrollHost.classList.toggle('pdf-pan-enabled', enabled);
    if (enabled) this.hideTools();
  }

  startPan(event) {
    if ((event.button !== 1 && !(this.panMode && event.button === 0)) || event.target.closest('button')) return;
    event.preventDefault();
    this.hideTools();
    window.getSelection()?.removeAllRanges();
    const {scrollLeft, scrollTop} = this.scrollHost;
    this.drag = {pointerId: event.pointerId, x: event.clientX, y: event.clientY, scrollLeft, scrollTop};
    this.scrollHost.classList.add('pdf-panning');
    this.scrollHost.setPointerCapture(event.pointerId);
  }

  movePan(event) {
    const drag = this.drag;
    if (drag?.pointerId !== event.pointerId) return;
    this.scrollHost.scrollLeft = drag.scrollLeft + drag.x - event.clientX;
    this.scrollHost.scrollTop = drag.scrollTop + drag.y - event.clientY;
  }

  status(status = {}) {
    const midpoint = this.reviewEvidence
      ? {y: this.scrollHost.getBoundingClientRect().top + this.scrollHost.clientHeight / 2}
      : undefined;
    this.onStatus?.({page: this.position(midpoint)?.page || 0, pages: this.pages.length, zoom: this.zoom, ...status});
  }

  evict(slot) {
    slot.epoch++;
    slot.renderTask?.cancel();
    slot.textLayer?.cancel();
    if (slot.canvas) slot.canvas.width = slot.canvas.height = 0;
    slot.element.replaceChildren();
    Object.assign(slot, {canvas: null, renderTask: null, textLayer: null, overlay: null, entries: null, matches: null, pending: false, ready: false, tools: null});
  }

  async render(slot) {
    if (slot.pending || slot.ready || !this.pdf || !this.fitWidth) return;
    slot.pending = true;
    const epoch = slot.epoch;
    try {
      const page = await this.pdf.getPage(slot.number);
      if (epoch !== slot.epoch) return;
      const position = this.position();
      slot.base = page.getViewport({scale: 1});
      this.size(slot);
      this.restore(position);
      const viewport = page.getViewport({scale: slot.scale});
      const canvas = node('canvas', 'pdf-canvas');
      const dpr = Math.min(devicePixelRatio || 1, 2, Math.sqrt(12000000 / (viewport.width * viewport.height)));
      canvas.width = Math.ceil(viewport.width * dpr);
      canvas.height = Math.ceil(viewport.height * dpr);
      canvas.setAttribute('aria-hidden', 'true');
      const text = node('div', 'textLayer');
      text.style.setProperty('--scale-factor', String(slot.scale));
      text.style.setProperty('--total-scale-factor', String(slot.scale));
      const overlay = node('div', 'pdf-highlight-layer');
      const tools = node('div', 'pdf-page-tools hidden');
      slot.element.append(canvas, text, overlay, tools);
      const textContentSource = await page.getTextContent();
      if (epoch !== slot.epoch) return;
      const textLayer = new TextLayer({textContentSource, container: text, viewport});
      const background = this.paperBackgroundColor = this.paperBackground();
      const renderTask = page.render({canvas, viewport, background, transform: [dpr, 0, 0, dpr, 0, 0]});
      Object.assign(slot, {canvas, renderTask, textLayer, overlay, tools});
      await Promise.all([renderTask.promise, textLayer.render()]);
      if (epoch !== slot.epoch) return;
      slot.entries = textLayer.textDivs.map((element, index) => ({
        element, tokens: words(textLayer.textContentItemsStr[index]),
      }));
      slot.ready = true;
      this.align(slot);
    } catch (error) {
      if (epoch === slot.epoch) this.status({error: error.message});
    } finally {
      if (epoch === slot.epoch) slot.pending = false;
    }
  }

  align(slot) {
    if (!slot.entries) return;
    const positions = slot.entries.flatMap(entry => entry.tokens.map(word => ({entry, word})));
    const votes = new Map();
    for (let offset = 0; offset <= positions.length - 4; offset++) {
      const window = positions.slice(offset, offset + 4);
      const sources = this.index.get(window.map(token => token.word).join(' '));
      if (sources?.size !== 1) continue;
      const [block] = sources;
      for (const {entry} of window) {
        const scores = votes.get(entry.element) || new Map();
        scores.set(block, (scores.get(block) || 0) + 1);
        votes.set(entry.element, scores);
      }
    }
    slot.matches = new Map();
    for (const [element, scores] of votes) {
      const ranked = [...scores].sort((a, b) => b[1] - a[1]);
      if (ranked[0][1] > (ranked[1]?.[1] || 0)) slot.matches.set(element, ranked[0][0]);
    }
    this.highlight(slot);
  }

  highlight(slot) {
    if (!slot.matches || !slot.overlay) return;
    slot.overlay.replaceChildren();
    const rect = slot.element.getBoundingClientRect();
    const rows = [];
    const marked = new Map([...slot.matches].filter(([_element, block]) => block.id === this.selected).map(([element]) => [element, false]));
    const evidence = this.reviewEvidence;
    if (evidence?.page === slot.number) {
      const ranges = pdfQuoteRanges(slot.entries.map(({element}) => element.textContent), evidence.needle);
      if (ranges.length === 1) {
        for (const {element} of slot.entries.slice(ranges[0].start, ranges[0].end + 1)) marked.set(element, true);
      }
    }
    for (const [element, review] of marked) {
      const item = element.getBoundingClientRect();
      if (!item.width || !item.height) continue;
      const row = rows.find(value => value.review === review && Math.abs(value.top - item.top) < 4 &&
        item.left <= value.right + 20 && value.left <= item.right + 20);
      if (row) {
        row.left = Math.min(row.left, item.left);
        row.right = Math.max(row.right, item.right);
        row.bottom = Math.max(row.bottom, item.bottom);
      } else rows.push({left: item.left, right: item.right, top: item.top, bottom: item.bottom, review});
    }
    for (const row of rows) {
      const mark = node('span', row.review ? 'pdf-block-mark pdf-review-mark' : 'pdf-block-mark');
      Object.assign(mark.style, {
        left: `${row.left - rect.left - 3}px`, top: `${row.top - rect.top - 2}px`,
        width: `${row.right - row.left + 5}px`, height: `${row.bottom - row.top + 2}px`,
      });
      slot.overlay.append(mark);
    }
  }

  hitDetails(event) {
    const page = event.target.closest('.pdf-page');
    if (!page || !this.host.contains(page)) return null;
    const slot = this.pages[Number(page.dataset.page) - 1];
    const bounds = page.getBoundingClientRect();
    const element = event.target.closest('.textLayer span');
    const block = slot.matches?.get(element) || null;
    const point = {page: slot.number, x: (event.clientX - bounds.left - 1) / slot.scale, y: (event.clientY - bounds.top - 1) / slot.scale};
    return {slot, element, block, point, anchor: element || page};
  }

  hit(event) {
    if (!this.sourceActions() || this.panMode || this.drag || event.target.closest('button')) return;
    const hit = this.hitDetails(event);
    if (!hit || event.button !== 0) return;
    const selected = window.getSelection();
    const selection = selected?.rangeCount && this.host.contains(selected.anchorNode) && this.host.contains(selected.focusNode)
      ? selected.toString().trim().slice(0, 15000) : '';
    let confidence = hit.block ? 'aligned' : 'low';
    if (selection && hit.block) {
      const target = words(selection);
      const source = termsFor(hit.block);
      const unique = source.reduce((count, _, index) => count + Number(sameWords(target, source.slice(index, index + target.length))), 0);
      confidence = target.length >= 4 && unique === 1 ? 'aligned' : 'low';
    }
    const range = selection ? selected.getRangeAt(0).cloneRange() : null;
    const getSelectionRect = range ? () => {
      if (!range.startContainer.isConnected || !range.endContainer.isConnected) return null;
      const rect = range.getBoundingClientRect();
      return rect.width && rect.height ? rect : null;
    } : undefined;
    const details = {block: hit.block, selection, confidence, point: hit.point, anchor: hit.anchor, getSelectionRect};
    this.onSelect?.(details);
    if (selection) this.showTools(hit, details);
  }

  hover(event) {
    if (!this.sourceActions() || this.panMode || this.drag || event.buttons ||
        event.target.closest('.pdf-page-tools') || window.getSelection()?.toString()) return;
    const hit = this.hitDetails(event);
    if (!hit?.block) {
      if (hit?.slot.tools && !hit.slot.tools.matches(':hover')) this.hideTools();
      return;
    }
    this.showTools(hit, {block: hit.block, selection: '', confidence: 'aligned', point: hit.point, anchor: hit.anchor});
  }

  showTools(hit, details) {
    const tools = hit.slot.tools;
    if (!tools) return;
    if (this.activeTools && this.activeTools !== tools) this.hideTools();
    const key = `${details.block?.id}:${details.selection}:${hit.element?.textContent}`;
    if (tools.dataset.key !== key || tools.classList.contains('hidden')) {
      tools.dataset.key = key;
      const rect = details.getSelectionRect?.() || hit.anchor.getBoundingClientRect();
      const page = hit.slot.element.getBoundingClientRect();
      tools.style.left = `${Math.max(6, Math.min(page.width - 156, rect.left - page.left))}px`;
      const above = rect.top - page.top - 26;
      tools.style.top = `${above > 3 ? above : rect.bottom - page.top + 5}px`;
      const buttons = [];
      if (details.block) {
        const translate = node('button', 'pdf-action', '译 中文弹窗');
        translate.onclick = () => this.onTranslate?.(details);
        buttons.push(translate);
      }
      if (this.onRewrite) {
        const rewrite = node('button', 'pdf-action', 'AI 重写');
        rewrite.onclick = () => this.onRewrite(details);
        buttons.push(rewrite);
      }
      tools.replaceChildren(...buttons);
    }
    tools.classList.remove('hidden');
    this.activeTools = tools;
  }

  hideTools() {
    this.activeTools?.classList.add('hidden');
    this.activeTools = null;
  }

  jump({page, x, y, center = false}) {
    const slot = this.pages[page - 1];
    if (!slot) return false;
    const offset = Number.isFinite(y) ? (y * slot.scale - (center ? 0 : 70)) / Math.max(1, slot.element.offsetHeight) : 0;
    const anchor = {page, offset: Math.max(-0.03, offset), ...(center ? {y: this.scrollHost.clientHeight / 2} : {})};
    if (Number.isFinite(x)) {
      anchor.xOffset = (x * slot.scale) / Math.max(1, slot.element.offsetWidth);
      anchor.x = this.scrollHost.clientWidth / 2;
    }
    this.restore(anchor);
    this.status();
    return true;
  }
}
