/** Natural quotations supplied by the character. Persistent addresses are
 * resolved by the host and never requested from or shown to the character. */
export interface NaturalEvidenceReference {
  text:string;
  /** A displayed local timestamp, or its unambiguous displayed clock/minute form. */
  at?:string;
  source?:'user'|'perception'|'action'|'reflection'|'memory';
}

export function validateNaturalEvidence(value:unknown,label='依据'):NaturalEvidenceReference[]|undefined {
  if(value===undefined)return undefined;
  if(!Array.isArray(value)||value.length<1||value.length>8)throw new Error(`${label}需要1至8段本轮已看见的原文。`);
  return value.map(item=>{
    const row=typeof item==='string'?{text:item}:item;
    if(!row||typeof row!=='object'||Array.isArray(row))throw new Error(`${label}需要原文和可选时间。`);
    const r=row as Record<string,unknown>;
    if(Object.keys(r).some(key=>!['text','at','source'].includes(key))||typeof r.text!=='string'||!r.text.trim()||r.text.length>6000)
      throw new Error(`${label}请引用已见到的原句，不填写编号或生成新的摘要。`);
    if(r.at!==undefined&&(typeof r.at!=='string'||!/^(?:\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) )?(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(r.at)))throw new Error(`${label}时间应使用已显示的当地时间。`);
    if(r.source!==undefined&&!['user','perception','action','reflection','memory'].includes(String(r.source)))throw new Error(`${label}的来源类型不正确。`);
    return {text:r.text.trim(),...(r.at?{at:r.at as string}:{}),...(r.source?{source:r.source as NaturalEvidenceReference['source']}:{})};
  });
}
