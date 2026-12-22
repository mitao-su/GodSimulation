/**
 * 稳定 ID 的确定性排序口径：按 UTF-16 码点序比较，不依赖运行时 ICU 区域设置。
 * 事件、快照、operation 与宿主等跨轨排序统一使用本比较器，避免 localeCompare
 * 在不同区域设置下给出不同顺序、破坏同输入必同结果。
 */
export function compareStableIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
