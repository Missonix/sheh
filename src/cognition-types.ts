/** Stable self-knowledge is distinct from transient emotion and raw experience. */
export const COGNITION_SCOPES = ['identity','personality','values','desires','preferences','beliefs','boundaries','other'] as const;
export type CognitionScope = typeof COGNITION_SCOPES[number];
export type CognitionOrigin = 'persona'|'authored'|'learned';
export type CognitionKind = 'package'|'topic'|'detail';
export interface CognitionIssue {code:string;id?:string;path?:string;message:string}
export interface CognitionSummary {
  id:string;path:string;title:string;summary:string;scope:CognitionScope;origin:CognitionOrigin;
  recallCues:string[];resident:boolean;revision:string;
  kind?:CognitionKind;parentId?:string;
  memoryKey?:string;sourceIds?:string[];bodyChars?:number;
}
export interface CognitionEntry extends CognitionSummary {body:string;bodyTruncated?:boolean}
export interface CognitionContext {
  mode?:'package';
  revision:string;resident:CognitionSummary[];relevant:CognitionEntry[];directory:CognitionSummary[];
  omitted:{resident:number;relevant:number;directory:number};
  budget:{residentMaxBytes:number;residentBytes:number;relevantMaxBytes:number;directoryMaxBytes:number};
  issues:CognitionIssue[];
}
export interface CognitionPage {revision:string;entries:CognitionSummary[];total:number;nextOffset:number|null}
export interface CognitionRead {revision:string;entry:CognitionEntry|null;offset:number;nextOffset:number|null;hasMore:boolean;originalChars:number}
export interface CognitionUpdate {id:string;path?:string;title?:string;summary?:string;body:string;recallCues?:string[];scope?:CognitionScope;resident?:boolean;kind?:CognitionKind;parentId?:string;expectedRevision:string}
