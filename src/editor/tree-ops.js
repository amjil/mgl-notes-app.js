/**
 * Pure block-tree mutations so multi-block delete and Alt+Arrow reorder
 * run through `editor.setBlocks()` (entering undo/redo history and keeping
 * ordered-list numbering consistent).
 */

export function removeBlocksByIds(nodes, idSet) {
  if (!Array.isArray(nodes) || !idSet || !idSet.size) {
    return { nodes: Array.isArray(nodes) ? nodes : [], removed: 0 };
  }
  let removed = 0;
  const walk = (list) => {
    const out = [];
    for (const node of list || []) {
      if (!node) continue;
      if (node.id && idSet.has(node.id)) {
        removed += 1;
        continue;
      }
      if (Array.isArray(node.children) && node.children.length) {
        out.push({ ...node, children: walk(node.children) });
      } else {
        out.push(node);
      }
    }
    return out;
  };
  return { nodes: walk(nodes), removed };
}

export function moveBlockSibling(nodes, blockId, direction) {
  if (!Array.isArray(nodes) || !blockId || (direction !== -1 && direction !== 1)) {
    return { nodes: Array.isArray(nodes) ? nodes : [], moved: false };
  }
  let moved = false;
  const walk = (list) => {
    const idx = list.findIndex((n) => n && n.id === blockId);
    if (idx !== -1) {
      const target = idx + direction;
      if (target < 0 || target >= list.length) return list;
      const copy = [...list];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      moved = true;
      return copy;
    }
    let changed = false;
    const next = list.map((node) => {
      if (!node || !Array.isArray(node.children) || !node.children.length) return node;
      const nextKids = walk(node.children);
      if (nextKids !== node.children) {
        changed = true;
        return { ...node, children: nextKids };
      }
      return node;
    });
    return changed ? next : list;
  };
  return { nodes: walk(nodes), moved };
}
