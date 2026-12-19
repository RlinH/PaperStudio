const fields = [
  ['输入', 'inputTokens'],
  ['输出', 'outputTokens'],
  ['缓存命中', 'cachedInputTokens'],
];

export function formatRewriteUsage(entries) {
  return fields.map(([label, key]) => {
    const counts = entries.map(entry => entry?.[key]).filter(value => Number.isSafeInteger(value) && value >= 0);
    if (!counts.length) return label + ' 未返回';
    const millions = counts.reduce((sum, value) => sum + value, 0) / 1_000_000;
    return label + ' ' + (counts.length < entries.length ? '≥' : '') + millions.toFixed(6) + ' M';
  }).join(' · ');
}
