export const modelTierLabels = ['极低', '中等', '高等', '超高'];

const preferences = {
  qwen: [
    ['qwen3.6-flash', 'qwen3.5-flash'],
    ['qwen3.8-flash', 'qwen3.7-plus', 'qwen3.7-flash', 'qwen3.6-plus'],
    ['qwen3.8-max', 'qwen3.7-max'],
    ['qwen4-max'],
  ],
  gemini: [
    ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite'],
    ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-flash-latest'],
    ['gemini-4-neon', 'gemini-3.8-pro', 'gemini-3.7-pro'],
    ['gemini-4-carbon', 'gemini-4-argon', 'gemini-pro-latest'],
  ],
  gpt: [
    ['gpt-6-luna', 'gpt-5.6-luna', 'gpt-5.4-nano', 'gpt-4o-mini'],
    ['gpt-6.1-terra', 'gpt-5.6-terra', 'gpt-5.4-mini'],
    ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.4'],
    ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-5.5'],
  ],
  deepseek: [
    ['deepseek-flash'],
    ['deepseek-flash'],
    ['deepseek-v4-pro'],
    ['deepseek-v4-pro'],
  ],
};

export function hasModelTiers(providerId) {
  return Object.hasOwn(preferences, providerId);
}

export function modelForTier(providerId, models, tier) {
  return preferences[providerId]?.[tier]?.find(model => models.includes(model)) ?? null;
}
