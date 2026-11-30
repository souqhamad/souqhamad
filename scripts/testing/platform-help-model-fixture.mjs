function reply(body) {
  const request = JSON.parse(body);
  const instructions = request.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
  if (instructions.includes('[hamad:help-topics]')) {
    return { role: 'assistant', content: JSON.stringify({ goal: 'معرفة خطوات نشر الإعلان', approach: 'answer', topics: ['listings'] }) };
  }
  if (instructions.includes('[hamad:help-source-check]')) {
    return { role: 'assistant', content: '{"supported":true}' };
  }
  if (!instructions.includes('[hamad:help-reply]') || request.tools?.length) {
    throw new Error('The platform-help fixture only accepts the structured help dialogue.');
  }
  return { role: 'assistant', content: 'اختر «إنشاء إعلان»، ثم أكمل بيانات الإعلان وأكّد النشر.' };
}

export function createPlatformHelpCompletion(body, id = 'platform-help-fixture') {
  const message = reply(body);
  return Response.json({ id, object: 'chat.completion', created: 1, model: 'smartstore-test-model',
    choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
  });
}
