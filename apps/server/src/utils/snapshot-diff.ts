/** Refs are renumbered on every snapshot, so lines are compared without them. */
const stripRef = (line: string) => line.replace(/\s*\[ref=e\d+\]/g, "").trimEnd();

const MAX_ADDED = 200;
const MAX_REMOVED = 30;

export type SnapshotDiff = { text: string; added: number; removed: number; unchanged: number };

/**
 * Line-multiset diff of two snapshots: what appeared, what vanished, how much stayed. Added lines are
 * shown as in the NEW snapshot (so their refs are valid). Moves within the page count as unchanged.
 */
/** `stableRefs`: the extension keeps one ref per element across snapshots (Jolt 1.1+). */
export function diffSnapshots(prev: string, curr: string, stableRefs = false): SnapshotDiff {
  const left = new Map<string, number>();
  for (const l of prev.split("\n")) {
    const k = stripRef(l);
    if (k.trim()) left.set(k, (left.get(k) ?? 0) + 1);
  }
  const added: string[] = [];
  let unchanged = 0;
  for (const l of curr.split("\n")) {
    const k = stripRef(l);
    if (!k.trim()) continue;
    const n = left.get(k) ?? 0;
    if (n > 0) {
      left.set(k, n - 1);
      unchanged++;
    } else {
      added.push(l);
    }
  }
  const removed = [...left.entries()].flatMap(([k, n]) => Array<string>(n).fill(k));
  const section = (title: string, lines: string[], cap: number) =>
    lines.length === 0
      ? ""
      : `\n${title}\n${lines.slice(0, cap).join("\n")}${lines.length > cap ? `\n... ${lines.length - cap} more` : ""}`;
  const text =
    `Changes since your last snapshot: +${added.length} new, -${removed.length} gone, ${unchanged} unchanged.` +
    section("New or changed (refs are current):", added, MAX_ADDED) +
    section("Gone:", removed.map((l) => l.trim()), MAX_REMOVED) +
    (stableRefs
      ? "\nUnchanged elements keep the refs you already have."
      : "\nRefs of unchanged elements may have been renumbered: use browser_find or a normal snapshot before acting on them.");
  return { text, added: added.length, removed: removed.length, unchanged };
}
