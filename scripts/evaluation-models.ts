/** Keep historical evaluations runnable without silently changing their model. */
export function requireForegroundEvaluationModel(value: string | undefined): string {
  const model = value?.trim();
  if (model !== 'glm-5' && model !== 'deepseek-v4-flash' && model !== 'deepseek-v4.1-flash') {
    throw new Error('Verification requires a configured foreground evaluation model (glm-5, deepseek-v4-flash or deepseek-v4.1-flash); no model call was sent.');
  }
  return model;
}
