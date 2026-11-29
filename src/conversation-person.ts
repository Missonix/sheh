/** A delivery address is not a person's identity. Keep the old storage key on
 * the host while presenting an ordinary, deliberately non-identifying referent.
 * Never apply this to quotations or free prose: “用户体验” can be real speech. */
export const CONVERSATION_PERSON = '正在通信的对方';
export function visiblePersonReference(value: string): string {
  return value === '用户' || value === 'user' ? CONVERSATION_PERSON : value;
}
export function storedPersonReference(value: string): string {
  return value === CONVERSATION_PERSON ? '用户' : value;
}
export function samePersonReference(left: string, right: string): boolean {
  return storedPersonReference(left) === storedPersonReference(right);
}
