import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { appendNovel } from '../src/narrative-store.ts';
import { commitUnderstandings, initializeUnderstandingStorage, readUnderstanding, resolveUnderstandingCorrection, resolveUnderstandingSources, searchUnderstandings, syncUnderstandingFiles, understandingContext, understandingSemanticObjects, validateUnderstandingUpdates } from '../src/understanding.ts';
import { writeSemanticLink, readSemanticLinks } from '../src/semantic-store.ts';
import { collectSemanticObjects, SemanticWorker } from '../src/semantic-runtime.ts';
import { jevConfig, type JudgmentBatch, type JudgmentResult } from '../src/jev.ts';
import { ingestMemoryCandidates, setMemoryAccess } from '../src/memory-store.ts';
import { executeUnderstandingTool } from '../src/understanding-tools.ts';
import { recallReceiptIsCurrent } from '../src/recall-visibility.ts';
import type { UnderstandingCommitContext, UnderstandingUpdate } from '../src/understanding.ts';

const NOW = Date.parse('2026-09-21T08:00:00Z');
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ssai-understanding-'));
  let store = new Store(dir); initializeUnderstandingStorage(store);
  return { dir, get store() { return store; }, reopen() { store.close(); store = new Store(dir); initializeUnderstandingStorage(store); }, cleanup() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
function turn(store: Store, key: string, at = NOW): UnderstandingCommitContext {
  const eventId = store.enqueue('observation', { observations: [{ text: '看到朋友认真听完了自己的解释。', sense: 'sight' }] }, key, at).eventId;
  store.db.prepare("UPDATE events SET status='running' WHERE id=?").run(eventId);
  const sourceId = `perception:${key}`;
  appendNovel(store, { id: sourceId, at, sourceEventId: eventId, author: 'perception', kind: 'perception', text: '朋友听完了解释，然后向我道歉。', knownBy: ['character'], sourceIds: [] });
  const runId = `run:${key}`;
  store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(runId, eventId, at);
  return { runId, triggerEventId: eventId, sourceIds: [sourceId] };
}
function finish(store: Store, context: UnderstandingCommitContext, at = NOW) {
  store.db.prepare("UPDATE events SET status='done' WHERE id=?").run(context.triggerEventId);
  store.db.prepare("UPDATE runs SET status='completed',finished_at=? WHERE id=?").run(at, context.runId);
}
function accepted(store: Store, key: string, updates: UnderstandingUpdate[], at = NOW) {
  const context = turn(store, key, at);
  store.transaction(() => { commitUnderstandings(store, updates, context, at); finish(store, context, at); });
  return context;
}
const paragraph: UnderstandingUpdate = { subject: '小岚', kind: 'person', text: '今天她听完了我的解释。我先前有些防范，现在稍微放松了，仍想慢慢了解她。' };

test('recall-only understanding is excluded from automatic attention without falling back to an obsolete opinion',()=>{
  const f=fixture();try{
    f.store.set('persona',{timezone:'Asia/Shanghai'});
    accepted(f.store,'old',[{...paragraph,text:'我还不了解小岚。'}],NOW-1);
    const latest=accepted(f.store,'latest',[paragraph]);
    // Use the normal role memory ingestion path with an actual accepted thought.
    appendNovel(f.store,{id:'latest-thought',at:NOW,sourceEventId:latest.triggerEventId,author:'character',kind:'psychology',text:paragraph.text,knownBy:['character'],sourceIds:latest.sourceIds});
    ingestMemoryCandidates(f.store,[{key:'friend',kind:'impression',content:paragraph.text,confidence:.7}],{id:latest.triggerEventId,kind:'observation',body:{},createdAt:NOW},NOW);
    assert.equal(understandingContext(f.store,'小岚',NOW).subjects[0].latest,paragraph.text);
    setMemoryAccess(f.store,'friend','recall_only',NOW+1);
    assert.equal(understandingContext(f.store,'小岚',NOW+1).subjects.length,0);
    assert.equal(searchUnderstandings(f.store,{subject:'小岚'},NOW+1).total,2);
    assert.equal(readUnderstanding(f.store,{subject:'小岚',at:NOW},NOW+1).text,paragraph.text);
    setMemoryAccess(f.store,'friend','automatic',NOW+2);assert.equal(understandingContext(f.store,'小岚',NOW+2).subjects[0].latest,paragraph.text);
  }finally{f.cleanup();}
});

test('accepted subjective paragraphs survive restart and materialize independently of the transaction', () => {
  const f = fixture(); try {
    const context = turn(f.store, 'accepted');
    f.store.transaction(() => {
      assert.equal(commitUnderstandings(f.store, [paragraph], context, NOW), 1);
      assert.equal(searchUnderstandings(f.store, { subject: paragraph.subject }, NOW).total, 0, 'running output is not accepted knowledge');
      assert.equal(readdirSync(f.dir).includes('understandings'), false, 'commit has no filesystem side effect');
      finish(f.store, context);
    });
    f.reopen();
    const result = searchUnderstandings(f.store, { subject: '小岚' }, NOW);
    assert.equal(result.total, 1); assert.equal(result.entries[0].text, paragraph.text);
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(context.runId)); assert.ok(!serialized.includes(context.triggerEventId)); assert.ok(!serialized.includes(context.sourceIds[0]));
    assert.deepEqual(resolveUnderstandingSources(f.store, { subject: '小岚', passage: paragraph.text }, NOW), context.sourceIds);
    assert.equal(syncUnderstandingFiles(f.store, NOW).written, 3);
    const directory = join(f.dir, 'understandings'); const file = join(directory, readdirSync(directory).find(name => name.endsWith('.md') && name !== 'README.md')!);
    assert.equal(statSync(directory).mode & 0o777, 0o700); assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(readFileSync(file, 'utf8'), /# 对小岚的理解与感受/); assert.match(readFileSync(file, 'utf8'), /2026-09-21 16:00:00/);
  } finally { f.cleanup(); }
});

test('retries cannot count the same experience twice and rejected outer transactions leave no journal', () => {
  const f = fixture(); try {
    const context = accepted(f.store, 'repeat', [paragraph]);
    assert.equal(commitUnderstandings(f.store, [paragraph], context, NOW), 0);
    const anotherRun = 'retry:same-event';
    f.store.db.prepare("INSERT INTO runs(id,event_id,state_version,started_at,status,purpose) VALUES (?,?,0,?,'running','character')").run(anotherRun, context.triggerEventId, NOW);
    assert.equal(commitUnderstandings(f.store, [paragraph], { ...context, runId: anotherRun }, NOW), 0);
    const rejected = turn(f.store, 'rejected', NOW + 1);
    assert.throws(() => f.store.transaction(() => { commitUnderstandings(f.store, [{ ...paragraph, text: '不会保存的变化。' }], rejected, NOW + 1); throw new Error('stale state'); }), /stale state/);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM understanding_journal').get()!.n, 1);
    assert.equal(searchUnderstandings(f.store, {}, NOW + 1).total, 1);
  } finally { f.cleanup(); }
});

test('objects, kinds and experiences are independent and ambiguous exact reads fail instead of guessing', () => {
  const f = fixture(); try {
    accepted(f.store, 'people', [paragraph, { subject: '小岚', kind: 'thing', text: '这幅同名画让我感到安静。' }, { subject: '自己', kind: 'self', text: '这次我愿意解释误会，对自己坦诚沟通的能力多了一点信心。' }]);
    accepted(f.store, 'later', [{ ...paragraph, text: '她又认真听了我的意见。我更加欣赏她的耐心，但仍然不熟悉她的生活。' }], NOW + 1);
    assert.equal(searchUnderstandings(f.store, { subject: '自己' }, NOW + 1).total, 1);
    assert.equal(searchUnderstandings(f.store, { subject: '小岚', kind: 'thing' }, NOW + 1).total, 1);
    assert.throws(() => readUnderstanding(f.store, { subject: '小岚' }, NOW + 1), /多段相似经历/);
    assert.equal(readUnderstanding(f.store, { subject: '小岚', kind: 'person', at: NOW }, NOW + 1).text, paragraph.text);
    assert.equal(searchUnderstandings(f.store, { query: '耐心' }, NOW + 1).total, 1);
    assert.equal(searchUnderstandings(f.store, { query: '坦诚沟通' }, NOW + 1).entries[0].subject, '自己');
  } finally { f.cleanup(); }
});

test('search pages and exact paragraph character pages retain the original experience', () => {
  const f = fixture(); try {
    const long = '关于这次创作，我有很多新的感受。'.repeat(90) + '最重要的是那份被认真对待的安心。';
    for (let i = 0; i < 7; i++) accepted(f.store, `page-${i}`, [{ ...paragraph, text: i === 0 ? long : `第${i}次一起创作，我逐渐了解她。` }], NOW + i);
    const first = searchUnderstandings(f.store, { subject: '小岚', limit: 2 }, NOW + 6);
    accepted(f.store, 'new-during-pages', [{ ...paragraph, text: '稍后新增的一次相遇。' }], NOW + 7);
    const texts = first.entries.map(entry => entry.text); let next = first.nextOffset;
    while (next !== undefined) { const page = searchUnderstandings(f.store, { subject: '小岚', limit: 2, offset: next, asOf: first.asOf }, NOW + 7); texts.push(...page.entries.map(entry => entry.text)); next = page.nextOffset; }
    assert.equal(texts.length, 7); assert.equal(new Set(texts).size, 7);
    const found = searchUnderstandings(f.store, { query: '安心' }, NOW + 7).entries[0];
    assert.match(found.text, /安心/); assert.equal(found.truncated, true);
    let output = ''; let offset: number | undefined = 0;
    while (offset !== undefined) { const page = readUnderstanding(f.store, { subject: found.subject, passage: found.passage, at: found.at, offset, limit: 137 }, NOW + 7); output += page.text; offset = page.nextOffset; }
    assert.equal(output, long);
    assert.throws(() => readUnderstanding(f.store, { subject: '小岚', at: NOW, offset: long.length + 1 }, NOW + 7), /读取位置/);
  } finally { f.cleanup(); }
});

test('context retrieves related history together with the latest view, under a hard byte budget', () => {
  const f = fixture(); try {
    accepted(f.store, 'past', [{ ...paragraph, text: '她临时爽约，我对她是否守时有些疑虑。' }]);
    accepted(f.store, 'present', [{ ...paragraph, text: '后来几次她都提前到了，我愿意重新理解她，先前那次也许只是意外。' }], NOW + 1);
    const context = understandingContext(f.store, '爽约', NOW + 1);
    assert.equal(context.subjects.length, 1); assert.match(context.subjects[0].latest, /重新理解/);
    assert.match(context.subjects[0].recent[0].text, /爽约/);
    const small = understandingContext(f.store, '爽约', NOW + 1, { maxBytes: 128 });
    assert.equal(small.subjects.length, 0); assert.equal(small.omitted, 1);
  } finally { f.cleanup(); }
});

test('automatic understanding keeps the final clarification whole and never substitutes a misleading prefix', () => {
  const f=fixture();try{
    const mistaken='我原先以为她是在嘲笑我的作品。';
    accepted(f.store,'old-misunderstanding',[{...paragraph,text:mistaken}]);
    const text=mistaken+'我回想了当时不同的说法，也认真读过她后来的解释。'.repeat(75)+'最后我确认她说的是打印机的问题，并没有否定我的作品；之前是我误解了。';
    accepted(f.store,'clarification',[{...paragraph,text}],NOW+1);
    assert.ok(text.length>700);
    const large=understandingContext(f.store,'嘲笑',NOW+1,{maxBytes:16_000}).subjects[0];
    assert.equal(large.latest,text);assert.equal(large.latestContent,'complete');assert.match(large.latest,/之前是我误解了。$/);
    const limited=understandingContext(f.store,'嘲笑',NOW+1,{maxBytes:1000}).subjects[0];
    assert.equal(limited.latestContent,'not_loaded');assert.equal(limited.latestOriginalChars,text.length);
    assert.ok(!limited.latest.includes(mistaken));assert.equal(limited.latestPassage,undefined);assert.deepEqual(limited.recent,[]);
    assert.match(limited.latestNote!,/尚未读取.*回想完整内容/);
    assert.ok(Buffer.byteLength(JSON.stringify(limited))<=1000);
    assert.equal(readUnderstanding(f.store,{subject:limited.subject,kind:limited.kind,at:limited.latestAt,limit:4000},NOW+1).text,text);
  }finally{f.cleanup();}
});

test('a complete current conclusion fits before optional history and opens the exact full experience',()=>{
  const f=fixture();try{
    const text='起初我感到不安。'+'我们谈起很多经历，我逐渐理解了她的想法。'.repeat(100)+'现在我知道她是在担心我，不是瞧不起我。';
    const conclusion='她是在担心我，不是瞧不起我；我的不安缓和了，仍想慢慢沟通。';
    accepted(f.store,'full-conclusion',[{...paragraph,text,conclusion}]);
    const shown=understandingContext(f.store,'担心',NOW,{maxBytes:1400}).subjects[0];
    assert.equal(shown.latest,conclusion);assert.equal(shown.latestContent,'conclusion');assert.match(shown.latestNote!,/经历原文.*尚未展开/);
    const read=readUnderstanding(f.store,{subject:shown.subject,kind:shown.kind,passage:conclusion,at:shown.latestAt,limit:4000},NOW);
    assert.equal(read.text,text);assert.equal(read.conclusion,conclusion);
    assert.equal(searchUnderstandings(f.store,{query:'不安缓和'},NOW).total,1,'the complete conclusion is searchable even if it is not a literal body sentence');
  }finally{f.cleanup();}
});

test('each understanding binds only its resolved evidence and unrelated suppressed context cannot remove it',()=>{
  const f=fixture();try{
    const context=turn(f.store,'separate-sources');
    const second='source-another-person';
    appendNovel(f.store,{id:second,at:NOW,sourceEventId:context.triggerEventId,author:'perception',kind:'perception',text:'小何帮我修好了门锁。',knownBy:['character'],sourceIds:[]});
    const updates:UnderstandingUpdate[]=[
      {...paragraph,evidence:[{text:'朋友听完了解释，然后向我道歉。',source:'perception'}]},
      {subject:'小何',kind:'person',text:'他帮忙修门锁，让我觉得他善意又擅长维修。',evidence:[{text:'小何帮我修好了门锁。',source:'perception'}]},
    ];
    assert.throws(()=>commitUnderstandings(f.store,updates,context,NOW),/逐段解析/);
    const separated={...context,sourceIds:['not-an-authorized-source'],sourcesByUpdate:[context.sourceIds,[second]]};
    assert.equal(commitUnderstandings(f.store,updates,separated,NOW),2);finish(f.store,context);
    assert.deepEqual(resolveUnderstandingSources(f.store,{subject:'小岚'},NOW),context.sourceIds);
    assert.deepEqual(resolveUnderstandingSources(f.store,{subject:'小何'},NOW),[second]);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(second,'removed unrelated event',NOW+1);
    assert.equal(searchUnderstandings(f.store,{subject:'小何'},NOW+1).total,0);
    assert.equal(readUnderstanding(f.store,{subject:'小岚'},NOW+1).text,paragraph.text);
    f.reopen();assert.deepEqual(resolveUnderstandingSources(f.store,{subject:'小岚'},NOW+1),context.sourceIds);
  }finally{f.cleanup();}
});

test('invalid per-update evidence is checked before any paragraph is written',()=>{
  const f=fixture();try{
    const context=turn(f.store,'invalid-second');
    const updates=[paragraph,{...paragraph,subject:'小何'}];
    assert.throws(()=>commitUnderstandings(f.store,updates,{...context,sourcesByUpdate:[context.sourceIds]},NOW),/错位/);
    assert.throws(()=>commitUnderstandings(f.store,updates,{...context,sourcesByUpdate:[context.sourceIds,['unread']]},NOW),/未感知/);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM understanding_journal').get()!.n,0);
  }finally{f.cleanup();}
});

test('a correction keeps the original passage, marks it as a former understanding, and inherits its actual dependencies',()=>{
  const f=fixture();try{
    const oldText='我以为她在否定我的作品，所以有些防范。';
    const old=accepted(f.store,'initial-belief',[{...paragraph,text:oldText}]);
    const context=turn(f.store,'new-explanation',NOW+1);
    const updated:UnderstandingUpdate={...paragraph,text:'她说明是在担心打印质量，我重新理解了那句话，愿意再听她说。',corrects:oldText,conclusion:'她的意见不是否定我，我先前误解了她。'};
    const target=resolveUnderstandingCorrection(f.store,updated,NOW+1);
    assert.equal(target?.text,oldText);assert.deepEqual(target?.sourceIds,old.sourceIds);
    const semanticBefore=understandingSemanticObjects(f.store,NOW+1)[0].version;
    assert.equal(commitUnderstandings(f.store,[updated],{...context,sourcesByUpdate:[context.sourceIds]},NOW+1),1);
    assert.equal(readUnderstanding(f.store,{subject:'小岚',at:NOW},NOW+1).status,'historical','an unaccepted correction cannot retire an old understanding');
    finish(f.store,context,NOW+1);
    const oldRead=readUnderstanding(f.store,{subject:'小岚',at:NOW},NOW+1);
    assert.equal(oldRead.text,oldText);assert.equal(oldRead.status,'reconsidered');assert.match(oldRead.revisionNote!,/不把它当作当前结论/);
    assert.notEqual(understandingSemanticObjects(f.store,NOW+1).find(item=>item.at===NOW)!.version,semanticBefore);
    const latest=understandingContext(f.store,'作品',NOW+1).subjects[0];
    assert.equal(latest.latest,updated.conclusion);assert.equal(latest.recent[0].status,'reconsidered');
    assert.deepEqual(new Set(resolveUnderstandingSources(f.store,{subject:'小岚',at:NOW+1},NOW+1)),new Set([...old.sourceIds,...context.sourceIds]));
    assert.equal(commitUnderstandings(f.store,[updated],{...context,sourcesByUpdate:[context.sourceIds]},NOW+1),0,'the accepted correction is idempotent');
    syncUnderstandingFiles(f.store,NOW+1);
    assert.match(readFileSync(join(f.dir,'understandings',readdirSync(join(f.dir,'understandings')).find(name => name.endsWith('.md') && name !== 'README.md')!),'utf8'),/后来改变了看法/);
    f.reopen();assert.equal(readUnderstanding(f.store,{subject:'小岚',at:NOW},NOW+1).status,'reconsidered');
    // Invalidating the replacement cannot make the original misconception current again.
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(context.sourceIds[0],'withdrawn explanation',NOW+2);
    assert.equal(searchUnderstandings(f.store,{subject:'小岚'},NOW+2).total,1);
    assert.equal(understandingContext(f.store,'作品',NOW+2).subjects.length,0);
    assert.equal(readUnderstanding(f.store,{subject:'小岚',at:NOW},NOW+2).status,'reconsidered');
  }finally{f.cleanup();}
});

test('corrections cannot cross object boundaries, guess ambiguous passages or revive recall-only origins automatically',()=>{
  const f=fixture();try{
    const old=accepted(f.store,'old-view',[paragraph]);
    const context=turn(f.store,'reappraisal',NOW+1);
    const update={...paragraph,text:'我重新理解了她的善意，愿意继续相处。',corrects:paragraph.text};
    assert.throws(()=>commitUnderstandings(f.store,[{...update,subject:'小何'}],context,NOW+1),/同一对象/);
    assert.throws(()=>commitUnderstandings(f.store,[{...update,kind:'thing'}],context,NOW+1),/同一对象/);
    f.store.set('persona',{timezone:'Asia/Shanghai'});
    appendNovel(f.store,{id:'old-subjective',at:NOW,sourceEventId:old.triggerEventId,author:'character',kind:'psychology',text:paragraph.text,knownBy:['character'],sourceIds:old.sourceIds});
    ingestMemoryCandidates(f.store,[{key:'old-view',kind:'impression',content:paragraph.text,confidence:.7}],{id:old.triggerEventId,kind:'observation',body:{},createdAt:NOW},NOW);
    setMemoryAccess(f.store,'old-view','recall_only',NOW+1);
    assert.equal(commitUnderstandings(f.store,[update],{...context,sourcesByUpdate:[context.sourceIds]},NOW+1),1,'explicitly retrieved older understanding may still be reconsidered');
    finish(f.store,context,NOW+1);
    assert.equal(readUnderstanding(f.store,{subject:'小岚',at:NOW+1},NOW+1).text,update.text);
    assert.equal(understandingContext(f.store,'小岚',NOW+1).subjects.length,0,'a new source cannot launder recall-only old content into automatic attention');
    accepted(f.store,'ambiguous-1',[{...paragraph,subject:'小唐',text:'她让我愿意慢慢了解。'}],NOW+2);
    accepted(f.store,'ambiguous-2',[{...paragraph,subject:'小唐',text:'她让我愿意慢慢了解。'}],NOW+3);
    assert.throws(()=>resolveUnderstandingCorrection(f.store,{...paragraph,subject:'小唐',corrects:'愿意慢慢了解'},NOW+3),/多段旧理解/);
  }finally{f.cleanup();}
});

test('retrying an accepted clarification which quotes the former opinion is idempotent',()=>{
  const f=fixture();try{
    const oldText='她也许是不愿意理解我的想法。';
    accepted(f.store,'old-quoted-view',[{...paragraph,text:oldText}]);
    const context=turn(f.store,'quoted-correction',NOW+1);
    const update={...paragraph,corrects:oldText,text:`我先前想的是“${oldText}”后来听到解释，意识到是我误会了。`};
    assert.equal(commitUnderstandings(f.store,[update],context,NOW+1),1);finish(f.store,context,NOW+1);
    assert.equal(commitUnderstandings(f.store,[update],context,NOW+1),0);
    f.reopen();assert.equal(commitUnderstandings(f.store,[update],context,NOW+1),0);
    assert.equal(searchUnderstandings(f.store,{subject:'小岚'},NOW+1).total,2);
  }finally{f.cleanup();}
});

test('legacy journals migrate without inventing conclusions or correction history',()=>{
  const f=fixture();try{
    accepted(f.store,'legacy',[paragraph]);
    f.store.db.exec('DROP INDEX understanding_correction');
    for(const column of ['conclusion','corrects_seq','evidence'])f.store.db.exec(`ALTER TABLE understanding_journal DROP COLUMN ${column}`);
    f.reopen();
    const row=f.store.db.prepare('SELECT * FROM understanding_journal').get()!;
    assert.equal(row.text,paragraph.text);assert.equal(row.conclusion,null);assert.equal(row.corrects_seq,null);assert.equal(row.evidence,'[]');
    assert.equal(readUnderstanding(f.store,{subject:'小岚'},NOW).text,paragraph.text);
    assert.equal(understandingContext(f.store,'小岚',NOW).subjects[0].latestContent,'complete');
  }finally{f.cleanup();}
});

test('queued understanding receipts become stale after clarification even when every original source stays visible',()=>{
  const f=fixture();try{
    const text='她没有回复，我当时猜想她不愿意谈这件事。';
    accepted(f.store,'before-clarification',[{...paragraph,text}]);
    accepted(f.store,'unrelated-object',[{subject:'小何',kind:'person',text:'他擅长修理工具。'}]);
    const lookup=(tool:string,subject='小岚',now=NOW,at?:number)=>({tool,...executeUnderstandingTool(f.store,tool,{subject,...(at===undefined?{}:{at:String(at)})},now)});
    const oldRead=lookup('read_understanding'),oldSearch=lookup('search_understandings'),unrelated=lookup('read_understanding','小何');
    assert.ok(recallReceiptIsCurrent(f.store,oldRead,NOW));assert.ok(recallReceiptIsCurrent(f.store,oldSearch,NOW));
    const legacy=structuredClone(oldRead);delete (legacy.output as any).status;delete (legacy.output as any).revisionNote;
    assert.ok(recallReceiptIsCurrent(f.store,legacy,NOW));
    const clarification=accepted(f.store,'after-clarification',[{...paragraph,text:'她解释那时在坐飞机，我先前把没有回复误读成了不愿沟通。',corrects:text,conclusion:'那次未回复不能证明她不愿沟通。'}],NOW+1);
    assert.equal(recallReceiptIsCurrent(f.store,oldRead,NOW+1),false);
    assert.equal(recallReceiptIsCurrent(f.store,oldSearch,NOW+1),false);
    assert.equal(recallReceiptIsCurrent(f.store,legacy,NOW+1),false);
    assert.equal(recallReceiptIsCurrent(f.store,unrelated,NOW+1),true);
    const refreshed=lookup('read_understanding','小岚',NOW+1,NOW);
    assert.equal((refreshed.output as any).status,'reconsidered');assert.ok(recallReceiptIsCurrent(f.store,refreshed,NOW+1));
    const incomplete=structuredClone(refreshed);delete (incomplete.output as any).revisionNote;
    assert.equal(recallReceiptIsCurrent(f.store,incomplete,NOW+1),false);
    f.reopen();assert.equal(recallReceiptIsCurrent(f.store,oldRead,NOW+1),false);assert.equal(recallReceiptIsCurrent(f.store,refreshed,NOW+1),true);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(clarification.sourceIds[0],'withdrawn',NOW+2);
    assert.equal(recallReceiptIsCurrent(f.store,oldRead,NOW+2),false,'revoking a correction must not authorize a stale unqualified opinion again');
  }finally{f.cleanup();}
});

test('unread messages and omniscient narrator material cannot become understanding sources', () => {
  const f = fixture(); try {
    const context = turn(f.store, 'invisible');
    appendNovel(f.store, { id: 'npc-private', at: NOW, sourceEventId: context.triggerEventId, author: 'narrator', kind: 'npc_thought', actorId: 'npc-a', text: 'NPC其实打算欺骗角色。', knownBy: ['npc-a'], sourceIds: [] });
    assert.throws(() => commitUnderstandings(f.store, [paragraph], { ...context, sourceIds: ['npc-private'] }, NOW), /未感知/);
    const input = f.store.enqueue('user_message', { text: '尚未看到的秘密' }, 'unread', NOW).eventId;
    f.store.db.prepare("UPDATE events SET status='unread' WHERE id=?").run(input);
    const message = f.store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id) VALUES (?,0,'in','尚未看到的秘密',?,?)").run(input, NOW, input);
    f.store.db.prepare('INSERT INTO message_awareness(event_id,message_id,received_at,stage_at_arrival,decision) VALUES (?,?,?,?,?)').run(input, Number(message.lastInsertRowid), NOW, 'deep', 'deep_sleep');
    assert.throws(() => commitUnderstandings(f.store, [paragraph], { ...context, sourceIds: [`event:${input}`], currentUserEventId: input }, NOW), /未感知/);
    assert.equal(searchUnderstandings(f.store, {}, NOW).total, 0);
  } finally { f.cleanup(); }
});

test('source suppression hides derived paragraphs in tools, context and files without rewriting audit history', () => {
  const f = fixture(); try {
    const context = accepted(f.store, 'sensitive', [paragraph]);
    syncUnderstandingFiles(f.store, NOW);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(context.sourceIds[0], 'suppressed', NOW + 1);
    assert.equal(searchUnderstandings(f.store, { query: '小岚' }, NOW + 1).total, 0);
    assert.equal(understandingContext(f.store, '', NOW + 1).subjects.length, 0);
    assert.throws(() => resolveUnderstandingSources(f.store, { subject: '小岚', at: NOW }, NOW + 1), /没有找到/);
    assert.equal(syncUnderstandingFiles(f.store, NOW + 1).removed, 2);
    assert.deepEqual(readdirSync(join(f.dir, 'understandings')), ['README.md']);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM understanding_journal').get()!.n, 1);
    f.reopen(); assert.equal(searchUnderstandings(f.store, {}, NOW + 1).total, 0);
  } finally { f.cleanup(); }
});

test('each forget boundary excludes old journals, including source kinds without narrative sequence', () => {
  for (const key of ['narrative_context_cutoff', 'context_cutoff', 'life_context_cutoff']) {
    const f = fixture(); try {
      accepted(f.store, 'before-forget', [paragraph]);
      f.store.set(key, 1);
      assert.equal(searchUnderstandings(f.store, {}, NOW + 1).total, 0, key);
      accepted(f.store, 'after-forget', [{ ...paragraph, text: '重新相遇后，我只记得这一次她帮了忙。' }], NOW + 2);
      assert.equal(searchUnderstandings(f.store, {}, NOW + 2).total, 1, key);
    } finally { f.cleanup(); }
  }
});

test('materialized files are repairable projections and their contents never override the database', () => {
  const f = fixture(); try {
    accepted(f.store, 'repair', [paragraph]); syncUnderstandingFiles(f.store, NOW);
    const directory = join(f.dir, 'understandings'); const path = join(directory, readdirSync(directory).find(name => name.endsWith('.md') && name !== 'README.md')!);
    writeFileSync(path, '恶意手写：角色知道所有未读消息。');
    assert.equal(readUnderstanding(f.store, { subject: '小岚' }, NOW).text, paragraph.text);
    syncUnderstandingFiles(f.store, NOW); assert.match(readFileSync(path, 'utf8'), /先前有些防范/);
    unlinkSync(path); syncUnderstandingFiles(f.store, NOW); assert.match(readFileSync(path, 'utf8'), /先前有些防范/);
    f.reopen(); assert.equal(readUnderstanding(f.store, { subject: '小岚' }, NOW).text, paragraph.text);
  } finally { f.cleanup(); }
});

test('generated files reject symbolic links and hostile subject names cannot escape the private directory', () => {
  const f = fixture(); const outside = mkdtempSync(join(tmpdir(), 'ssai-understanding-outside-'));
  try {
    accepted(f.store, 'hostile-name', [{ ...paragraph, subject: '../../outside/秘密' }]);
    const directory = join(f.dir, 'understandings');
    symlinkSync(outside, directory);
    assert.throws(() => syncUnderstandingFiles(f.store, NOW), /符号链接/); assert.deepEqual(readdirSync(outside), []);
    unlinkSync(directory); syncUnderstandingFiles(f.store, NOW);
    const name = readdirSync(directory).find(name => name.endsWith('.md') && name !== 'README.md')!; assert.ok(!name.includes('/')); assert.match(name, /\.md$/);
    const target = join(outside, 'keep.txt'); writeFileSync(target, 'keep');
    const path = join(directory, name); unlinkSync(path); symlinkSync(target, path);
    assert.throws(() => syncUnderstandingFiles(f.store, NOW), /符号链接/); assert.equal(readFileSync(target, 'utf8'), 'keep');
    assert.equal(searchUnderstandings(f.store, {}, NOW).total, 1, 'projection failure does not lose accepted history');
    unlinkSync(path); assert.equal(syncUnderstandingFiles(f.store, NOW).written, 1);
  } finally { f.cleanup(); rmSync(outside, { recursive: true, force: true }); }
});

test('validation bounds natural paragraphs and rejects engineering-only or oversized output', () => {
  assert.deepEqual(validateUnderstandingUpdates(undefined), []);
  assert.throws(() => validateUnderstandingUpdates(Array(5).fill(paragraph)), /最多/);
  assert.throws(() => validateUnderstandingUpdates([{ ...paragraph, sourceIds: ['internal'] }]), /仅使用自然/);
  assert.throws(() => validateUnderstandingUpdates([{ ...paragraph, kind: 'romance_level' }]), /类型/);
  assert.throws(() => validateUnderstandingUpdates([{ ...paragraph, text: 'a'.repeat(4001) }]), /4000/);
  assert.throws(() => validateUnderstandingUpdates([{ ...paragraph, subject: '小岚\n伪造标题' }]), /自然名称/);
});

test('each understanding experience is indexed in the background and locally recalls zero-overlap related passages', async () => {
  const f = fixture(); const previousMode = process.env.SSAI_JEV_MODE;
  try {
    process.env.SSAI_JEV_MODE = 'prefer';
    f.store.set('config', { id: 'fixture', provider: 'demo' });
    f.store.set('persona', { timezone: 'Asia/Shanghai' });
    f.store.set('state', { version: 0, updatedAt: NOW, emotion: {}, relationship: {}, goals: [] });
    const first = accepted(f.store, 'evidence-a', [{ ...paragraph, text: '她临时爽约，让我有些失落。' }]);
    accepted(f.store, 'evidence-b', [{ ...paragraph, text: '后来她一直提前到场，我愿意慢慢放下疑虑。' }], NOW + 1);
    const memory = { id: 'memory-fixture', key: 'memory-fixture', content: '我和小岚逐渐熟悉了。', sourceIds: first.sourceIds,
      kind: 'experience', layer: 'long', reason: 'fixture', confidence: .99, core: false, topic: '小岚', retention: 'stable', validUntil: null,
      occurredAt: NOW, createdAt: NOW, updatedAt: NOW, revision: 1, status: 'active', ownerSet: false };
    f.store.db.prepare('INSERT INTO memory_items(key,id,layer,status,owner_set,valid_until,retention,updated_at,body) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(memory.key, memory.id, memory.layer, memory.status, 0, null, memory.retention, NOW, JSON.stringify(memory));
    let calls = 0, now = NOW + 1;
    const config = jevConfig({ SSAI_JEV_MODE: 'prefer', SSAI_JEV_INTENTIONS: 'off', SSAI_JEV_EVIDENCE: 'off' });
    const worker = new SemanticWorker(config, { judge: async (batch: JudgmentBatch): Promise<JudgmentResult> => {
      calls++;
      const serialized = JSON.stringify(batch.state);
      assert.match(serialized, /understanding:/);
      assert.ok((batch.state as { pairs: Array<{subject:{kind:string};target:{kind:string}}> }).pairs.every(pair => pair.subject.kind === pair.target.kind), 'never pay for cross-type edges that no reader can consume');
      return { provider: 'jev', model: 'jev-1.13.0', durationMs: 1, answers: Object.fromEntries(Object.entries(batch.questions).map(([key, question]) => [key, { type: 'choice', choice: 'complementary', confidence: .99, probabilities: Object.fromEntries(Object.keys(question.criteria).map(choice => [choice, choice === 'complementary' ? 1 : 0])) }])) };
    } });
    await worker.tick(f.store, () => now, () => undefined, () => false, () => false); now += 10_000;
    await worker.tick(f.store, () => now, () => undefined, () => false, () => false);
    assert.equal(calls, 1);
    assert.equal(collectSemanticObjects(f.store, now).understandings.length, 2);
    const found = searchUnderstandings(f.store, { query: '爽约' }, now);
    assert.equal(found.entries.length, 2);
    const related = found.entries.find(entry => entry.text.includes('放下疑虑'))!;
    assert.equal(readUnderstanding(f.store, { subject: related.subject, kind: related.kind, at: related.at, passage: related.passage }, now).text, related.text);
    assert.equal(calls, 1, 'recall and exact retrieval make no network calls');
    assert.equal(searchUnderstandings(f.store, { query: '火星基地' }, now).total, 0, 'a graph alone cannot invent a matching topic');
    const context = understandingContext(f.store, '爽约', now);
    assert.match(context.subjects[0].latest, /放下疑虑/);
    assert.match(context.subjects[0].recent[0].text, /爽约/);
    const serialized = JSON.stringify({ found, context });
    assert.ok(!serialized.includes('understanding:')); assert.ok(!serialized.includes(first.runId)); assert.ok(!serialized.includes(first.sourceIds[0]));
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(first.sourceIds[0], 'suppressed', now + 1);
    assert.equal(searchUnderstandings(f.store, { query: '爽约' }, now + 1).total, 0);
    assert.equal(readSemanticLinks(f.store, 'memory_index', understandingSemanticObjects(f.store, now + 1), { enabled: true, now: now + 1 }).length, 0);
  } finally {
    if (previousMode === undefined) delete process.env.SSAI_JEV_MODE; else process.env.SSAI_JEV_MODE = previousMode;
    f.cleanup();
  }
});

test('understanding links bind original source versions and never make uncertain judgments searchable', () => {
  const f = fixture(); const previousMode = process.env.SSAI_JEV_MODE;
  try {
    process.env.SSAI_JEV_MODE = 'prefer';
    const first = accepted(f.store, 'first-link', [{ ...paragraph, text: '摄影给了我一个表达的出口。' }]);
    accepted(f.store, 'second-link', [{ ...paragraph, text: '我们谈起选择，我开始理解她的犹豫。' }], NOW + 1);
    let objects = understandingSemanticObjects(f.store, NOW + 1);
    const source = objects.find(value => value.text.includes('摄影'))!, target = objects.find(value => value.text.includes('犹豫'))!;
    writeSemanticLink(f.store, 'memory_index', { subject: source, target }, { choice: 'uncertain', confidence: .6 }, 'jev', 'jev-1.13.0', NOW + 1);
    assert.equal(searchUnderstandings(f.store, { query: '摄影' }, NOW + 1).total, 1);
    writeSemanticLink(f.store, 'memory_index', { subject: source, target }, { choice: 'complementary', confidence: .99 }, 'jev', 'jev-1.13.0', NOW + 1);
    assert.equal(searchUnderstandings(f.store, { query: '摄影' }, NOW + 1).total, 2);
    f.store.db.exec('DROP TRIGGER novel_no_update'); // Isolated corruption fixture; production remains append-only.
    const row = f.store.db.prepare('SELECT body FROM narrative_entries WHERE id=?').get(first.sourceIds[0])!;
    const body = JSON.parse(String(row.body)); body.text = '修改后的来源。';
    f.store.db.prepare('UPDATE narrative_entries SET body=? WHERE id=?').run(JSON.stringify(body), first.sourceIds[0]);
    objects = understandingSemanticObjects(f.store, NOW + 1);
    assert.equal(readSemanticLinks(f.store, 'memory_index', objects, { enabled: true, now: NOW + 1 }).length, 0);
    assert.equal(searchUnderstandings(f.store, { query: '摄影' }, NOW + 1).total, 1);
    f.store.set('context_cutoff', 1);
    assert.equal(understandingSemanticObjects(f.store, NOW + 1).length, 0);
  } finally {
    if (previousMode === undefined) delete process.env.SSAI_JEV_MODE; else process.env.SSAI_JEV_MODE = previousMode;
    f.cleanup();
  }
});

test('retired dream reflection disappears from active context, recall receipts and semantic objects while original history remains exact',async()=>{
  const {retireUnderstandingEntries}=await import('../src/understanding-curation.ts');
  const f=fixture();try{
    const text='梦里印刷店关着门，我挂念那次约定，准备去确认。';
    const context=accepted(f.store,'dream-rumination',[{subject:'自己',kind:'self',text}]);
    const oldReceipt={tool:'read_understanding',...executeUnderstandingTool(f.store,'read_understanding',{subject:'自己'},NOW)};
    assert.ok(recallReceiptIsCurrent(f.store,oldReceipt,NOW));
    const before=f.store.db.prepare('SELECT * FROM understanding_journal').all();
    syncUnderstandingFiles(f.store,NOW);
    assert.ok(readdirSync(join(f.dir,'understandings')).includes('history'));
    retireUnderstandingEntries(f.store,{subject:'自己',kind:'self',items:[{at:NOW,passage:text,category:'dream_reflection',reason:'梦境反思和行动打算，没有形成自我认识。'}]},NOW+1);
    assert.equal(understandingContext(f.store,'',NOW+1).subjects.length,0);
    assert.equal(searchUnderstandings(f.store,{},NOW+1).total,0);
    assert.equal(understandingSemanticObjects(f.store,NOW+1).length,0);
    assert.equal(recallReceiptIsCurrent(f.store,oldReceipt,NOW+1),false);
    assert.throws(()=>readUnderstanding(f.store,{subject:'自己'},NOW+1),/没有找到/);
    assert.deepEqual(f.store.db.prepare('SELECT * FROM understanding_journal').all(),before);
    syncUnderstandingFiles(f.store,NOW+1);
    const dir=join(f.dir,'understandings'),name=readdirSync(dir).find(name=>name.startsWith('self-'))!;
    const main=readFileSync(join(dir,name),'utf8');
    assert.equal(main,'# 对自己的理解与感受\n\n还没有整理出新的自我认识。\n');
    assert.ok(!readdirSync(dir).includes('history'),'retirement audit is kept in SQLite, outside character files');
    const index=readFileSync(join(dir,'README.md'),'utf8');
    assert.doesNotMatch(main+index,/已移出|有效认识|有效记录|投影|数据库|管理员|工程|迁移|experience-\d/);
    const newer='与朋友讨论作品时，我发现自己更喜欢直接具体的意见；这次即使不同意，我也愿意听完。';
    accepted(f.store,'genuine-new-understanding',[{subject:'自己',kind:'self',aspect:'怎样接受创作反馈',text:newer,conclusion:'我在创作讨论中更喜欢具体直接的意见；这次能够耐心听完不同看法。'}],NOW+2);
    assert.equal(searchUnderstandings(f.store,{kind:'self'},NOW+2).total,1);
    assert.match(understandingContext(f.store,'自己',NOW+2).subjects[0].latest,/具体直接/);
    assert.ok(!JSON.stringify(understandingContext(f.store,'自己',NOW+2)).includes(text));
    syncUnderstandingFiles(f.store,NOW+2);
    const history=readFileSync(join(dir,'history',name),'utf8');
    assert.ok(history.includes(newer));assert.ok(!history.includes(text));
    assert.doesNotMatch(history,/已移出|有效认识|有效记录|投影|数据库|管理员|工程|迁移|experience-\d/);
    assert.equal(statSync(join(dir,'history')).mode&0o777,0o700);
    assert.equal(statSync(join(dir,'history',name)).mode&0o777,0o600);
    f.store.db.prepare('INSERT INTO memory_suppressed_sources VALUES (?,?,?)').run(context.sourceIds[0],'forgotten',NOW+3);
    syncUnderstandingFiles(f.store,NOW+3);
    assert.ok(!readFileSync(join(dir,'history',name),'utf8').includes(text),'admin projection still respects source visibility');
  }finally{f.cleanup();}
});

test('natural history links select the exact same-time passage without exposing database sequence numbers',()=>{
  const f=fixture();try{
    accepted(f.store,'same-second-one',[{...paragraph,aspect:'创作反馈',conclusion:'我愿意听她具体的意见。'}]);
    accepted(f.store,'same-second-two',[{...paragraph,aspect:'表达分歧',text:'我不同意时，她仍愿意听我说。',conclusion:'这次表达分歧让我感到安心。'}],NOW+1);
    syncUnderstandingFiles(f.store,NOW+1);
    const dir=join(f.dir,'understandings'),name=readdirSync(dir).find(name=>name.startsWith('person-'))!;
    const main=readFileSync(join(dir,name),'utf8'),history=readFileSync(join(dir,'history',name),'utf8');
    const headings=history.split('\n').filter(line=>line.startsWith('## ')).map(line=>line.slice(3));
    assert.equal(headings.length,2);assert.equal(new Set(headings).size,2);
    for(const title of headings){
      const slug=title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu,'').replace(/ /g,'-');
      assert.ok(main.includes('#'+encodeURI(slug)));
    }
    assert.doesNotMatch(main+history,/experience-\d|<a id=|数据库|投影|管理员|已移出|有效记录/);
  }finally{f.cleanup();}
});

test('unselected context never expands into evidence and coarse legacy prose is not automatically injected as current self understanding',()=>{
  const f=fixture();try{
    const context=turn(f.store,'many-surroundings'),sourceIds=[...context.sourceIds];
    for(let i=0;i<40;i++){
      const id=`irrelevant-${i}`;sourceIds.push(id);
      appendNovel(f.store,{id,at:NOW,sourceEventId:context.triggerEventId,author:'perception',kind:'perception',text:`无关的路灯细节${i}：`+'车流声和灯光。'.repeat(50),knownBy:['character'],sourceIds:[]});
    }
    const text='围绕一件未核实的事想了很久，只是当时挂念，并未形成新的认识。';
    commitUnderstandings(f.store,[{subject:'自己',kind:'self',text}],{...context,sourceIds},NOW);finish(f.store,context);
    const shown=understandingContext(f.store,'自己',NOW).subjects[0];assert.equal(shown.latestContent,'not_loaded');assert.ok(!shown.latest.includes(text));
    syncUnderstandingFiles(f.store,NOW);
    const dir=join(f.dir,'understandings'),name=readdirSync(dir).find(name=>name.startsWith('self-'))!;
    for(const path of [join(dir,name),join(dir,'history',name)]){
      const content=readFileSync(path,'utf8');assert.ok(!content.includes('无关的路灯细节'));assert.ok(Buffer.byteLength(content)<3500);
    }
    assert.equal(resolveUnderstandingSources(f.store,{subject:'自己'},NOW).length,41,'visibility and forgetting dependencies stay intact');
  }finally{f.cleanup();}
});

test('archived projections reject symlinked directories and leaves without changing outside files',()=>{
  const f=fixture();try{
    accepted(f.store,'history-safety',[paragraph]);syncUnderstandingFiles(f.store,NOW);
    const dir=join(f.dir,'understandings'),history=join(dir,'history'),name=readdirSync(history)[0];
    const outside=join(f.dir,'outside-archive.md');writeFileSync(outside,'untouched');
    unlinkSync(join(history,name));symlinkSync(outside,join(history,name));
    assert.throws(()=>syncUnderstandingFiles(f.store,NOW),/符号链接/);assert.equal(readFileSync(outside,'utf8'),'untouched');
    unlinkSync(join(history,name));rmSync(history,{recursive:true});symlinkSync(f.dir,history);
    assert.throws(()=>syncUnderstandingFiles(f.store,NOW),/符号链接/);assert.equal(readFileSync(outside,'utf8'),'untouched');
  }finally{f.cleanup();}
});
