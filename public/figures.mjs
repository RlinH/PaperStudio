import {api} from '/client.mjs';
import {button, element, field, input, listen, select, toast, workspace} from '/ui.mjs';

export function openChartDialog(project) {
  const files = project.files.filter(file => /\.csv$/i.test(file.path));
  const panel = element('div', 'space-y-3');
  if (!files.length) {
    panel.append(element('p', 'studio-note', '在项目中添加包含列名的 CSV，再打开此窗口选择真实数据。'));
    workspace('从项目数据重绘图表', panel);
    return;
  }
  const source = select(files.map(file => [file.path, file.path]), files[0].path);
  const label = select([]);
  const metric = select([]);
  const title = input('', 'text', '使用数值列名称');
  const settings = element('div', 'studio-form');
  settings.append(field('项目 CSV', source), field('标题', title), field('标签列', label), field('数值列', metric));
  const status = element('p', 'studio-note');
  const comparison = element('div', 'grid grid-cols-2 gap-3');
  let stamp = 0;
  let hash;
  const currentInput = () => ({
    projectId: project.id, file: source.value, hash,
    options: {label: label.value, metric: metric.value, title: title.value.trim()},
  });

  async function loadSource() {
    const token = ++stamp;
    const data = await api('/figures/data', {method: 'POST', body: currentInputWithoutHash()});
    if (token !== stamp) return;
    const columns = data.columns.map(value => [value, value]);
    label.replaceChildren(...select(columns, columns[0][0]).options);
    metric.replaceChildren(...select(columns, columns[1][0]).options);
    hash = data.hash;
    status.textContent = `${source.value} · ${data.rowCount} 行`;
    comparison.replaceChildren();
  }

  function currentInputWithoutHash() {
    return {projectId: project.id, file: source.value};
  }

  const draw = button('比较柱状图与折线图', async () => {
    if (!hash) return;
    const captured = currentInput();
    const token = ++stamp;
    comparison.replaceChildren(element('p', 'studio-note', '正在从 CSV 生成…'));
    const pairs = [['bar', '柱状图'], ['line', '折线图']];
    const variants = await Promise.all(pairs.map(([kind]) => api('/figures/render', {
      method: 'POST', body: {...captured, options: {...captured.options, kind}},
    })));
    if (token !== stamp) return;
    comparison.replaceChildren(...variants.map(({svg}, index) => {
      const [kind, name] = pairs[index];
      const card = element('section', 'apple-card p-2 space-y-2');
      const picture = element('img', 'w-full rounded-lg');
      picture.alt = name;
      const pictureUrl = URL.createObjectURL(new Blob([svg], {type: 'image/svg+xml'}));
      picture.src = pictureUrl;
      picture.addEventListener('load', () => URL.revokeObjectURL(pictureUrl), {once: true});
      const exportButton = button('导出 SVG 和来源', async () => {
        const response = await api('/figures/export', {method: 'POST', body: {...captured, options: {...captured.options, kind}}, raw: true});
        const url = URL.createObjectURL(await response.blob());
        const link = element('a');
        link.href = url;
        link.download = `${kind}-figure.zip`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }, 'text-button');
      const heading = element('div', 'studio-row');
      heading.append(element('strong', '', name), exportButton);
      card.append(heading, picture);
      return card;
    }));
  }, 'primary-button');
  listen(source, 'change', loadSource);
  const actions = element('div', 'studio-row');
  actions.append(status, draw);
  panel.append(settings, actions, comparison);
  workspace('从项目数据重绘图表', panel, {wide: true});
  loadSource().catch(failure => toast(failure.message, true));
}
