const schemaKeys = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'enum',
  'minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'minItems', 'maxItems', 'uniqueItems', 'description', 'title']);
const indent = depth => '  '.repeat(depth);
const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const annotation = text => typeof text === 'string' && text.trim()
  ? ` /* ${text.trim().replace(/\s+/gu, ' ').replaceAll('*/', '* /')} */` : '';
const capitalized = text => text[0].toUpperCase() + text.slice(1);
const nodeTypes = node => Array.isArray(node?.type) ? node.type : node?.type ? [node.type] : [];

function remainingConstraints(node, consumed) {
  const fields = Object.entries(node).filter(([key]) => !consumed.has(key) && !['description', 'title'].includes(key));
  return fields.length ? ` (JSON Schema ${JSON.stringify(Object.fromEntries(fields))})` : '';
}

function bounds(min, max, unit = '') {
  if (min === undefined && max === undefined) return '';
  const range = min === max ? min : min === undefined ? `≤${max}` : max === undefined ? `≥${min}` : `${min}–${max}`;
  return ` (${range}${unit})`;
}

/** Render the model's output contract. The original schema remains available for validation. */
export function renderModelContract(schema) {
  const shapes = new Map();
  const signatures = new WeakMap();
  const definitions = [];
  const names = new Set(['Output']);

  function collect(node, field) {
    if (!node || typeof node !== 'object') return;
    const { description, title, ...shape } = node;
    if (node.properties || node.anyOf || node.pattern) {
      const signature = JSON.stringify(Object.fromEntries(Object.keys(shape).sort().map(key => [key, shape[key]])));
      signatures.set(node, signature);
      if (!shapes.has(signature)) shapes.set(signature, { count: 0, fields: new Set(), notes: new Set() });
      const entry = shapes.get(signature);
      entry.count++;
      entry.notes.add(description);
      if (typeof title === 'string' && identifier.test(title)) entry.title ??= title;
      if (field && identifier.test(field)) entry.fields.add(field);
    }
    for (const [key, child] of Object.entries(node.properties || {})) collect(child, key);
    for (const child of node.anyOf || []) collect(child, field);
    collect(node.items, field);
    collect(node.additionalProperties, field);
  }

  function objectType(node, depth) {
    const required = new Set(node.required || []);
    const properties = node.properties || {};
    const keys = new Set([...Object.keys(properties), ...required]);
    if (!keys.size && node.additionalProperties !== false && typeof node.additionalProperties !== 'object') return 'object';
    const lines = [...keys].map(key => {
      const name = identifier.test(key) ? key : JSON.stringify(key);
      return `${name}${required.has(key) ? '' : '?'}: ${render(properties[key], depth + 1)}`;
    });
    if (typeof node.additionalProperties === 'object') lines.push(`...: ${render(node.additionalProperties, depth + 1)}`);
    else if (node.additionalProperties !== false) lines.push('...');
    if (!lines.length) return '{}';
    const compact = lines.join(', ');
    if (node !== schema && compact.length <= 112 && !compact.includes('\n')) return `{ ${compact} }`;
    return `{\n${lines.map(line => indent(depth + 1) + line).join('\n')}\n${indent(depth)}}`;
  }

  function expression(node, depth) {
    const types = nodeTypes(node);
    if (node.enum || node.anyOf) {
      const consumed = new Set([node.enum ? 'enum' : 'anyOf']);
      const implied = node.enum ? node.enum.map(value => [value === null ? 'null' : Array.isArray(value) ? 'array'
        : typeof value, ...(Number.isInteger(value) ? ['integer'] : [])]) : node.anyOf.map(nodeTypes);
      if (implied.every(options => options.length && (node.enum ? options.some(type => types.includes(type))
        : options.every(type => types.includes(type))))) consumed.add('type');
      const choices = node.enum ? node.enum.map(value => JSON.stringify(value)) : node.anyOf.map(choice => render(choice, depth));
      return choices.join(' | ') + remainingConstraints(node, consumed);
    }
    const choices = (types.length ? types : [node.properties ? 'object' : node.items ? 'array' : 'any']).map(type => {
      if (type === 'object') return objectType(node, depth);
      if (type === 'array') return `Array<${render(node.items, depth)}>${bounds(node.minItems, node.maxItems, ' items')}${node.uniqueItems ? ' (unique)' : ''}`;
      if (type === 'number' || type === 'integer') return type + bounds(node.minimum, node.maximum);
      if (type !== 'string') return type;
      const nonempty = node.minLength === 1 && node.maxLength === undefined;
      const length = nonempty ? '' : bounds(node.minLength, node.maxLength, ' chars');
      return `${nonempty ? 'nonempty ' : ''}string${length}`
        + (node.pattern ? ` matching ${JSON.stringify(node.pattern)}` : '') + (node.format ? ` (${node.format})` : '');
    });
    return choices.join(' | ') + remainingConstraints(node, schemaKeys);
  }

  function render(node, depth, allowAlias = true) {
    if (!node || typeof node !== 'object') return node === false ? 'never' : 'any';
    const shared = allowAlias && shapes.get(signatures.get(node));
    if (shared?.count > 1) {
      const sharedNote = shared.notes.size === 1;
      if (!shared.name) {
        const field = [...shared.fields].sort((left, right) => left.length - right.length)[0] || 'Value';
        const [singleKey, ...others] = Object.keys(node.properties || {});
        const suffix = singleKey && !others.length && identifier.test(singleKey) && singleKey !== field ? capitalized(singleKey) : '';
        const base = shared.title || capitalized(field) + suffix;
        let name = base;
        for (let index = 2; names.has(name); index++) name = base + index;
        names.add(name);
        shared.name = name;
        definitions.push(`${name} = ${expression(node, 0)}${sharedNote ? annotation(node.description) : ''}`);
      }
      return shared.name + (sharedNote ? '' : annotation(node.description));
    }
    return expression(node, depth) + annotation(node.description);
  }

  collect(schema, 'Output');
  const output = render(schema, 0, false);
  return [...definitions, `Output = ${output}`].join('\n');
}
