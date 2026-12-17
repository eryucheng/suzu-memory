export function trackStructureProposalReads(t, target) {
  const reads = [];
  const prepare = target.prepare;
  t.mock.method(target, 'prepare', function (sql) {
    const statement = prepare.call(this, sql);
    if (/^\s*(?:SELECT|WITH)\b[\s\S]*\bmemory_structure_proposals\b/i.test(sql)) {
      for (const method of ['get', 'all', 'iterate']) {
        const execute = statement[method].bind(statement);
        statement[method] = (...args) => {
          const result = execute(...args);
          const rows = method === 'get' ? [result].filter(Boolean) : [...result];
          reads.push(rows.map(row => row.id));
          return method === 'iterate' ? rows.values() : result;
        };
      }
    }
    return statement;
  });
  return reads;
}
