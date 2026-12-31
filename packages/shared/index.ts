export const partSize = 8 * 1024 * 1024;
export type Entry = {
  id: string;
  name: string;
  parent: string;
  folder: boolean;
  size: number;
  modified: number;
  deleted?: number;
  version?: string;
  star?: boolean;
  sha?: string;
  mime?: string;
};
export function visible(nodes: Entry[], id: string) {
  const map = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set();
  while (id) {
    const n = map.get(id);
    if (!n || n.deleted || seen.has(id)) return false;
    seen.add(id);
    id = n.parent;
  }
  return true;
}
