export function modelOutputContract(payload) {
  const system = payload.system ?? payload.messages?.find(message => message.role === 'system')?.content ?? '';
  return system.split('\n\n').at(-1).split('\n').slice(1).join('\n');
}

export function modelOutputFields(payload) {
  const output = /(?:^|\n)Output = \{\n([\s\S]*?)\n\}/u.exec(modelOutputContract(payload))?.[1] ?? '';
  return new Set([...output.matchAll(/^  ([A-Za-z_$][A-Za-z0-9_$]*)\??:/gmu)].map(([, field]) => field));
}
