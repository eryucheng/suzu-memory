import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindEventContradictionRationale,
  eventContradictionIsGrounded,
} from '../src/event-continuity-policy.mjs';
import { selectAssociationBudget, DEFAULT_OPTIONS } from '../src/association-graph-support.mjs';

function makeEventPair(newContent, oldContent) {
  const newMemory = { id: 'ev-new', kind: 'event', content: newContent };
  const oldMemory = { id: 'ev-old', kind: 'event', content: oldContent };
  const newSources = [{ id: 'src-new', content: newContent }];
  const oldSources = [{ id: 'src-old', content: oldContent }];
  return [newMemory, oldMemory, newSources, oldSources];
}

test('quoteRange ignores Chinese/English ellipses, decimals, and common English abbreviations inside ellipsis gaps', () => {
  const cases = [
    {
      name: 'Chinese double ellipsis …… in gap',
      newSource: '展馆周三……其实全天闭馆，不能入场。',
      oldSource: '展馆周三正常开放。',
      newQuote: '展馆周三...全天闭馆',
      oldQuote: '展馆周三正常开放',
    },
    {
      name: 'Single Unicode ellipsis … in gap',
      newSource: '工作人员说…明天东门展馆闭馆。',
      oldSource: '工作人员说东门展馆开放。',
      newQuote: '工作人员说...东门展馆闭馆',
      oldQuote: '东门展馆开放',
    },
    {
      name: 'ASCII ellipsis ... in gap',
      newSource: 'The museum...actually closed early today.',
      oldSource: 'The museum stayed open late today.',
      newQuote: 'museum...closed early',
      oldQuote: 'museum stayed open late',
    },
    {
      name: 'Decimal number 3.5 and version 2.1.0 in gap',
      newSource: 'Lin ran 3.5 km using tracker v2.1.0 along the river.',
      oldSource: 'Lin skipped running along the river.',
      newQuote: 'Lin ran ... along the river',
      oldQuote: 'skipped running',
    },
    {
      name: 'English title abbreviation Dr. in gap',
      newSource: 'She met Dr. Lin at the east clinic this morning.',
      oldSource: 'She cancelled her east clinic visit.',
      newQuote: 'She met ... east clinic',
      oldQuote: 'cancelled her east clinic visit',
    },
    {
      name: 'Multiple abbreviations Mr., Mrs., Ms., e.g. in gap',
      newSource: 'Mr. Chen and Mrs. Li met Ms. Wu, e.g. at the west gate.',
      oldSource: 'Nobody met at the west gate.',
      newQuote: 'Mr. Chen ... west gate',
      oldQuote: 'Nobody met at the west gate',
    },
    {
      name: 'Latin abbreviation i.e. in gap',
      newSource: 'The cafe was closed, i.e. no coffee was served today.',
      oldSource: 'The cafe served coffee all day.',
      newQuote: 'cafe was closed ... no coffee was served',
      oldQuote: 'cafe served coffee all day',
    },
  ];

  for (const item of cases) {
    const [newMem, oldMem, newSources, oldSources] = makeEventPair(item.newSource, item.oldSource);
    const bound = bindEventContradictionRationale(
      '',
      newMem,
      oldMem,
      newSources,
      oldSources,
      null,
      null,
      [item.newQuote, item.oldQuote],
    );
    assert.ok(bound, `Expected grounded contradiction for: ${item.name}`);
    assert.equal(
      eventContradictionIsGrounded('', newMem, oldMem, newSources, oldSources, null, null, [item.newQuote, item.oldQuote]),
      true,
      `Expected eventContradictionIsGrounded=true for: ${item.name}`,
    );
  }
});

test('quoteRange still rejects genuine cross-sentence and cross-line quotes', () => {
  const rejectedCases = [
    {
      name: 'Chinese period 。 sentence boundary',
      newSource: '第一句说展馆开门。第二句说其实闭馆了。',
      oldSource: '展馆全天正常开放。',
      newQuote: '第一句说展馆开门...其实闭馆了',
      oldQuote: '展馆全天正常开放',
    },
    {
      name: 'English period sentence boundary',
      newSource: 'The museum was closed. Lin went home immediately.',
      oldSource: 'The museum was open all day.',
      newQuote: 'museum was closed...went home',
      oldQuote: 'museum was open',
    },
    {
      name: 'Sentence ending right after decimal 3.5.',
      newSource: 'The distance was 3.5. Then they cancelled the hike.',
      oldSource: 'They completed the hike.',
      newQuote: 'distance was 3.5...cancelled the hike',
      oldQuote: 'completed the hike',
    },
    {
      name: 'Sentence boundary after Dr. Lin.',
      newSource: 'She met Dr. Lin. Then she left the clinic.',
      oldSource: 'She stayed at the clinic.',
      newQuote: 'met Dr. Lin...left the clinic',
      oldQuote: 'stayed at the clinic',
    },
    {
      name: 'Question mark boundary',
      newSource: 'Is the museum open? No, it is closed.',
      oldSource: 'The museum is definitely open.',
      newQuote: 'museum open...it is closed',
      oldQuote: 'definitely open',
    },
    {
      name: 'Exclamation mark boundary',
      newSource: 'The gate is locked! Nobody can enter.',
      oldSource: 'The gate is wide open.',
      newQuote: 'gate is locked...can enter',
      oldQuote: 'gate is wide open',
    },
    {
      name: 'Semicolon boundary',
      newSource: 'The east wing closed; the west wing stayed open.',
      oldSource: 'The east wing stayed open.',
      newQuote: 'east wing closed...west wing stayed open',
      oldQuote: 'east wing stayed open',
    },
    {
      name: 'Newline boundary',
      newSource: 'The east wing closed\nand everyone left.',
      oldSource: 'The east wing stayed open.',
      newQuote: 'east wing closed...everyone left',
      oldQuote: 'east wing stayed open',
    },
  ];

  for (const item of rejectedCases) {
    const [newMem, oldMem, newSources, oldSources] = makeEventPair(item.newSource, item.oldSource);
    const bound = bindEventContradictionRationale(
      '',
      newMem,
      oldMem,
      newSources,
      oldSources,
      null,
      null,
      [item.newQuote, item.oldQuote],
    );
    assert.equal(bound, null, `Expected cross-sentence quote to be rejected for: ${item.name}`);
  }
});

test('selectAssociationBudget maintains strict weak ordering when similarity is absent or non-finite', () => {
  const options = { ...DEFAULT_OPTIONS, maximumAssociationsPerNode: 10 };
  // Construct candidates with identical associationPriority so tie-breaking reaches similarity.lexical / combined.
  // For similarity.combined = 0.82 and minimumAssociationSimilarity = 0.68:
  // edgeWeight = 0.65 + (0.82 - 0.68) / (1 - 0.68) * 0.35 = 0.803125
  // priority = 0.803125 * 0.82 = 0.6585625
  const tiedPriority = (0.65 + ((0.82 - 0.68) / (1 - 0.68)) * 0.35) * 0.82;

  const candHighLex = {
    fromMemoryId: 'm-z',
    toMemoryId: 'm-1',
    similarity: { lexical: 0.5, combined: 0.82 },
  };
  const candLowLex = {
    fromMemoryId: 'm-b',
    toMemoryId: 'm-2',
    similarity: { lexical: 0.1, combined: 0.82 },
  };
  const candNoSimilarityA = {
    fromMemoryId: 'm-a',
    toMemoryId: 'm-3',
    weight: tiedPriority,
    confidence: 1,
  };
  const candNoSimilarityB = {
    fromMemoryId: 'm-c',
    toMemoryId: 'm-4',
    weight: tiedPriority,
    confidence: 1,
  };
  const candNaNSimilarity = {
    fromMemoryId: 'm-d',
    toMemoryId: 'm-5',
    similarity: { lexical: Number.NaN, combined: Number.NaN },
  };

  const base = [candHighLex, candLowLex, candNoSimilarityA, candNoSimilarityB, candNaNSimilarity];
  const expectedOrder = ['m-z', 'm-b', 'm-a', 'm-c', 'm-d'];

  // Verify permutation invariance across multiple distinct shuffles (strict weak ordering).
  const permutations = [
    [candHighLex, candLowLex, candNoSimilarityA, candNoSimilarityB, candNaNSimilarity],
    [candNaNSimilarity, candNoSimilarityB, candNoSimilarityA, candLowLex, candHighLex],
    [candNoSimilarityA, candHighLex, candNaNSimilarity, candLowLex, candNoSimilarityB],
    [candLowLex, candNoSimilarityB, candHighLex, candNoSimilarityA, candNaNSimilarity],
    [candNoSimilarityB, candNaNSimilarity, candLowLex, candNoSimilarityA, candHighLex],
  ];

  for (const input of permutations) {
    const selected = selectAssociationBudget(input, options);
    assert.deepEqual(
      selected.map(item => item.fromMemoryId),
      expectedOrder,
      `Order must be invariant across input permutations: ${JSON.stringify(input.map(i => i.fromMemoryId))}`,
    );
  }
  assert.equal(base.length, 5);
});
