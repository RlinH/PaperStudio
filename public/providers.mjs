import { api } from '/client.mjs';
import {
  byId, button, checkbox, closeDialog, copy, element, field, formatTime,
  input, listen, select, showDialog, toast, visible,
} from '/ui.mjs';

const protocols = [
  ['gemini', 'Gemini API'],
  ['openai', 'OpenAI API'],
  ['compatible', 'OpenAI-compatible'],
  ['anthropic', 'Anthropic API'],
];
const builtinLabels = {
  qwen: 'Qwen',
  gemini: 'Gemini API',
  gpt: 'GPT',
  deepseek: 'DeepSeek',
};
const presets = [
  ['自定义 OpenAI 兼容', 'compatible', ''],
  ['Claude · Anthropic', 'anthropic', 'https://api.anthropic.com/v1'],
  ['Kimi · 月之暗面', 'compatible', 'https://api.moonshot.cn/v1'],
  ['智谱 GLM', 'compatible', 'https://open.bigmodel.cn/api/paas/v4'],
  ['豆包 · 火山方舟', 'compatible', 'https://ark.cn-beijing.volces.com/api/v3'],
  ['硅基流动', 'compatible', 'https://api.siliconflow.cn/v1'],
  ['MiniMax', 'compatible', 'https://api.minimax.cn/v1'],
  ['OpenRouter', 'compatible', 'https://openrouter.ai/api/v1'],
  ['Ollama · 本机', 'compatible', 'http://127.0.0.1:11434/v1'],
  ['OpenAI', 'openai', 'https://api.openai.com/v1'],
  ['Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta'],
  ['DeepSeek', 'compatible', 'https://api.deepseek.com/v1'],
  ['Qwen · 百炼', 'compatible', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
];
export let apiKeyProviderLabels = {...builtinLabels};
export let providers = [];

export async function refreshProviders() {
  providers = await api('/providers');
  apiKeyProviderLabels = {...builtinLabels};
  for (const row of providers) {
    if (row.id.startsWith('custom-')) apiKeyProviderLabels[row.id] = row.label;
  }
  byId('projectBatchReview')?.dispatchEvent(new Event('providerschange'));
  return providers;
}

export function translationProvider() {
  const available = providers.filter(row => row.id !== 'antigravity');
  const qwen = available.find(row => row.id === 'qwen' && row.configured);
  const preferred = localStorage.getItem('paperstudio.translation') || (qwen ? qwen.id : 'local');
  return available.find(row => row.id === preferred && row.configured)
    ?? available.find(row => row.configured)
    ?? available.find(row => row.id === preferred)
    ?? available[0];
}

export function providerName(provider) {
  return provider?.label || '翻译 Provider';
}

export function remoteProvider(provider) {
  if (provider?.id === 'antigravity') return true;
  if (!provider?.baseUrl) return false;
  const hostname = new URL(provider.baseUrl).hostname;
  return !['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

function tab(schema) {
  byId('apiTabKeys').classList.toggle('active', !schema);
  byId('apiTabSchema').classList.toggle('active', schema);
  visible(byId('apiKeysPanel'), !schema);
  visible(byId('apiSchemaPanel'), schema);
}

function modelCatalog(config, model, endpoint, saveChanges) {
  const picker = select([], '');
  picker.id = `providerModelPicker-${config.id}`;
  picker.hidden = true;
  picker.setAttribute('aria-label', 'Model ID');
  model.setAttribute('aria-label', '手动输入 Model ID');
  const control = element('div', 'space-y-1 min-w-0');
  control.append(element('span', 'block studio-note', 'Model ID'), picker, model);
  const status = element('p', 'studio-note');
  status.setAttribute('role', 'status');
  const refresh = button('刷新模型', () => refreshModels(true), 'text-button shrink-0');
  refresh.id = `refreshProviderModels-${config.id}`;
  const actions = element('div', 'studio-row');
  actions.append(status, refresh);

  picker.addEventListener('change', () => {
    model.hidden = Boolean(picker.value);
    if (picker.value) model.value = picker.value;
    else model.focus();
  });

  async function refreshModels(saveFirst = false) {
    if (refresh.disabled) return;
    refresh.disabled = true;
    status.textContent = '正在读取已保存配置的模型列表…';
    try {
      if (saveFirst) await saveChanges();
      const { models } = await api(`${endpoint}/models`);
      const current = model.value.trim();
      const options = new Set(models);
      if (current) options.add(current);
      const manual = document.activeElement === model || (!picker.hidden && !picker.value);
      const entries = [...options].map(id => [id, id]);
      entries.push(['', '手动输入 Model ID']);
      picker.replaceChildren(...select(entries, '').childNodes);
      picker.value = manual ? '' : current;
      picker.hidden = false;
      model.hidden = Boolean(picker.value);
      status.textContent = `${models.length} 个可选模型`;
    } catch (error) {
      status.textContent = `${error.message} · 可刷新重试或手动输入 Model ID`;
    } finally {
      refresh.disabled = false;
    }
  }

  const canAutoLoad = !config.id.startsWith('custom-') && config.baseUrl && (config.kind === 'compatible' || config.hasKey)
    && (!remoteProvider(config) || config.allowRemote);
  function reset() {
    picker.hidden = true;
    model.hidden = false;
    status.textContent = '';
  }
  return { control, actions, reset, load: canAutoLoad ? refreshModels : undefined };
}

function providerFields(config, draft = false) {
  const endpoint = `/providers/${encodeURIComponent(config.id)}`;
  const card = element('section', 'p-3 rounded-xl bg-white border border-black/[0.08] space-y-2');
  card.dataset.providerId = config.id;
  const heading = element('div', 'studio-row');
  const status = element('span', 'text-[10px] px-2 py-0.5 rounded-full shrink-0');
  function setStatus(label, tone) {
    status.textContent = label;
    status.className = `text-[10px] px-2 py-0.5 rounded-full shrink-0 ${tone}`;
  }
  if (config.testedAt) setStatus('连接已验证', 'bg-emerald-500/10 text-emerald-700');
  else if (config.configured) setStatus('已配置 · 待测试', 'bg-amber-500/15 text-amber-700');
  else if (config.hasKey && !config.baseUrl) setStatus('待填服务地址', 'bg-amber-500/15 text-amber-700');
  else setStatus('未配置', 'bg-black/[0.05] text-neutral-600');
  const title = element('strong', 'font-semibold', apiKeyProviderLabels[config.id] || config.label);
  heading.append(title, status);
  const credentials = input('', 'password', config.hasKey ? '已保存 · 留空以保留当前密钥' : 'API Key');
  credentials.autocomplete = 'off';
  const fields = element('div', 'studio-form');
  const kind = select(protocols, config.kind);
  const name = input(config.label);
  const baseUrl = input(config.baseUrl, 'url', 'http://127.0.0.1:11434/v1');
  const model = input(config.model, 'text', '填写实际 Model ID');
  model.id = `providerModel-${config.id}`;
  const catalog = modelCatalog(config, model, endpoint, async () => {
    if (changed()) await save();
  });
  for (const [label, control] of [['协议', kind], ['显示名称', name], ['Base URL', baseUrl]]) {
    fields.append(field(label, control));
  }
  fields.append(catalog.control);
  const extra = element('details', 'space-y-2');
  extra.append(element('summary', 'text-[#007AFF] cursor-pointer', '高级参数'));
  const advanced = element('div', 'studio-form');
  const temperature = input(config.temperature ?? '', 'number');
  temperature.min = '0';
  temperature.max = '2';
  temperature.step = '0.1';
  const maxTokens = input(config.maxTokens ?? '', 'number');
  maxTokens.min = '1';
  const timeoutMs = input(config.timeoutMs ?? '', 'number');
  timeoutMs.min = '1000';
  const concurrency = input(config.concurrency ?? 2, 'number');
  concurrency.min = '1';
  concurrency.max = '4';
  for (const [label, control] of [['Temperature', temperature], ['最大 Token', maxTokens], ['超时（ms）', timeoutMs], ['并行请求数', concurrency]]) {
    advanced.append(field(label, control));
  }
  extra.append(advanced);
  const remote = checkbox('允许此 Provider 接收经确认的外部请求', config.allowRemote);
  const clear = checkbox('移除已保存的密钥');
  clear.label.hidden = !config.hasKey;
  const row = element('div', 'studio-row flex-wrap');
  row.append(remote.label, clear.label);
  const report = element('p', 'studio-note');
  if (config.testedAt) report.textContent = `上次测试 ${formatTime(config.testedAt)}`;
  for (const control of [baseUrl, kind]) listen(control, 'input', () => {
    catalog.reset();
    remote.control.checked = false;
    credentials.value = '';
    report.textContent = '切换协议或地址后，请重新填写密钥并确认远程授权。';
  });

  const payload = () => ({
    kind: kind.value, label: name.value.trim(), baseUrl: baseUrl.value.trim(), model: model.value.trim(),
    ...(credentials.value ? { apiKey: credentials.value } : {}),
    ...(clear.control.checked ? { clearApiKey: true } : {}),
    allowRemote: remote.control.checked,
    concurrency: concurrency.valueAsNumber,
    ...(temperature.value !== '' ? { temperature: temperature.valueAsNumber } : {}),
    ...(maxTokens.value !== '' ? { maxTokens: maxTokens.valueAsNumber } : {}),
    ...(timeoutMs.value !== '' ? { timeoutMs: timeoutMs.valueAsNumber } : {}),
  });
  let saved = draft ? null : JSON.stringify(payload());
  const changed = () => saved !== JSON.stringify(payload());
  async function save() {
    const pending = payload();
    const { apiKey, clearApiKey, ...values } = pending;
    const result = await api(endpoint, { method: 'PUT', body: pending });
    if (credentials.value === apiKey) credentials.value = '';
    if (clearApiKey) clear.control.checked = false;
    saved = JSON.stringify(values);
    clear.label.hidden = !result.hasKey;
    credentials.placeholder = result.hasKey ? '已保存 · 留空以保留当前密钥' : 'API Key';
    setStatus(result.configured ? '已配置 · 待测试' : '未配置', 'bg-black/[0.05] text-neutral-600');
  }
  const test = button('连接测试', async () => {
    test.disabled = true;
    report.textContent = '正在检查模型接口…';
    try {
      if (changed()) await save();
      const result = await api(`${endpoint}/test`, { method: 'POST', body: {} });
      if (result.ok === false) throw new Error(result.message || '连接测试失败');
      setStatus('连接已验证', 'bg-emerald-500/10 text-emerald-700');
      report.textContent = '模型接口已响应测试请求。';
    } catch (error) {
      setStatus('测试失败', 'bg-red-500/10 text-red-700');
      report.textContent = error.message;
    } finally {
      test.disabled = false;
      await refreshProviders();
    }
  }, 'text-button');
  const testRow = element('div', 'studio-row');
  testRow.append(report, test);
  card.append(heading, fields, catalog.actions, field('系统凭据存储', credentials), row, extra, testRow);
  return { card, save, changed, name, title, loadModels: catalog.load };
}

export function setupProviderDialog(onChange) {
  let records = [];
  let translation = null;
  async function open() {
    const panel = byId('apiKeysPanel');
    panel.replaceChildren(element('p', 'studio-note', '正在读取本地配置…'));
    showDialog('apiModal');
    tab(false);
    await refreshProviders();
    const available = Object.keys(apiKeyProviderLabels)
      .map(id => providers.find(config => config.id === id)).filter(Boolean);
    records = [];
    const preset = select(presets.map(([label], i) => [String(i), label]), '0');
    preset.id = 'providerPreset';
    preset.setAttribute('aria-label', '选择接口预设');
    const add = button('添加接口', () => {
      const [label, kind, baseUrl] = presets[Number(preset.value)];
      insert({id: 'custom-' + crypto.randomUUID(), label, kind, baseUrl, model: ''}, true);
    }, 'primary-button shrink-0');
    const tools = element('div', 'studio-row');
    tools.append(preset, add);
    translation = select([], '');
    translation.id = 'translationProvider';
    const cards = element('div', 'space-y-3');
    panel.replaceChildren(tools, field('默认翻译服务', translation),
      element('p', 'studio-note', '可重复添加同一家服务。新增接口在所有档位使用已保存型号。刷新模型或测试会先保存该接口，未提供模型列表时请手动填写 Model ID。'), cards);
    function insert(config, draft = false) {
      const record = providerFields(config, draft);
      const option = new Option(record.title.textContent, config.id);
      translation.add(option);
      records.push(record);
      if (config.id.startsWith('custom-')) {
        listen(record.name, 'input', () => {
          option.text = record.title.textContent = record.name.value.trim() || '自定义接口';
        });
        const confirm = element('div', 'studio-row hidden');
        const remove = button('删除接口', () => visible(confirm, true), 'text-button');
        confirm.append(element('span', '', '移除该配置和密钥？历史记录保留。'),
          button('取消', () => visible(confirm, false)), button('确认移除', async () => {
            await api('/providers/' + encodeURIComponent(config.id), {method: 'DELETE'});
            records = records.filter(row => row !== record);
            option.remove();
            record.card.remove();
            if (localStorage.getItem('paperstudio.translation') === config.id) localStorage.removeItem('paperstudio.translation');
            await refreshProviders();
            onChange?.();
          }));
        record.card.append(remove, confirm);
      }
      if (draft) {
        cards.prepend(record.card);
        record.name.focus();
        record.name.select();
      } else cards.append(record.card);
    }
    for (const config of available) insert(config);
    const preferred = translationProvider()?.id;
    if (available.some(config => config.id === preferred)) translation.value = preferred;
    for (const record of records) void record.loadModels?.();
  }
  listen('openApiModalBtn', 'click', open);
  listen('closeApiModalBtn', 'click', () => closeDialog('apiModal'));
  listen('apiTabKeys', 'click', () => tab(false));
  listen('apiTabSchema', 'click', async () => {
    tab(true);
    const schema = byId('apiSchemaCode');
    schema.textContent = JSON.stringify(await api('/openapi.json'), null, 2);
  });
  listen('copySchemaBtn', 'click', async () => {
    if (!byId('apiSchemaCode').textContent) {
      byId('apiSchemaCode').textContent = JSON.stringify(await api('/openapi.json'), null, 2);
    }
    await copy(byId('apiSchemaCode').textContent);
  });
  listen('saveApiBtn', 'click', async () => {
    const saveButton = byId('saveApiBtn');
    saveButton.disabled = true;
    try {
      for (const record of records) if (record.changed()) await record.save();
      if (translation?.value) localStorage.setItem('paperstudio.translation', translation.value);
      await refreshProviders();
      onChange?.();
      closeDialog('apiModal');
      toast('已保存本地配置');
    } finally {
      saveButton.disabled = false;
    }
  });
  return open;
}
