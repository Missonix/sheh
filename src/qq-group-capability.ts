import type { ChannelBinding } from './channel-runtime.ts';

/** A real-clock role can connect its own QQ even before its first channel exists. */
export function qqGroupCapability(clock:string, binding?:ChannelBinding) {
  const mode = !binding ? 'unconnected' : binding.peerId ? 'private_and_groups' : 'groups_only';
  return { available:clock==='real', binding:mode, configuredGroupCount:binding?.groupIds?.length??0 } as const;
}
