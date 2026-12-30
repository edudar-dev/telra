import type { WorkerStatus } from "../types.ts";

/** Minimal worker fields needed to render a CLI hierarchy tree. */
export interface WorkerTreeEntry {
  worker_id: string;
  parent_worker_id?: string;
  depth?: number;
  name: string;
  status: WorkerStatus;
  mode: string;
  model?: string;
  thought_level?: string;
}

type WorkerHierarchyNode = Pick<WorkerTreeEntry, "worker_id" | "parent_worker_id" | "status">;

interface ForestNode<T> {
  worker: T;
  children: ForestNode<T>[];
}

const BRANCH_CONNECTOR = "├─ ";
const LAST_CONNECTOR = "└─ ";
const CONTINUATION_PREFIX = "│  ";
const EMPTY_PREFIX = "   ";
const EMPTY_TREE_MESSAGE = "No workers.";

function buildWorkerForest<T extends WorkerHierarchyNode>(workers: readonly T[]): ForestNode<T>[] {
  const openIds = new Set<string>();
  for (const worker of workers) {
    if (worker.status !== "closed") {
      openIds.add(worker.worker_id);
    }
  }

  const rootIndices: number[] = [];
  const childrenByParent = new Map<string, number[]>();

  for (let i = 0; i < workers.length; i += 1) {
    const worker = workers[i];
    if (!worker) continue;
    const parentId = worker.parent_worker_id;
    const hasOpenParent =
      typeof parentId === "string" &&
      parentId.length > 0 &&
      parentId !== worker.worker_id &&
      openIds.has(parentId);
    if (hasOpenParent) {
      const siblings = childrenByParent.get(parentId);
      if (siblings) {
        siblings.push(i);
      } else {
        childrenByParent.set(parentId, [i]);
      }
    } else {
      rootIndices.push(i);
    }
  }

  const visited = new Set<number>();
  const visit = (index: number): ForestNode<T> => {
    visited.add(index);
    const worker = workers[index] as T;
    const childIndices = childrenByParent.get(worker.worker_id) ?? [];
    const children: ForestNode<T>[] = [];
    for (const childIndex of childIndices) {
      if (!visited.has(childIndex)) {
        children.push(visit(childIndex));
      }
    }
    return { worker, children };
  };

  const forest: ForestNode<T>[] = [];
  for (const rootIndex of rootIndices) {
    if (!visited.has(rootIndex)) {
      forest.push(visit(rootIndex));
    }
  }
  // Pick any unvisited node left behind by parent cycles as a synthetic root.
  for (let i = 0; i < workers.length; i += 1) {
    if (!visited.has(i)) {
      forest.push(visit(i));
    }
  }

  return forest;
}

function formatWorkerLine(worker: WorkerTreeEntry): string {
  const details: string[] = [worker.status];
  const mode = worker.mode.trim();
  if (mode) {
    details.push(mode);
  }
  const model = worker.model?.trim() ?? "";
  const thoughtLevel = worker.thought_level?.trim() ?? "";
  if (model && thoughtLevel) {
    details.push(`${model}/${thoughtLevel}`);
  } else if (model) {
    details.push(model);
  } else if (thoughtLevel) {
    details.push(thoughtLevel);
  }
  return `${worker.name} (${worker.worker_id}) [${details.join(", ")}]`;
}

/**
 * Returns workers in depth-first order with children immediately after their parent.
 * Preserves input order among roots and siblings, promotes workers with missing or
 * closed parents to top level, and breaks parent cycles without dropping entries.
 */
export function orderWorkersByHierarchy<T extends WorkerHierarchyNode>(workers: readonly T[]): T[] {
  const ordered: T[] = [];
  const collect = (node: ForestNode<T>): void => {
    ordered.push(node.worker);
    for (const child of node.children) {
      collect(child);
    }
  };
  for (const root of buildWorkerForest(workers)) {
    collect(root);
  }
  return ordered;
}

/**
 * Formats workers as compact human-readable tree text using box-drawing connectors.
 * Returns a concise message when the input list is empty.
 */
export function formatWorkerTree(workers: readonly WorkerTreeEntry[]): string {
  if (workers.length === 0) {
    return EMPTY_TREE_MESSAGE;
  }

  const lines: string[] = [];
  const renderChildren = (children: readonly ForestNode<WorkerTreeEntry>[], prefix: string) => {
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (!child) continue;
      const isLast = i === children.length - 1;
      const connector = isLast ? LAST_CONNECTOR : BRANCH_CONNECTOR;
      lines.push(`${prefix}${connector}${formatWorkerLine(child.worker)}`);
      if (child.children.length > 0) {
        const nextPrefix = `${prefix}${isLast ? EMPTY_PREFIX : CONTINUATION_PREFIX}`;
        renderChildren(child.children, nextPrefix);
      }
    }
  };

  for (const root of buildWorkerForest(workers)) {
    lines.push(formatWorkerLine(root.worker));
    if (root.children.length > 0) {
      renderChildren(root.children, "");
    }
  }
  return lines.join("\n");
}
