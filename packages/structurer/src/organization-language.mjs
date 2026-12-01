import { readFileSync } from 'node:fs';
import { memoryTextLanguage } from '@suzu-memory/core';

export function organizationLanguage(memories, retrospective) {
  if (!retrospective) return memoryTextLanguage(memories);
  const current = new Set(retrospective.triggerMemoryIds);
  return memoryTextLanguage(memories.filter(memory => current.has(memory.id)));
}

export function organizationPromptResource(name) {
  const resources = Object.fromEntries(['zh', 'en'].map(language => [
    language, readFileSync(new URL('../resources/' + name + (language === 'en' ? '.en' : '') + '.md', import.meta.url), 'utf8').trim(),
  ]));
  return language => resources[language === 'en' ? 'en' : 'zh'];
}

export const sharedOrganizationMaterialInstruction = language => language === 'en'
  ? 'The top-level memories contains this batch. historicalMaterial.memories contains relevant history. Both sourceRecords tables share their IDs.'
  : '顶层 memories 是本批待整理的记忆，historicalMaterial.memories 是历史参考。两部分的 sourceRecords 按引用 ID 合用。';
