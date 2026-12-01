import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const manifest = JSON.parse(fs.readFileSync(new URL('./corrections.json', import.meta.url), 'utf8'));
export const locomoCorrectionsVersion = manifest.version;

export function applyLocomoCorrections(source) {
  assert.equal(createHash('sha256').update(source).digest('hex'), manifest.sourceSha256,
    'LoCoMo corrections require the source revision recorded in corrections.json.');
  const samples = JSON.parse(source);
  const byId = new Map(samples.map(sample => [sample.sample_id, sample]));
  for (const { sampleId, questionIndex, before, after } of manifest.corrections) {
    const question = byId.get(sampleId)?.qa[questionIndex];
    const id = `${sampleId}/${questionIndex}`;
    assert.ok(question, `Missing LoCoMo question ${id}.`);
    for (const [field, expected] of Object.entries(before)) {
      assert.deepEqual(question[field], expected, `Unexpected ${field} for LoCoMo question ${id}.`);
    }
    Object.assign(question, after);
  }
  return samples;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, output] = process.argv.slice(2);
  if (!source || !output) throw new Error('Usage: node apply-corrections.mjs <locomo10.json> <corrected.json>');
  fs.writeFileSync(output, JSON.stringify(applyLocomoCorrections(fs.readFileSync(source)), null, 2) + '\n', { flag: 'wx' });
}
