export const ASSOCIATION_PROVENANCE = 'association-builder-v1';
export const EXCLUDED_ASSOCIATION_KINDS = "'utterance', 'episode', 'topic', 'topic_or_episode'";

export function associationWorldsDiffer(left, right) {
  return ['reality', 'world_id', 'world_frame'].map(field => `${left}.${field} IS NOT ${right}.${field}`).join(' OR ');
}

export function installAssociationChangeTracking(database) {
  const excluded = EXCLUDED_ASSOCIATION_KINDS;
  const addLink = row => `INSERT INTO association_graph_changes
    SELECT node.agent_id, 'entity', json_array(${row}.entity_id, ${row}.memory_id) FROM memory_nodes AS node
    WHERE node.id = ${row}.memory_id AND node.status = 'active' AND node.kind NOT IN (${excluded}) ON CONFLICT DO NOTHING;`;
  const previousThread = ['from', 'to'].map((end, index) => `INSERT INTO association_graph_changes
    SELECT OLD.agent_id, 'thread', edge.${index ? 'from' : 'to'}_memory_id
    FROM memory_edges AS edge INDEXED BY memory_edges_${end}
    WHERE edge.agent_id = OLD.agent_id AND edge.${end}_memory_id = OLD.id
      AND edge.relation = 'same_thread' AND edge.provenance = '${ASSOCIATION_PROVENANCE}' ON CONFLICT DO NOTHING;`).join('\n');
  const previousEntities = `INSERT INTO association_graph_changes
    SELECT OLD.agent_id, 'entity', json_array(link.entity_id, OLD.id) FROM memory_entities AS link
    WHERE link.memory_id = OLD.id AND OLD.status = 'active' AND OLD.kind NOT IN (${excluded}) ON CONFLICT DO NOTHING;`;
  const currentEntities = previousEntities.replaceAll('OLD.', 'NEW.');
  const worldChanged = associationWorldsDiffer('OLD', 'NEW');
  const orderFields = ['status', 'kind', 'event_date', 'event_start', 'valid_from', 'known_at', 'recorded_at'];
  const orderingChanged = orderFields.map(field => `OLD.${field} IS NOT NEW.${field}`).join(' OR ');

  database.exec(`
    CREATE TABLE association_graph_changes (
      agent_id TEXT NOT NULL, scope TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (agent_id, scope, value)
    ) STRICT;
    INSERT INTO association_graph_changes
      SELECT DISTINCT agent_id, 'full', '' FROM memory_nodes;
    INSERT INTO association_graph_changes
      SELECT agent_id, 'foreign-shares', id FROM memory_edges
      WHERE relation = 'shares_entity' AND provenance <> '${ASSOCIATION_PROVENANCE}';

    CREATE TRIGGER association_graph_link_insert AFTER INSERT ON memory_entities BEGIN
      ${addLink('NEW')}
    END;
    CREATE TRIGGER association_graph_link_update AFTER UPDATE OF memory_id, entity_id, role ON memory_entities BEGIN
      ${addLink('OLD')}
      ${addLink('NEW')}
    END;
    CREATE TRIGGER association_graph_link_delete BEFORE DELETE ON memory_entities BEGIN
      ${addLink('OLD')}
    END;
    CREATE TRIGGER association_graph_entity_name AFTER UPDATE OF canonical_name, kind ON entities
    WHEN OLD.canonical_name IS NOT NEW.canonical_name OR OLD.kind IS NOT NEW.kind BEGIN
      INSERT INTO association_graph_changes VALUES (NEW.agent_id, 'entity', json_array(NEW.id, '')) ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER association_graph_node_delete BEFORE DELETE ON memory_nodes BEGIN
      ${previousEntities}
    END;
    CREATE TRIGGER association_graph_node_order AFTER UPDATE OF reality, world_id, world_frame, ${orderFields.join(', ')} ON memory_nodes
    WHEN ${worldChanged} OR ${orderingChanged} BEGIN
      ${previousEntities}
      ${currentEntities}
      INSERT INTO association_graph_changes
        SELECT NEW.agent_id, 'world', NEW.id WHERE ${worldChanged} ON CONFLICT DO NOTHING;
      INSERT INTO association_graph_changes
        SELECT NEW.agent_id, 'budget', NEW.id WHERE (OLD.status IS NOT NEW.status OR OLD.kind IS NOT NEW.kind)
          AND (OLD.kind NOT IN (${excluded}) OR NEW.kind NOT IN (${excluded})) ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER association_graph_thread_scope AFTER UPDATE OF
      canonical_key, reality, world_id, world_frame, status, kind, event_date, event_start ON memory_nodes
    WHEN ${worldChanged} OR OLD.canonical_key IS NOT NEW.canonical_key OR OLD.status IS NOT NEW.status
      OR OLD.kind IS NOT NEW.kind OR OLD.event_date IS NOT NEW.event_date OR OLD.event_start IS NOT NEW.event_start BEGIN
      ${previousThread}
    END;
    CREATE TRIGGER association_graph_derived_edge_delete AFTER DELETE ON memory_edges
    WHEN OLD.relation IN ('same_thread', 'shares_entity') AND OLD.provenance = '${ASSOCIATION_PROVENANCE}' BEGIN
      INSERT INTO association_graph_changes VALUES
        (OLD.agent_id, CASE OLD.relation WHEN 'same_thread' THEN 'thread' ELSE 'share' END, OLD.from_memory_id),
        (OLD.agent_id, CASE OLD.relation WHEN 'same_thread' THEN 'thread' ELSE 'share' END, OLD.to_memory_id) ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER association_graph_foreign_shares_delete AFTER DELETE ON memory_edges
    WHEN OLD.relation = 'shares_entity' AND OLD.provenance <> '${ASSOCIATION_PROVENANCE}' BEGIN
      DELETE FROM association_graph_changes WHERE agent_id = OLD.agent_id AND scope = 'foreign-shares' AND value = OLD.id;
      INSERT INTO association_graph_changes VALUES (OLD.agent_id, 'full', '') ON CONFLICT DO NOTHING;
    END;
  `);

  const removePreviousForeignShare = `
    DELETE FROM association_graph_changes WHERE agent_id = OLD.agent_id AND scope = 'foreign-shares' AND value = OLD.id
      AND OLD.relation = 'shares_entity' AND OLD.provenance <> '${ASSOCIATION_PROVENANCE}';
    INSERT INTO association_graph_changes
      SELECT OLD.agent_id, 'full', '' WHERE OLD.relation = 'shares_entity' AND OLD.provenance <> '${ASSOCIATION_PROVENANCE}'
        AND (NEW.relation <> OLD.relation OR NEW.provenance <> OLD.provenance OR NEW.agent_id <> OLD.agent_id
          OR NEW.from_memory_id <> OLD.from_memory_id OR NEW.to_memory_id <> OLD.to_memory_id)
      ON CONFLICT DO NOTHING;`;
  for (const [name, event] of [
    ['insert', 'INSERT'],
    ['update', 'UPDATE OF agent_id, from_memory_id, to_memory_id, provenance, relation, weight, confidence, metadata_json'],
  ]) database.exec(`
    CREATE TRIGGER association_graph_edge_${name} AFTER ${event} ON memory_edges
    WHEN NEW.provenance = '${ASSOCIATION_PROVENANCE}' OR NEW.relation = 'shares_entity'
      ${name === 'update' ? "OR OLD.relation = 'shares_entity'" : ''} BEGIN
      ${name === 'update' ? removePreviousForeignShare : ''}
      INSERT INTO association_graph_changes
        SELECT NEW.agent_id, 'foreign-shares', NEW.id WHERE NEW.relation = 'shares_entity'
          AND NEW.provenance <> '${ASSOCIATION_PROVENANCE}' ON CONFLICT DO NOTHING;
      INSERT INTO association_graph_changes
        SELECT NEW.agent_id, 'budget', NEW.from_memory_id WHERE NEW.relation = 'associated_with'
          AND NEW.provenance = '${ASSOCIATION_PROVENANCE}' ON CONFLICT DO NOTHING;
      INSERT INTO association_graph_changes
        SELECT NEW.agent_id, 'share', NEW.from_memory_id WHERE NEW.relation = 'shares_entity'
          AND NEW.provenance = '${ASSOCIATION_PROVENANCE}' ON CONFLICT DO NOTHING;
      INSERT INTO association_graph_changes
        SELECT NEW.agent_id, 'world', NEW.from_memory_id FROM memory_nodes AS source
        CROSS JOIN memory_nodes AS target ON target.id = NEW.to_memory_id AND target.agent_id = NEW.agent_id
        WHERE source.id = NEW.from_memory_id AND source.agent_id = NEW.agent_id
          AND NEW.provenance = '${ASSOCIATION_PROVENANCE}' AND NEW.relation <> 'shares_entity'
          AND (${associationWorldsDiffer('source', 'target')}) ON CONFLICT DO NOTHING;
    END;
  `);
}
