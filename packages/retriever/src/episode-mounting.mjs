const CHILD_INDENT = '     ';

export function groupEpisodeChildren(nodes, episodeParentByChildId, skipGrouping = false) {
  const mountedParentIds = new Set();
  const parentIdByChildId = new Map();
  if (skipGrouping || !Array.isArray(nodes) || nodes.length < 2 || !episodeParentByChildId?.size) {
    return { orderedNodes: nodes || [], mountedParentIds, parentIdByChildId };
  }
  const nodeById = new Map(nodes.map(node => [node.id, node]));
  const childrenByParent = new Map();
  for (const node of nodes) {
    const parentId = episodeParentByChildId.get(node.id);
    if (!parentId || parentId === node.id || !nodeById.has(parentId)) continue;
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
    childrenByParent.get(parentId).push(node);
    parentIdByChildId.set(node.id, parentId);
    mountedParentIds.add(parentId);
  }
  if (!mountedParentIds.size) {
    return { orderedNodes: nodes, mountedParentIds, parentIdByChildId };
  }
  const orderedNodes = [];
  const emitted = new Set();
  for (const node of nodes) {
    if (emitted.has(node.id)) continue;
    const rootId = mountedParentIds.has(node.id) ? node.id : parentIdByChildId.get(node.id);
    if (rootId) {
      const parent = nodeById.get(rootId);
      orderedNodes.push(parent);
      emitted.add(parent.id);
      for (const child of childrenByParent.get(rootId) || []) {
        if (emitted.has(child.id)) continue;
        orderedNodes.push(child);
        emitted.add(child.id);
      }
    } else {
      orderedNodes.push(node);
      emitted.add(node.id);
    }
  }
  return { orderedNodes, mountedParentIds, parentIdByChildId };
}

export function attachClusterFields(record, nodeId, mountedParentIds, parentIdByChildId) {
  const isParent = mountedParentIds.has(nodeId);
  const parentEpisodeId = parentIdByChildId.get(nodeId);
  if (!isParent && !parentEpisodeId) return record;
  return {
    ...record,
    ...(isParent && { clusterRootId: nodeId }),
    ...(parentEpisodeId && { parentEpisodeId }),
  };
}

function isSameClusterLink(prevRecord, currRecord, prevMounted, currMounted) {
  if (!currMounted) return false;
  const parentId = currRecord.parentEpisodeId;
  return parentId === (prevRecord.clusterRootId || prevRecord.memoryId)
    || (prevMounted && parentId === prevRecord.parentEpisodeId);
}

export function createMountedRecordLayout(episodeChildLabel) {
  const childPrefix = `  └─ [${episodeChildLabel}] `;
  const indentLines = value => value.split('\n').map(line => CHILD_INDENT + line).join('\n');

  return {
    formatRecordText(record, label, body, seenRoots) {
      const parentId = record.parentEpisodeId;
      const mounted = Boolean(parentId && seenRoots.has(parentId));
      const rootId = record.clusterRootId || record.memoryId;
      if (rootId) seenRoots.add(rootId);
      const text = mounted ? childPrefix + label + indentLines(body) : label + body;
      return { text, mounted };
    },
    joinRecords(records, selected, mountedFlags) {
      let joined = '';
      for (let index = 0; index < records.length; index++) {
        if (index > 0) {
          const same = isSameClusterLink(selected[index - 1].record, selected[index].record,
            mountedFlags[index - 1], mountedFlags[index]);
          joined += same ? '\n' : '\n\n';
        }
        joined += records[index].text;
      }
      return joined;
    },
    measureRequiredChars(parts, capped) {
      const seenRoots = new Set();
      let required = 0;
      let prevMounted = false;
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        const record = part.record;
        const parentId = record.parentEpisodeId;
        const mounted = Boolean(parentId && seenRoots.has(parentId));
        if (index > 0) {
          required += isSameClusterLink(parts[index - 1].record, record, prevMounted, mounted) ? 1 : 2;
        }
        const rootId = record.clusterRootId || record.memoryId;
        if (rootId) seenRoots.add(rootId);
        prevMounted = mounted;
        const end = part.endings[capped[index] - 1] + part.base;
        required += part.label.length + end - part.offset + Number(end < part.sourceLength);
        if (mounted) {
          const sliceText = part.accessor.slice(part.offset - part.base, end - part.base).text;
          required += childPrefix.length + sliceText.split('\n').length * CHILD_INDENT.length;
        }
      }
      return required;
    },
  };
}
