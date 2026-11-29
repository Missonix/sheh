/** Offline guard check: no .env read, provider import, artifact overwrite or network. */
import assert from 'node:assert/strict';
import { requireForegroundEvaluationModel } from './evaluation-models.ts';

for (const model of ['glm-5', 'deepseek-v4-flash', 'deepseek-v4.1-flash']) {
  assert.equal(requireForegroundEvaluationModel(model), model);
  assert.equal(requireForegroundEvaluationModel(` ${model} `), model);
}
for (const model of [undefined, '', 'deepseek-flash-v4.1', 'claude-sonnet-5', 'another-model']) {
  assert.throws(() => requireForegroundEvaluationModel(model), /Verification requires/);
}
console.log('Evaluation model guards passed: GLM-5 and historical Flash IDs retained exactly; unsupported aliases rejected; no model calls.');
