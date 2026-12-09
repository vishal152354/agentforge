/**
 * Free OpenRouter models (need OPENROUTER_API_KEY). The first is the main model; the rest
 * are tried in order when it's rate-limited or down. All support tool calling.
 * See current free models: https://openrouter.ai/models?max_price=0
 */
export const MODEL = "openrouter/google/gemma-4-31b-it:free";
export const FALLBACKS = [
  "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
  "openrouter/nvidia/nemotron-3.5-lightning:free",
];
