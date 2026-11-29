import test from 'node:test';
import assert from 'node:assert/strict';
// Browser module exposes this pure projection so status regressions need no paid image calls.
// @ts-ignore Plain browser JavaScript module.
import { studioImageStageState, currentReplacementPending, studioTextRouteLines } from '../public/admin/studio-progress.js';

test('text progress distinguishes a billing rejection from a still-running backup and leaves old unknown causes alone',()=>{
  const job={kind:'generate',modelAttempts:[{route:'tokener/opus',startedAt:0,finishedAt:1400,status:'failed',category:'insufficient_credits',httpStatus:402},{route:'zhipu/glm',startedAt:1400,status:'running'}]};
  assert.deepEqual(studioTextRouteLines(job),['首选 · tokener/opus：服务方拒绝了本次请求的额度，HTTP 402（1 秒）','备用 · zhipu/glm：等待回复']);
  assert.deepEqual(studioTextRouteLines({kind:'generate',attemptedModelRoutes:['tokener/opus','zhipu/glm']}),[]);
});

test('route details explain a confirmed stop and preserve uncertainty for incomplete historical receipts',()=>{
  const line=(attempt:Record<string,unknown>)=>studioTextRouteLines({kind:'generate',modelAttempts:[{route:'zhipu/glm',status:'failed',...attempt}]})[0];
  assert.match(line({code:'incomplete_output',stopReason:'length'}),/达到服务方的输出上限/);
  assert.match(line({code:'incomplete_output',stopReason:'sensitive'}),/内容审核/);
  assert.match(line({code:'incomplete_stream'}),/回复流提前中断/);
  assert.match(line({code:'stream_interrupted',category:'network'}),/回复流提前中断/);
  assert.match(line({code:'missing_stop_reason'}),/服务方未返回停止原因/);
  assert.match(line({code:'unexpected_stop_reason'}),/无法识别的停止原因/);
  assert.match(line({code:'content_filtered',category:'request_rejected'}),/内容审核/);
  assert.match(line({code:'empty_response'}),/模型未返回正文/);
  assert.match(line({code:'incomplete_output'}),/回复不完整，此次未记录具体停止原因/);
  assert.match(line({code:'provider_private_detail',stopReason:'unexpected_provider_text'}),/请求失败，此次未记录具体原因$/);
});

const originalImages={turnaround:{assetId:'old-turn'},lifestyle:{assetId:'old-life'}};

test('replacement progress does not mistake the old pair for completed new images',()=>{
  const draft={revision:4,images:originalImages,jobs:[{draftRevision:4,kind:'image',status:'running',instruction:'regenerate',imageStage:'turnaround'}]};
  assert.equal(studioImageStageState(draft,'turnaround'),'running');
  assert.equal(studioImageStageState(draft,'lifestyle'),'waiting');
});

test('failed lifestyle stage preserves the successfully saved turnaround in progress',()=>{
  const draft={revision:4,images:originalImages,jobs:[{draftRevision:4,kind:'image',status:'failed',instruction:'regenerate',imageStage:'lifestyle',completedImageStages:['turnaround']}]};
  assert.equal(studioImageStageState(draft,'turnaround'),'done');
  assert.equal(studioImageStageState(draft,'lifestyle'),'failed');
});

test('queued retries and completed replacement stages remain distinct',()=>{
  const draft={revision:4,images:originalImages,jobs:[{draftRevision:4,kind:'image',status:'queued',instruction:'regenerate',imageStage:'lifestyle',completedImageStages:['turnaround']}]};
  assert.equal(studioImageStageState(draft,'turnaround'),'done');
  assert.equal(studioImageStageState(draft,'lifestyle'),'queued');
  draft.jobs[0].status='succeeded';
  assert.equal(studioImageStageState(draft,'lifestyle'),'done');
});

test('lifestyle-only regeneration keeps the original turnaround complete',()=>{
  const draft={revision:4,images:originalImages,jobs:[{draftRevision:4,kind:'image',status:'running',instruction:'regenerate_lifestyle',imageStage:'lifestyle'}]};
  assert.equal(studioImageStageState(draft,'turnaround'),'done');
  assert.equal(studioImageStageState(draft,'lifestyle'),'running');
  draft.jobs[0].status='failed';
  assert.equal(studioImageStageState(draft,'turnaround'),'done');
  assert.equal(studioImageStageState(draft,'lifestyle'),'failed');
});

test('initial creation can expose its saved turnaround while lifestyle awaits retry',()=>{
  const draft={revision:4,images:{turnaround:originalImages.turnaround,lifestyle:null},jobs:[{draftRevision:4,kind:'image',status:'failed',instruction:'',imageStage:'lifestyle'}]};
  assert.equal(studioImageStageState(draft,'turnaround'),'done');
  assert.equal(studioImageStageState(draft,'lifestyle'),'failed');
});


test('edited profiles and canceled replacement jobs do not reuse historical stage status',()=>{
  const job={draftRevision:4,kind:'image',status:'failed',instruction:'regenerate',imageStage:'lifestyle',completedImageStages:['turnaround']};
  const updated={revision:5,images:originalImages,jobs:[job]};
  assert.equal(currentReplacementPending(updated,job),false);
  assert.equal(studioImageStageState(updated,'turnaround'),'done');
  assert.equal(studioImageStageState(updated,'lifestyle'),'done');
  updated.revision=4;job.status='stale';
  assert.equal(currentReplacementPending(updated,job),false);
  assert.equal(studioImageStageState(updated,'lifestyle'),'done');
});

test('initial image generation after editing ignores missing images from obsolete replacement',()=>{
  const draft={revision:6,images:{turnaround:null,lifestyle:null},jobs:[{draftRevision:4,kind:'image',status:'failed',instruction:'regenerate_lifestyle',imageStage:'lifestyle',completedImageStages:['lifestyle']}]};
  assert.equal(currentReplacementPending(draft,draft.jobs[0]),false);
  assert.equal(studioImageStageState(draft,'turnaround'),'waiting');
  assert.equal(studioImageStageState(draft,'lifestyle'),'waiting');
});

test('failed final replacement retains both generated stage states without treating the original pair as evidence',()=>{
  const draft={revision:4,images:originalImages,jobs:[{draftRevision:4,kind:'image',status:'failed',instruction:'regenerate',imageStage:'lifestyle',completedImageStages:['turnaround','lifestyle']}]};
  assert.equal(currentReplacementPending(draft,draft.jobs[0]),true);
  assert.equal(studioImageStageState(draft,'turnaround'),'done');
  assert.equal(studioImageStageState(draft,'lifestyle'),'done');
});
