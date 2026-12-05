// ラベルの付け方の実績（上位ラベルの付け忘れを防ぐ補助。docs/graph-model.md 3-2）。
// LLM による解析と、ノード管理で手で登録・編集するときの両方で使う。DB には触らない。
//
// 「ラベルAを付けたらBも自動で付ける」設定は作らない（親子関係の復活になるため）。
// ここで求めるのはデータから読み取った傾向で、足りないラベルを知らせるだけ。付けるかどうかは人が決める。

import type { GraphNode, Label } from "./graph-types"

// 既存ノードで「X が付いたノードには必ず Y も付いている」組み合わせを集める
// （X が付いたノードが2件以上あるものだけ）。予約ラベルは対象にしない。
export function impliedLabels(nodes: GraphNode[], labels: Label[]): Map<string, string[]> {
  const system = new Set(labels.filter((l) => l.system).map((l) => l.id))
  const count = new Map<string, number>()
  const co = new Map<string, Map<string, number>>()
  for (const n of nodes) {
    if (n.status === "merged") continue
    const ids = [...new Set(n.labelIds ?? [])].filter((id) => !system.has(id))
    for (const x of ids) {
      count.set(x, (count.get(x) ?? 0) + 1)
      const m = co.get(x) ?? new Map<string, number>()
      for (const y of ids) if (y !== x) m.set(y, (m.get(y) ?? 0) + 1)
      co.set(x, m)
    }
  }
  const out = new Map<string, string[]>()
  for (const [x, n] of count) {
    if (n < 2) continue
    const ys = [...(co.get(x) ?? new Map<string, number>())].filter(([, c]) => c === n).map(([y]) => y)
    if (ys.length) out.set(x, ys)
  }
  return out
}

// 付いているラベルから見て、実績では一緒に付いているのに付いていないラベル
export function missingLabels(labelIds: string[], implied: Map<string, string[]>): string[] {
  const have = new Set(labelIds)
  const out = new Set<string>()
  for (const x of labelIds) for (const y of implied.get(x) ?? []) if (!have.has(y)) out.add(y)
  return [...out]
}
