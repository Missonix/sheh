import type { Store } from './store.ts';
import type { Message } from './types.ts';
import type { ToolResult } from './tools.ts';
import { MediaLibrary, type MediaAsset } from './media-library.ts';
import { messageIsRead } from './message-awareness.ts';
import { canAttend } from './sleep-state.ts';
import { channelBinding } from './channel-runtime.ts';
import { validateSocialToolArgs } from './social-tools.ts';

export function initializeMediaOutbox(store:Store):void{
  store.db.exec('CREATE TABLE IF NOT EXISTS message_attachments(message_id INTEGER NOT NULL REFERENCES messages(id),asset_id TEXT NOT NULL,kind TEXT NOT NULL,PRIMARY KEY(message_id,asset_id))');
}
export function withMessageAttachments(store:Store,messages:Message[]):Message[]{
  if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_attachments'").get())return messages;
  const query=store.db.prepare('SELECT kind,asset_id AS assetId FROM message_attachments WHERE message_id=?');
  return messages.map(message=>{const attachments=query.all(message.id) as unknown as NonNullable<Message['attachments']>;return attachments.length?{...message,attachments}:message;});
}
export function visibleAsset(asset:MediaAsset):Record<string,unknown>{
  return {title:asset.title,description:asset.description,tags:asset.tags,favorite:asset.favorite,
    understanding:asset.understood?'已读到画面描述':'只收到图片，尚未读懂画面，不能编造其含义'};
}
/** New tool-acquired assets obey the same actual-perception boundary as inbox media. */
export function mediaVisibility(store:Store,at:number,visibleThrough?:string){
  const upper=visibleThrough?(store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in'").get(visibleThrough) as {id:number}|undefined)?.id:undefined;
  if(visibleThrough&&upper===undefined)throw new Error('这次查找的已读消息范围已失效，请重新查看消息');
  return {canRead:(id:string)=>{
    const message=store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in'").get(id) as {id:number}|undefined;
    if(message)return message.id>(store.get<number>('context_cutoff')??0)&&(upper===undefined||message.id<=upper)&&messageIsRead(store,id,at);
    const event=store.db.prepare("SELECT status,created_at,body FROM events WHERE id=? AND kind='tool_result'").get(id) as {status:string;created_at:number;body:string}|undefined;
    if(!event||event.created_at>at||['unperceived','superseded','cancelled'].includes(event.status))return false;
    const receipt=JSON.parse(event.body);
    if(typeof receipt.actionId==='string'&&store.get<boolean>(`action_context_retired:${receipt.actionId}`))return false;
    // A tool chain from a newer chat turn must not expand an older turn's inbox snapshot.
    if(upper!==undefined){
      let cursor=id;const visited=new Set<string>();
      for(let depth=0;depth<32;depth++){
        if(visited.has(cursor))return false;visited.add(cursor);
        const incoming=store.db.prepare("SELECT id FROM messages WHERE source_event_id=? AND direction='in'").get(cursor) as {id:number}|undefined;
        if(incoming){if(incoming.id>upper)return false;break;}
        const entry=store.db.prepare('SELECT kind,body FROM events WHERE id=?').get(cursor) as {kind:string;body:string}|undefined;
        if(entry?.kind!=='tool_result')break;
        const actionId=JSON.parse(entry.body).actionId;
        const action=typeof actionId==='string'?store.db.prepare('SELECT source_event_id FROM actions WHERE id=?').get(actionId) as {source_event_id:string}|undefined:undefined;
        if(!action)return false;cursor=action.source_event_id;
        if(depth===31)return false;
      }
    }
    if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='narrative_entries'").get())return false;
    const known=store.db.prepare("SELECT body FROM narrative_entries WHERE source_event_id=? AND kind='tool_result' AND seq>? AND occurred_at<=? ORDER BY seq DESC")
      .all(id,store.get<number>('narrative_context_cutoff')??0,at) as {body:string}[];
    return known.some(row=>JSON.parse(row.body).knownBy?.includes('character'));
  }};
}

export function bindToolMedia(store:Store,actionId:string,eventId:string):void{
  const captures=store.get<Array<{assetId:string;sourceKey:string}>>(`media_tool_captures:${actionId}`);
  if(!captures?.length)return;
  const library=new MediaLibrary(store.dir);
  try{for(const item of captures)library.bindSource(item.assetId,eventId,item.sourceKey);}finally{library.close();}
}
export function executeMediaTool(store:Store,tool:string,input:Record<string,string>,at:number,actionId:string,sourceEventId:string,visibleThrough?:string):ToolResult{
  let library:MediaLibrary|undefined;
  try{
    const args=validateSocialToolArgs(tool,input);
    if(!channelBinding(store))throw new Error('尚未接入可收发图片的聊天渠道');
    if(!canAttend(store,at))throw new Error('此刻尚未醒来，无法查找或发送图片');
    const options=mediaVisibility(store,at,visibleThrough);
    library=new MediaLibrary(store.dir);
    if(tool==='search_media')return {status:'succeeded',output:{items:library.search(args.query,options).map(visibleAsset),note:'这些都是此前已实际查看的图片；按完整名称选择。'}};
    const asset=library.resolveByTitle(args.title,options);
    if(tool==='save_media')return {status:'succeeded',output:{...visibleAsset(library.favorite(asset.id,true,options)),note:'已收藏这张图片。'}};
    library.readBytes(asset.id); // Verify actual bytes exist before accepting an outgoing action.
    initializeMediaOutbox(store);
    const messageId=store.transaction(()=>{
      const old=store.db.prepare('SELECT id FROM messages WHERE batch_id=? AND ordinal=0').get(`media:${actionId}`) as {id:number}|undefined;
      if(old)return old.id;
      const source=store.db.prepare('SELECT kind FROM events WHERE id=?').get(sourceEventId) as {kind:string}|undefined;
      if(!source)throw new Error('图片动作没有有效来源');
      const result=store.db.prepare("INSERT INTO messages(batch_id,ordinal,direction,text,created_at,source_event_id,proactive) VALUES (?,0,'out',?,?,?,?)")
        .run(`media:${actionId}`,args.caption??'',at,sourceEventId,source.kind==='user_message'?0:1);
      const id=Number(result.lastInsertRowid);store.db.prepare("INSERT INTO message_attachments(message_id,asset_id,kind) VALUES (?,?,'image')").run(id,asset.id);return id;
    });
    return {status:'succeeded',output:{title:asset.title,caption:args.caption??'',messageId,delivery:'queued',note:'图片已放入发送队列；尚无平台投递回执，不代表对方已收到或已读。'}};
  }catch(error){return {status:'failed',output:{error:error instanceof Error?error.message:'图片操作未完成'}};}
  finally{library?.close();}
}
