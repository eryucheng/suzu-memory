import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryRepository } from '../src/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const corePackageDir = path.resolve(__dirname, '..');
const packagesDir = path.resolve(corePackageDir, '..');

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'of', 'new', 'else', 'do', 'export', 'default',
]);
const REGEX_PRECEDING_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '=>',
]);

function isIdentifierStart(code) {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95
    || code === 36;
}

function isIdentifierPart(code) {
  return isIdentifierStart(code) || (code >= 48 && code <= 57);
}

/**
 * Lexically safe O(N) JS tokenizer that skips comments, string/template literals,
 * and regex literals while preserving code tokens needed for static/dynamic ESM
 * specifier extraction.
 */
function tokenizeEsm(source) {
  const tokens = [];
  const length = source.length;
  const templateBraceDepths = [];
  let index = 0;

  const canStartRegex = () => {
    const previous = tokens.at(-1);
    if (!previous) return true;
    if (previous.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(previous.value);
    if (previous.type === 'punct') return REGEX_PRECEDING_PUNCT.has(previous.value);
    return false;
  };

  const scanTemplateChunk = (startIndex) => {
    let cursor = startIndex;
    let literal = '';
    let hasInterpolation = false;
    while (cursor < length) {
      const ch = source[cursor];
      if (ch === '\\') {
        literal += source.slice(cursor, cursor + 2);
        cursor += 2;
        continue;
      }
      if (ch === '`') {
        cursor += 1;
        return { end: cursor, literal, hasInterpolation };
      }
      if (ch === '$' && source[cursor + 1] === '{') {
        hasInterpolation = true;
        cursor += 2;
        templateBraceDepths.push(0);
        return { end: cursor, literal, hasInterpolation };
      }
      literal += ch;
      cursor += 1;
    }
    return { end: cursor, literal, hasInterpolation };
  };

  while (index < length) {
    const ch = source[index];
    const code = source.charCodeAt(index);

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      index += 1;
      continue;
    }

    // Single-line comment
    if (ch === '/' && source[index + 1] === '/') {
      index += 2;
      while (index < length && source[index] !== '\n') index += 1;
      continue;
    }

    // Multi-line comment
    if (ch === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      index = Math.min(length, index + 2);
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex()) {
      index += 1;
      let inCharClass = false;
      while (index < length) {
        const current = source[index];
        if (current === '\\') {
          index += 2;
          continue;
        }
        if (current === '[') inCharClass = true;
        else if (current === ']') inCharClass = false;
        else if (current === '/' && !inCharClass) {
          index += 1;
          while (index < length && isIdentifierPart(source.charCodeAt(index))) index += 1;
          break;
        } else if (current === '\n') {
          break;
        }
        index += 1;
      }
      tokens.push({ type: 'regex', value: '' });
      continue;
    }

    // Single or double quoted string
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      index += 1;
      let value = '';
      while (index < length) {
        const current = source[index];
        if (current === '\\') {
          value += source[index + 1] ?? '';
          index += 2;
          continue;
        }
        if (current === quote) {
          index += 1;
          break;
        }
        value += current;
        index += 1;
      }
      tokens.push({ type: 'string', value });
      continue;
    }

    // Template literal
    if (ch === '`') {
      const result = scanTemplateChunk(index + 1);
      index = result.end;
      tokens.push(result.hasInterpolation
        ? { type: 'template_head', value: result.literal }
        : { type: 'template_plain', value: result.literal });
      continue;
    }

    // Track braces for template literal interpolations
    if (ch === '{') {
      if (templateBraceDepths.length) templateBraceDepths[templateBraceDepths.length - 1] += 1;
      tokens.push({ type: 'punct', value: '{' });
      index += 1;
      continue;
    }

    if (ch === '}') {
      if (templateBraceDepths.length) {
        if (templateBraceDepths.at(-1) === 0) {
          templateBraceDepths.pop();
          const result = scanTemplateChunk(index + 1);
          index = result.end;
          tokens.push({ type: 'template_tail', value: result.literal });
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] -= 1;
      }
      tokens.push({ type: 'punct', value: '}' });
      index += 1;
      continue;
    }

    // Identifier / keyword
    if (isIdentifierStart(code)) {
      const start = index;
      index += 1;
      while (index < length && isIdentifierPart(source.charCodeAt(index))) index += 1;
      tokens.push({ type: 'ident', value: source.slice(start, index) });
      continue;
    }

    // Numbers
    if (code >= 48 && code <= 57) {
      index += 1;
      while (index < length && (isIdentifierPart(source.charCodeAt(index)) || source[index] === '.')) {
        index += 1;
      }
      tokens.push({ type: 'number', value: '' });
      continue;
    }

    // Two-char arrow operator
    if (ch === '=' && source[index + 1] === '>') {
      tokens.push({ type: 'punct', value: '=>' });
      index += 2;
      continue;
    }

    tokens.push({ type: 'punct', value: ch });
    index += 1;
  }

  return tokens;
}

function isStaticStringToken(token) {
  return token && (token.type === 'string' || token.type === 'template_plain');
}

function extractModuleSpecifiers(source) {
  const tokens = tokenizeEsm(source);
  const specifiers = new Set();

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const previous = tokens[index - 1];
    if (previous?.type === 'punct' && previous.value === '.') continue;

    if (token.type === 'ident' && token.value === 'import') {
      const next = tokens[index + 1];
      if (!next) continue;

      // Dynamic import("...")
      if (next.type === 'punct' && next.value === '(') {
        const arg = tokens[index + 2];
        const afterArg = tokens[index + 3];
        if (isStaticStringToken(arg)
          && afterArg?.type === 'punct'
          && (afterArg.value === ')' || afterArg.value === ',')) {
          specifiers.add(arg.value);
        }
        continue;
      }

      // import.meta
      if (next.type === 'punct' && next.value === '.') continue;

      // Side-effect import "..."
      if (next.type === 'string') {
        specifiers.add(next.value);
        continue;
      }

      // Static import ... from "..."
      let cursor = index + 1;
      while (cursor < tokens.length) {
        const current = tokens[cursor];
        if (current.type === 'punct' && current.value === ';') break;
        if (current.type === 'ident' && current.value === 'from' && tokens[cursor + 1]?.type === 'string') {
          specifiers.add(tokens[cursor + 1].value);
          index = cursor + 1;
          break;
        }
        cursor += 1;
      }
      continue;
    }

    if (token.type === 'ident' && token.value === 'export') {
      const next = tokens[index + 1];
      if (!next) continue;

      // export * from "..." or export * as name from "..."
      if (next.type === 'punct' && next.value === '*') {
        let cursor = index + 2;
        if (tokens[cursor]?.type === 'ident' && tokens[cursor].value === 'as') {
          cursor += 2;
        }
        if (tokens[cursor]?.type === 'ident' && tokens[cursor].value === 'from'
          && tokens[cursor + 1]?.type === 'string') {
          specifiers.add(tokens[cursor + 1].value);
          index = cursor + 1;
        }
        continue;
      }

      // export { ... } from "..."
      if (next.type === 'punct' && next.value === '{') {
        let cursor = index + 2;
        while (cursor < tokens.length && !(tokens[cursor].type === 'punct' && tokens[cursor].value === '}')) {
          cursor += 1;
        }
        if (tokens[cursor]?.type === 'punct' && tokens[cursor].value === '}'
          && tokens[cursor + 1]?.type === 'ident' && tokens[cursor + 1].value === 'from'
          && tokens[cursor + 2]?.type === 'string') {
          specifiers.add(tokens[cursor + 2].value);
          index = cursor + 2;
        }
      }
    }
  }

  return [...specifiers];
}

function listMjsFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  const files = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(fullPath);
    }
  };
  walk(directory);
  return files.sort();
}

function findCycles(adjacency) {
  let nextIndex = 0;
  const indices = new Map();
  const lowlinks = new Map();
  const stack = [];
  const onStack = new Set();
  const cycles = [];

  const strongConnect = (node) => {
    indices.set(node, nextIndex);
    lowlinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const neighbor of adjacency.get(node) || []) {
      if (!adjacency.has(neighbor)) continue;
      if (!indices.has(neighbor)) {
        strongConnect(neighbor);
        lowlinks.set(node, Math.min(lowlinks.get(node), lowlinks.get(neighbor)));
      } else if (onStack.has(neighbor)) {
        lowlinks.set(node, Math.min(lowlinks.get(node), indices.get(neighbor)));
      }
    }

    if (lowlinks.get(node) === indices.get(node)) {
      const component = [];
      for (;;) {
        const member = stack.pop();
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      component.sort();
      const hasSelfLoop = component.length === 1 && (adjacency.get(node)?.has(node) ?? false);
      if (component.length > 1 || hasSelfLoop) {
        const members = new Set(component);
        const edges = [];
        for (const from of component) {
          for (const to of [...(adjacency.get(from) || [])].sort()) {
            if (members.has(to)) edges.push(`${from} -> ${to}`);
          }
        }
        cycles.push({ members: component, edges });
      }
    }
  };

  for (const node of [...adjacency.keys()].sort()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return cycles;
}

function formatCycles(scopeLabel, cycles) {
  return cycles.map((cycle, index) => (
    `${scopeLabel} cycle #${index + 1} (${cycle.members.length} nodes): `
    + `${cycle.members.join(', ')}\n  edges: ${cycle.edges.join('; ')}`
  )).join('\n');
}

function buildInternalPackageGraph(srcDir) {
  const files = listMjsFiles(srcDir);
  const relByAbs = new Map(files.map((abs) => [abs, path.relative(srcDir, abs).replaceAll('\\', '/')]));
  const adjacency = new Map([...relByAbs.values()].map((rel) => [rel, new Set()]));
  const unresolvedRelative = [];

  for (const filePath of files) {
    const fromRel = relByAbs.get(filePath);
    const source = fs.readFileSync(filePath, 'utf8');
    for (const specifier of extractModuleSpecifiers(source)) {
      if (!specifier.startsWith('.')) continue;
      const targetAbs = path.resolve(path.dirname(filePath), specifier);
      const targetRel = relByAbs.get(targetAbs);
      if (targetRel) adjacency.get(fromRel).add(targetRel);
      else if (!fs.existsSync(targetAbs)) unresolvedRelative.push(`${fromRel} -> ${specifier}`);
    }
  }

  return { adjacency, unresolvedRelative };
}

function listWorkspacePackages() {
  const entries = fs.readdirSync(packagesDir, { withFileTypes: true });
  const packages = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(packagesDir, entry.name);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    if (!pkgJson.name) continue;
    packages.push({
      dirName: entry.name,
      name: pkgJson.name,
      dir: pkgDir,
      srcDir: path.join(pkgDir, 'src'),
    });
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name));
}

function matchWorkspacePackageName(specifier, workspacePackageNames) {
  if (workspacePackageNames.has(specifier)) return specifier;
  for (const name of workspacePackageNames) {
    if (specifier.startsWith(`${name}/`)) return name;
  }
  return null;
}

const RETRIEVAL_REPOSITORY_PUBLIC_METHODS = Object.freeze([
  // Retrieval traces & recall reactivation
  'recordRetrievalTrace',
  'getRetrievalTrace',
  'listRetrievalTraces',
  'applyRecallReactivation',
  'recordRetrievalFeedback',
  'listRetrievalFeedback',
  // Retrieval usage tracking
  'findLatestUnboundRetrievalTrace',
  'setRetrievalSessionHead',
  'getRetrievalSessionHead',
  'bindRetrievalUsageResponse',
  'recordRetrievalUsageRequest',
  'getRetrievalUsageRequest',
  'listRetrievalUsageRequests',
  'recordRetrievalUsageAnalysisRun',
  'resolveRetrievalUsageRequest',
  // Reward observations & credit proposals
  'setRewardSessionHead',
  'getRewardSessionHead',
  'bindRewardObservation',
  'recordRewardObservation',
  'getRewardObservation',
  'listRewardObservations',
  'recordRewardAnalysisRun',
  'listRewardAnalysisRuns',
  'recordRewardCreditProposal',
  'getRewardCreditProposal',
  'listRewardCreditProposals',
  'recordRewardPathCreditProposal',
  'getRewardPathCreditProposal',
  'listRewardPathCreditProposals',
  'resolveRewardObservation',
  // Retrieval stats
  'listMemoryRetrievalStats',
  'listEdgeRetrievalStats',
  'listEdgeRetrievalStatsByView',
  // Learning state readers
  'getMemoryAccessibilityState',
  'getMemoryRecallReactivationState',
  'listMemoryRecallReactivationStates',
  'getMemoryConsolidationState',
  'listMemoryConsolidationStates',
  'getMemoryContextUtilityState',
  'listMemoryContextUtilityStates',
  'listMemoryAccessibilityStates',
  'getEdgeRelationUtilityState',
  // Reward credit applications
  'previewRewardCreditApplication',
  'getRewardApplication',
  'listRewardApplications',
  'applyRewardCreditApplication',
  'rollbackRewardCreditApplication',
  // Plasticity shadow runs & applications
  'getPlasticityShadowRun',
  'listPlasticityShadowRuns',
  'recordPlasticityShadowRun',
  'getPlasticityApplication',
  'listPlasticityApplications',
  'applyPlasticityShadowRun',
  'rollbackPlasticityApplication',
  // Affective activation decisions
  'recordAffectiveActivationDecision',
  'listAffectiveActivationDecisions',
  'listEnabledAffectiveActivations',
  // Retrieval context & embeddings
  'getCurrentMemoryRetrievalContext',
  'listMemoryRetrievalContexts',
  'upsertMemoryRetrievalContext',
  'upsertEmbedding',
  'listEmbeddings',
  'readEmbeddingRows',
  // Search index & graph expansion
  'syncSearch',
  'syncSearchEntry',
  'searchShortLexical',
  'search',
  'expand',
]);

test('@suzu-memory/core internal ESM dependency graph has zero cycles', () => {
  const coreSrcDir = path.join(corePackageDir, 'src');
  const { adjacency, unresolvedRelative } = buildInternalPackageGraph(coreSrcDir);
  assert.ok(adjacency.size > 0, 'Expected @suzu-memory/core src modules to be scanned.');
  assert.deepEqual(unresolvedRelative, [], `Unresolved relative imports in @suzu-memory/core:\n${unresolvedRelative.join('\n')}`);
  const cycles = findCycles(adjacency);
  assert.equal(cycles.length, 0, formatCycles('@suzu-memory/core', cycles));
});

test('all workspace packages have zero internal cycles and zero cross-package cycles', () => {
  const packages = listWorkspacePackages();
  assert.ok(packages.length > 0, 'Expected workspace packages to be discovered.');
  const workspacePackageNames = new Set(packages.map((pkg) => pkg.name));
  const crossPackageAdjacency = new Map(packages.map((pkg) => [pkg.name, new Set()]));

  for (const pkg of packages) {
    const { adjacency, unresolvedRelative } = buildInternalPackageGraph(pkg.srcDir);
    assert.deepEqual(
      unresolvedRelative,
      [],
      `Unresolved relative imports in ${pkg.name}:\n${unresolvedRelative.join('\n')}`,
    );
    const internalCycles = findCycles(adjacency);
    assert.equal(internalCycles.length, 0, formatCycles(pkg.name, internalCycles));

    for (const filePath of listMjsFiles(pkg.srcDir)) {
      const source = fs.readFileSync(filePath, 'utf8');
      for (const specifier of extractModuleSpecifiers(source)) {
        if (specifier.startsWith('.')) continue;
        const targetPackage = matchWorkspacePackageName(specifier, workspacePackageNames);
        if (targetPackage) crossPackageAdjacency.get(pkg.name).add(targetPackage);
      }
    }
  }

  const crossPackageCycles = findCycles(crossPackageAdjacency);
  assert.equal(crossPackageCycles.length, 0, formatCycles('workspace', crossPackageCycles));
  assert.deepEqual(
    [...(crossPackageAdjacency.get('@suzu-memory/core') || [])],
    [],
    '@suzu-memory/core must not import any other workspace package.',
  );
});

test('MemoryRepository prototype preserves all 68 retrieval, learning, reward, plasticity, affective, context, and search methods', () => {
  assert.equal(RETRIEVAL_REPOSITORY_PUBLIC_METHODS.length, 68);
  for (const methodName of RETRIEVAL_REPOSITORY_PUBLIC_METHODS) {
    const descriptor = Object.getOwnPropertyDescriptor(MemoryRepository.prototype, methodName);
    assert.ok(descriptor, `Expected MemoryRepository.prototype.${methodName} to be defined.`);
    assert.equal(typeof descriptor.value, 'function', `Expected ${methodName} to be a function.`);
    assert.equal(descriptor.enumerable, false, `Expected ${methodName} to be non-enumerable.`);
    assert.equal(descriptor.writable, true, `Expected ${methodName} to be writable.`);
    assert.equal(descriptor.configurable, true, `Expected ${methodName} to be configurable.`);
  }
});
