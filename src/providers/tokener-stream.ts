// Collect just the final assistant envelope. Thinking deltas are never retained.
export async function collectTokenerStream(response: Response): Promise<Response> {
  if (!response.body || !response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const fragments: string[] = [];
  let buffer = '', bytes = 0, done = false, finish: string | null = null;
  let usage: unknown, model: unknown;
  const consume = (block: string) => {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (done) throw new Error('Unexpected data after completion');
    if (data.trim() === '[DONE]') { done = true; return; }
    const event = JSON.parse(data);
    if (event.error) throw Object.assign(new Error('Model gateway interrupted the stream'),{code:'UPSTREAM_STREAM_ERROR'});
    const choices = event.choices ?? (event.usage ? [] : undefined);
    if (!Array.isArray(choices) || choices.length > 1) throw new Error('Invalid stream envelope');
    if (event.model) model = event.model;
    if (event.usage) usage = event.usage;
    for (const choice of choices) {
      const delta = choice.delta ?? {};
      if (delta.refusal) throw Object.assign(new Error('Model refused this response'), {code:'STREAM_REFUSAL'});
      if (delta.tool_calls?.length || delta.function_call) throw Object.assign(new Error('Unexpected tool call'), {code:'STREAM_TOOL_CALL'});
      if (choice.index !== 0 || delta.role && delta.role !== 'assistant' || delta.audio || delta.images || delta.content != null && typeof delta.content !== 'string') throw new Error('Invalid stream choice');
      if (finish && (delta.content || choice.finish_reason)) throw new Error('Unexpected second completion');
      if (delta.content) fragments.push(delta.content);
      if (choice.finish_reason) finish = choice.finish_reason;
    }
  };
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 4 * 1024 * 1024) throw new Error('Model stream too large');
      buffer += decoder.decode(chunk.value, {stream:true});
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        consume(buffer.slice(0,boundary.index));
        buffer = buffer.slice(boundary.index+boundary[0].length);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consume(buffer);
    if (!done || !finish) throw Object.assign(new Error('Incomplete model stream'),{code:'INCOMPLETE_STREAM'});
    return Response.json({model, usage, choices:[{index:0, finish_reason:finish, message:{role:'assistant',content:fragments.join('')}}]});
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
}
