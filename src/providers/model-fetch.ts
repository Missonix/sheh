import {recordAdjustedModelRequest} from '../model-exchange.ts';
import {Agent} from 'undici';
import {collectTokenerStream} from './tokener-stream.ts';

// On this gateway the local dual-stack proxy resets Node's IPv6-selected
// connection. Pin IPv4 only for its verified API hostname, before submitting
// the completion. Do not retry a potentially billable POST, change global
// DNS preferences, relax TLS checks, or affect other providers/local fixtures.
const gatewayAgent=new Agent({connect:{family:4,autoSelectFamily:false}});
export const fetchModelCompletion:typeof globalThis.fetch=async(input,init)=>{
  const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
  if(url.protocol==='https:'&&url.hostname==='api.tokener.ai'){
    const options={...init,dispatcher:gatewayAgent};
    if (url.pathname === '/v1/chat/completions' && typeof init?.body === 'string') {
      const body = JSON.parse(init.body);
      if (body.stream === false && /^(?:kimi-k3(?:\.1-pro)?|grok-4\.[67])$/.test(body.model)) {
        const wireBody = JSON.stringify({...body, stream:true, stream_options:{include_usage:true}});
        recordAdjustedModelRequest(wireBody);
        const response = await globalThis.fetch(input, {...options, body:wireBody});
        return collectTokenerStream(response);
      }
    }
    return globalThis.fetch(input,options);
  }
  return globalThis.fetch(input,init);
};
