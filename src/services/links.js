/**
 * Bidirectional wiki-links / #tags — local derived index (never synced).
 * Mirrors notes-app.services.link.
 */
import { get, getAll, getAllByIndex, req, transaction } from '../db/idb.js';
import { DATE_TITLE_RE, docPath, navigate } from '../router.js';
import { tagTargetsFromText, wikiTargetsFromText } from '../editor/wiki.js';
import { fold } from '../search/text.js';
import { createDocument, findDailyByTitle } from './notes.js';

export async function findDocumentByTitle(title) {
  const exactRows = await getAllByIndex('documents', 'title', title);
  const exact = exactRows.find((d) => !d.deleted_at);
  if (exact) return exact;

  const targetFolded = fold(title);
  if (!targetFolded) return null;
  const allDocs = await getAll('documents');
  return allDocs.find((d) => !d.deleted_at && d.title && fold(d.title) === targetFolded) || null;
}

export async function openOrCreateByTitle(title) {
  const clean = String(title || '').trim().replace(/^#/, '');
  if (!clean) return null;

  if (DATE_TITLE_RE.test(clean)) {
    const daily = await findDailyByTitle(clean);
    if (daily) {
      navigate(docPath({ id: daily.id, type: daily.type, title: daily.title }));
      return daily.id;
    }
  }

  const found = await findDocumentByTitle(clean);
  if (found) {
    navigate(docPath({ id: found.id, type: found.type, title: found.title }));
    return found.id;
  }

  const doc = await createDocument({ title: clean, type: 'normal' });
  navigate(`/doc/${doc.id}?edit=1`);
  return doc.id;
}

export async function openBlockRef(blockId) {
  const blk = await get('blocks', blockId);
  if (!blk || blk.deleted_at) return null;
  const doc = await get('documents', blk.document_id);
  if (!doc || doc.deleted_at) return null;
  navigate(docPath({ id: doc.id, type: doc.type, title: doc.title, blockId }));
  return doc.id;
}

export async function handleLinkTap(target) {
  if (target && typeof target === 'object') {
    if (target.type === 'block' && target.id) return openBlockRef(target.id);
    if (target.type === 'tag' && target.tag) {
      const clean = String(target.tag).trim().replace(/^#/, '');
      if (!clean) return null;
      navigate(`/tags/${encodeURIComponent(clean)}`);
      return clean;
    }
  }
  if (typeof target === 'string') return openOrCreateByTitle(target);
  return null;
}

function rankMatch(items, query, key = (x) => x) {
  const q = fold(String(query || '').trim());
  const list = items || [];
  if (!q) return list.slice(0, 20);
  const scored = [];
  list.forEach((item) => {
    const folded = fold(String(key(item)));
    let score = 0;
    if (folded === q) score = 1;
    else if (folded.startsWith(q)) score = 2;
    else if (folded.includes(q)) score = 3;
    if (score) scored.push({ item, score });
  });
  return scored.sort((a, b) => a.score - b.score || key(a.item).localeCompare(key(b.item)))
    .slice(0, 20)
    .map((s) => s.item);
}

export async function documentTitles() {
  const docs = await getAll('documents');
  return docs
    .filter((d) => !d.deleted_at && d.title)
    .map((d) => d.title)
    .sort((a, b) => a.localeCompare(b));
}

export async function cachedTags() {
  const rows = await getAll('block_links');
  const tags = new Set();
  rows.forEach((r) => {
    if (r.link_type === 'tag' && r.target_id) tags.add(r.target_id);
  });
  return [...tags].sort((a, b) => a.localeCompare(b));
}

/** Group mention rows by documentId, sorted alphabetically by document title. */
export function groupMentionsByDoc(rows) {
  const map = new Map();
  (rows || []).forEach((r) => {
    let g = map.get(r.documentId);
    if (!g) {
      g = {
        documentId: r.documentId,
        title: r.title || '',
        type: r.type || 'normal',
        mentions: [],
      };
      map.set(r.documentId, g);
    }
    g.mentions.push(r);
  });
  return [...map.values()].sort((a, b) => (
    (a.title || '').localeCompare(b.title || '')
    || a.documentId.localeCompare(b.documentId)
  ));
}

/** All #tags with how many active documents mention each (single readonly tx). */
export function listTagsWithCounts() {
  return transaction(['block_links', 'blocks', 'documents'], 'readonly', async (s) => {
    const links = await req(s.block_links.getAll());
    const tagLinks = links.filter((r) => r.link_type === 'tag' && r.target_id);
    if (!tagLinks.length) return [];

    const docs = await req(s.documents.getAll());
    const activeDocIds = new Set(docs.filter((d) => !d.deleted_at).map((d) => d.id));

    const uniqueBlockIds = [...new Set(tagLinks.map((r) => r.source_id))];
    const blocks = await Promise.all(uniqueBlockIds.map((bid) => req(s.blocks.get(bid))));
    const blockDocMap = new Map();
    blocks.forEach((blk) => {
      if (blk && !blk.deleted_at && activeDocIds.has(blk.document_id)) {
        blockDocMap.set(blk.id, blk.document_id);
      }
    });

    const byTag = new Map();
    tagLinks.forEach((r) => {
      const docId = blockDocMap.get(r.source_id);
      if (!docId) return;
      let set = byTag.get(r.target_id);
      if (!set) {
        set = new Set();
        byTag.set(r.target_id, set);
      }
      set.add(docId);
    });

    return [...byTag.entries()]
      .map(([tag, ids]) => ({ tag, count: ids.size }))
      .sort((a, b) => a.tag.localeCompare(b.tag));
  });
}

/** Documents that mention `#tag` (tag links only), grouped with mention snippets. */
export async function notesForTag(tag) {
  const clean = String(tag || '').trim().replace(/^#/, '');
  if (!clean) return [];
  const rows = (await backlinksForTitle(clean)).filter((r) => r.linkType === 'tag');
  return groupMentionsByDoc(rows);
}

export async function linkSuggestions(query) {
  return rankMatch(await documentTitles(), query);
}

export async function tagSuggestions(query) {
  return rankMatch(await cachedTags(), query);
}

/** Non-empty blocks for `((` autocomplete — returns [{ id, label }]. */
export async function blockSuggestions(query) {
  const blocks = await getAll('blocks');
  const rawQ = String(query || '').trim().toLowerCase();
  const foldedQ = fold(rawQ);
  const candidates = blocks
    .filter((b) => !b.deleted_at && b.text && b.text.trim().length > 0)
    .map((b) => ({
      id: b.id,
      label: b.text.replace(/\s+/g, ' ').trim().slice(0, 32),
      folded: fold(b.text),
    }));

  const matched = foldedQ
    ? candidates.filter((c) => c.folded.includes(foldedQ) || c.id.toLowerCase().startsWith(rawQ))
    : candidates;

  return matched.slice(0, 15).map(({ id, label }) => ({ id, label }));
}

export async function clearLinksForIds(ids) {
  const valid = [...new Set((ids || []).filter(Boolean))];
  if (!valid.length) return;
  await transaction('block_links', 'readwrite', async (s) => {
    const idx = s.block_links.index('source_id');
    const lists = await Promise.all(valid.map((id) => req(idx.getAll(id))));
    lists.forEach((rows) => {
      rows.forEach((r) => s.block_links.delete([r.source_id, r.target_id, r.link_type]));
    });
  });
}

export function clearLinksForBlock(blockId) {
  return clearLinksForIds(blockId ? [blockId] : []);
}

export async function rebuildLinksForRows(rows) {
  const valid = (rows || []).filter((r) => r?.id);
  if (!valid.length) return;
  await transaction('block_links', 'readwrite', async (s) => {
    const idx = s.block_links.index('source_id');
    const existingLists = await Promise.all(valid.map((r) => req(idx.getAll(r.id))));
    valid.forEach((row, i) => {
      existingLists[i].forEach((r) => s.block_links.delete([r.source_id, r.target_id, r.link_type]));
      const text = row.text || '';
      wikiTargetsFromText(text).forEach((target) => {
        s.block_links.put({ source_id: row.id, target_id: target, link_type: 'wiki' });
      });
      tagTargetsFromText(text).forEach((target) => {
        s.block_links.put({ source_id: row.id, target_id: target, link_type: 'tag' });
      });
    });
  });
}

export function rebuildLinksForBlock(blockId, text) {
  return rebuildLinksForRows(blockId ? [{ id: blockId, text }] : []);
}

/** Full rebuild of block_links in a single readwrite transaction. */
export async function reindexAllLinks() {
  await transaction(['blocks', 'block_links'], 'readwrite', async (s) => {
    const blocks = await req(s.blocks.getAll());
    s.block_links.clear();
    for (const b of blocks) {
      if (!b || b.deleted_at || !b.text) continue;
      wikiTargetsFromText(b.text).forEach((target) => {
        s.block_links.put({ source_id: b.id, target_id: target, link_type: 'wiki' });
      });
      tagTargetsFromText(b.text).forEach((target) => {
        s.block_links.put({ source_id: b.id, target_id: target, link_type: 'tag' });
      });
    }
  });
}

/**
 * Mentions that link to `title` (backlinks) in a single readonly transaction.
 * One row per source block; pass `excludeDocumentId` to skip the open note.
 */
export function backlinksForTitle(title, { excludeDocumentId = null } = {}) {
  return transaction(['block_links', 'blocks', 'documents'], 'readonly', async (s) => {
    let rows = await req(s.block_links.index('target_id').getAll(title));
    if (!rows.length) {
      const targetFolded = fold(title);
      if (targetFolded) {
        const all = await req(s.block_links.getAll());
        rows = all.filter((r) => fold(r.target_id) === targetFolded);
      }
    }
    if (!rows.length) return [];

    const uniqueBlockIds = [...new Set(rows.map((r) => r.source_id))];
    const blockList = await Promise.all(uniqueBlockIds.map((id) => req(s.blocks.get(id))));
    const blockMap = new Map();
    const docIds = new Set();
    blockList.forEach((blk) => {
      if (!blk || blk.deleted_at) return;
      if (excludeDocumentId && blk.document_id === excludeDocumentId) return;
      blockMap.set(blk.id, blk);
      if (blk.document_id) docIds.add(blk.document_id);
    });

    const docList = await Promise.all([...docIds].map((id) => req(s.documents.get(id))));
    const docMap = new Map();
    docList.forEach((doc) => {
      if (doc && !doc.deleted_at) docMap.set(doc.id, doc);
    });

    const out = [];
    for (const row of rows) {
      const blk = blockMap.get(row.source_id);
      if (!blk) continue;
      const doc = docMap.get(blk.document_id);
      if (!doc) continue;
      out.push({
        blockId: blk.id,
        documentId: doc.id,
        title: doc.title || '',
        type: doc.type || 'normal',
        text: blk.text || '',
        linkType: row.link_type || 'wiki',
      });
    }
    return out;
  });
}

/**
 * Build nodes and edges for the interactive Graph View.
 * Nodes: { id, label, kind: 'doc'|'daily'|'ghost'|'tag', docId?, degree }
 * Edges: { source, target, kind: 'wiki'|'tag'|'child' }
 */
export function buildKnowledgeGraph({ includeTags = true, includeOrphans = true } = {}) {
  return transaction(['documents', 'blocks', 'block_links'], 'readonly', async (s) => {
    const [docs, blocks, links] = await Promise.all([
      req(s.documents.getAll()),
      req(s.blocks.getAll()),
      req(s.block_links.getAll()),
    ]);

    const activeDocs = docs.filter((d) => !d.deleted_at);
    const docById = new Map(activeDocs.map((d) => [d.id, d]));
    const docByTitle = new Map();
    const docByFoldedTitle = new Map();
    activeDocs.forEach((d) => {
      const title = (d.title || '').trim();
      if (!title) return;
      if (!docByTitle.has(title)) docByTitle.set(title, d);
      const f = fold(title);
      if (f && !docByFoldedTitle.has(f)) docByFoldedTitle.set(f, d);
    });

    const blockToDoc = new Map();
    blocks.forEach((b) => {
      if (!b.deleted_at && docById.has(b.document_id)) {
        blockToDoc.set(b.id, b.document_id);
      }
    });

    const nodesMap = new Map();
    const edgesMap = new Map();

    const ensureNode = (key, props) => {
      if (!nodesMap.has(key)) {
        nodesMap.set(key, { id: key, degree: 0, ...props });
      }
      return nodesMap.get(key);
    };

    activeDocs.forEach((d) => {
      ensureNode(`doc:${d.id}`, {
        label: d.title || '',
        kind: d.type === 'daily' ? 'daily' : 'doc',
        docId: d.id,
        docType: d.type || 'normal',
      });
    });

    activeDocs.forEach((d) => {
      if (d.parent_id && docById.has(d.parent_id)) {
        const src = `doc:${d.parent_id}`;
        const dst = `doc:${d.id}`;
        edgesMap.set(`${src}->${dst}:child`, { source: src, target: dst, kind: 'child' });
      }
    });

    links.forEach((row) => {
      const srcDocId = blockToDoc.get(row.source_id);
      if (!srcDocId) return;
      const targetTitle = String(row.target_id || '').trim();
      if (!targetTitle) return;

      const srcKey = `doc:${srcDocId}`;
      if (row.link_type === 'tag') {
        if (!includeTags) return;
        const tagKey = `tag:${targetTitle}`;
        ensureNode(tagKey, { label: `#${targetTitle}`, rawTag: targetTitle, kind: 'tag' });
        edgesMap.set(`${srcKey}->${tagKey}:tag`, { source: srcKey, target: tagKey, kind: 'tag' });
      } else {
        const targetDoc = docByTitle.get(targetTitle) || docByFoldedTitle.get(fold(targetTitle));
        let dstKey;
        if (targetDoc) {
          if (targetDoc.id === srcDocId) return;
          dstKey = `doc:${targetDoc.id}`;
        } else {
          dstKey = `ghost:${targetTitle}`;
          ensureNode(dstKey, { label: targetTitle, kind: 'ghost' });
        }
        edgesMap.set(`${srcKey}->${dstKey}:wiki`, { source: srcKey, target: dstKey, kind: 'wiki' });
      }
    });

    const edges = [...edgesMap.values()];
    edges.forEach((e) => {
      const srcNode = nodesMap.get(e.source);
      const dstNode = nodesMap.get(e.target);
      if (srcNode) srcNode.degree += 1;
      if (dstNode) dstNode.degree += 1;
    });

    let nodes = [...nodesMap.values()];
    if (!includeOrphans) {
      nodes = nodes.filter((n) => n.degree > 0);
    }

    return { nodes, edges };
  });
}
