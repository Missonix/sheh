import { existsSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Kernel } from '../src/kernel.ts';
import { migrateNarrative } from '../src/narrative-runtime.ts';
import { novelEntries, narrativeMind } from '../src/narrative-store.ts';

/** Real model verification in a separate instance; never inserts synthetic messages into linche. */
async function main(){
  if(existsSync('.env'))process.loadEnvFile('.env');
  const root=mkdtempSync('/private/tmp/ssai-narrative-real-'),id='narrative-real-probe',startedAt=Date.now();
  let kernel=new Kernel(root),timer:ReturnType<typeof setInterval>|undefined;
  const reportPath=resolve('docs/narrative-real-verification.json');
  const checks:Record<string,boolean>={};
  const persist=()=>{
    const store=kernel.store(id);
    const runs=(store.db.prepare('SELECT id,event_id,purpose,status,decision,usage,error,started_at,finished_at FROM runs ORDER BY rowid').all() as any[]).map(run=>({...run,decision:run.decision?JSON.parse(run.decision):null,usage:run.usage?JSON.parse(run.usage):null}));
    const report={verified:Object.keys(checks).length>=7&&Object.values(checks).every(Boolean),startedAt,updatedAt:Date.now(),root,instanceId:id,
      through:'Installed OpenClaw / configured Tokener model; isolated narrator, perception and character sessions',
      fixture:'Separate real-clock instance. Initial location/focus are an explicit fictional fixture at home; incoming messages are test requests. No probe data is written to linche.',
      scope:'Three model stages, role-owned intentions, exact real input, real file receipt, three-minute reminder across kernel restart. Does not prove long-term narrative quality.',checks,runs,novel:novelEntries(store,{limit:1000}),mind:store.get('narrative_mind'),reminders:store.inspect('reminders'),actions:store.inspect('actions')};
    writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n',{mode:0o600});
  };
  const tick=async(label:string)=>{
    await kernel.tickInstance(id);const store=kernel.store(id),last=store.db.prepare('SELECT purpose,status,error FROM runs ORDER BY rowid DESC LIMIT 1').get() as any;
    persist();console.log(JSON.stringify({phase:label,...last}));
    if(last?.status==='failed')throw new Error(last.error);
  };
  try{
    await kernel.init({id,personaPath:resolve('characters/linche.json'),provider:'openclaw',clock:'real'});
    let store=kernel.store(id);migrateNarrative(store,Date.now());
    store.set('config',{...store.config,allowedTools:['write_note','read_note']});
    store.db.prepare("UPDATE events SET status='done' WHERE kind='arrival'").run();
    const mind=narrativeMind(store,Date.now());mind.location='家里窗边的书桌旁';mind.focus='正在整理桌面，留意今天想做的事情。';store.set('narrative_mind',mind);
    store.set('next_wake_at',Date.now()+60*60_000);
    store.set('narrative_next_reason','这是一次独立场景验证：在目前的住宅环境中，生成一件当下可能看见或听见的细小客观事件，停在角色需要自己反应的位置。不指定其心理、语言或行为。');
    for(let i=0;i<4;i++){
      await tick('three-model-scene');
      if(store.db.prepare("SELECT id FROM runs WHERE purpose='character' AND status='completed'").get())break;
    }
    const completed=()=>store.db.prepare("SELECT purpose FROM runs WHERE status='completed'").all() as {purpose:string}[];
    checks.threeModelStages=['narrator','perception','character'].every(purpose=>completed().some(run=>run.purpose===purpose));
    checks.perceptionPersisted=novelEntries(store).some(entry=>entry.kind==='perception');
    checks.independentIntentions=Boolean(store.get<any>('narrative_mind')?.focus);
    const original='我在坐地铁，3分钟后提醒我看看有没有到站。';
    const received=await kernel.dispatch('send',{id,text:original,key:'three-minute-reminder'}) as any;
    timer=setInterval(()=>{void kernel.tickReminders();},250);
    await tick('accept-three-minute-reminder');
    checks.originalInputPreserved=novelEntries(store).some(entry=>entry.kind==='user_message'&&entry.text===original&&entry.sourceEventId===received.eventId);
    const reminder=store.db.prepare('SELECT * FROM reminders WHERE source_event_id=?').get(received.eventId) as any;
    if(!reminder||reminder.status!=='pending')throw Error('Real model did not accept the explicit reminder');
    checks.exactDeadline=reminder.due_at===(store.db.prepare('SELECT created_at FROM events WHERE id=?').get(received.eventId) as any).created_at+180_000;
    await kernel.dispatch('send',{id,text:'另外，帮我把“出门前确认钥匙和钱包。”原文写进你工作目录里的 narrative/checklist.md 文件，写完再告诉我结果。',key:'actual-file'});
    for(let i=0;i<3;i++){
      await tick('real-file-action');
      if(store.db.prepare("SELECT id FROM actions WHERE status='succeeded'").get()&&novelEntries(store).some(entry=>entry.kind==='tool_result'))break;
    }
    checks.realFileReceipt=existsSync(join(store.dir,'workspace/narrative/checklist.md'))&&readFileSync(join(store.dir,'workspace/narrative/checklist.md'),'utf8').includes('出门前确认钥匙和钱包。')&&novelEntries(store).some(entry=>entry.kind==='tool_result'&&entry.details?.status==='succeeded');
    clearInterval(timer);timer=undefined;kernel.close();kernel=new Kernel(root);store=kernel.store(id);
    console.log(JSON.stringify({phase:'restart-before-reminder',dueAt:reminder.due_at,remainingMs:Math.max(0,reminder.due_at-Date.now())}));
    while(Date.now()<reminder.due_at+500){await new Promise(resolve=>setTimeout(resolve,250));await kernel.tickReminders();}
    await kernel.tickReminders();
    const delivered=store.db.prepare('SELECT * FROM reminders WHERE id=?').get(reminder.id) as any;
    checks.deliveredOnceAfterRestart=delivered.status==='delivered'&&novelEntries(store).filter(entry=>entry.kind==='delivery'&&entry.details?.reminderId===reminder.id).length===1;
    checks.deliveryLatenessUnderTwoSeconds=delivered.delivered_at-reminder.due_at<2000&&delivered.delivered_at>=reminder.due_at;
    persist();console.log(JSON.stringify({verified:Object.values(checks).every(Boolean),checks,evidence:reportPath}));
    if(!Object.values(checks).every(Boolean))process.exitCode=1;
  }catch(error){persist();throw error;}
  finally{if(timer)clearInterval(timer);kernel.close();}
}
main().catch(error=>{console.error(JSON.stringify({verified:false,error:(error instanceof Error?error.message:String(error)).replace(/Bearer\s+\S+|sk-[\w-]+/gi,'[redacted]').slice(0,800)}));process.exitCode=1;});
