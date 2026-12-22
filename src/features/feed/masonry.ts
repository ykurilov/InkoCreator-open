export type MasonryCell = { x: number; y: number; width: number; height: number };
export type MasonryLayout = { cells: Map<string, MasonryCell>; height: number };
export type MasonryOptions<T> = { columns: number; width: number; gap: number; heightOf: (item: T, columnWidth: number) => number };

export const columnWidthOf = (width: number, gap: number, columns: number) => Math.max(0, (width - gap * (columns - 1)) / columns);

export function layoutMasonry<T extends { id: string }>(items: T[], { columns, width, gap, heightOf }: MasonryOptions<T>): MasonryLayout {
  const columnWidth = columnWidthOf(width, gap, columns);
  const bottoms = Array.from({ length: columns }, () => 0);
  const cells = new Map<string, MasonryCell>();
  for (const item of items) {
    let col = 0;
    for (let i = 1; i < columns; i++) if (bottoms[i]! < bottoms[col]!) col = i;
    const height = heightOf(item, columnWidth);
    cells.set(item.id, { x: col * (columnWidth + gap), y: bottoms[col]!, width: columnWidth, height });
    bottoms[col]! += height + gap;
  }
  return { cells, height: items.length ? Math.max(...bottoms) - gap : 0 };
}
