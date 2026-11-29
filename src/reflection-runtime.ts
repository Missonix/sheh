import type { CharacterContext } from './narrative-types.ts';
import type { ReflectionInput } from './fast-reflection.ts';

/** This is only the small routing workspace. The character's full history and
 * retrieval context stay unchanged, and can override the initial impression. */
export function reflectionInput(context:CharacterContext,surface:Record<string,any>):ReflectionInput {
  const working={localTime:surface.localTime,time:surface.time,
    persona:surface.persona,trigger:surface.trigger,state:surface.state,mind:surface.mind,rest:surface.rest,
    notificationEnvironment:surface.notificationEnvironment,intentionContext:surface.intentionContext,
    cognition:surface.cognition?{resident:surface.cognition.resident,relevant:surface.cognition.relevant}:undefined,
    relationshipStart:surface.relationshipStart,connection:surface.connection,counterpart:surface.counterpart,intimacyStyle:surface.intimacyStyle,relationships:surface.relationships,commonGround:surface.commonGround,
    understandings:surface.understandings,recentMessages:surface.recentMessages?.slice(-6),
    recentExperience:surface.recentExperience?.slice(-4),
    memories:surface.memoryContext?{core:surface.memoryContext.core,recent:surface.memoryContext.recent?.slice(-4),long:surface.memoryContext.long?.slice(0,3)}:surface.memories?.slice(0,4),
    conversation:context.conversation?{focus:context.conversation.episode?.focus,openPoints:context.conversation.episode?.openPoints}:undefined,
    recollectionNote:'这里的最近消息和经历只是回忆的一部分；没有出现在这段回忆中，不代表更早没有发生过。若判断依赖尚未展开的经历、约定或细节，就需要进一步回想和思考。'};
  // Never shorten current input to make it qualify for the inexpensive route.
  const incomplete=Buffer.byteLength(JSON.stringify(working))>24_000||/"truncated":true|"bodyTruncated":true/.test(JSON.stringify(working));
  return {surface:working,safeguards:{reminder:!!context.reminderRequest,dream:context.trigger.kind==='dream',
    newToolError:context.trigger.kind==='tool_result'&&context.trigger.body.status!=='succeeded',
    importantUnresolvedConversation:!!context.conversation?.episode?.openPoints?.length,
    incompleteContext:incomplete}};
}
