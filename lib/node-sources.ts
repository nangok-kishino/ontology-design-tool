// 出典（文書名）まわりの共通処理。画面とサーバの両方から使うので、DB には触らない。
//   リレーションシップの出典は1つで必須（Relationship.sourceDocName）。
//   ノードの出典は任意で複数（GraphNode.sourceDocNames）。

import type { GraphNode, Label } from "./graph-types"

// 出典と文書名の照合。前後の空白・全角半角・大文字小文字の違いと、拡張子の有無は同じとみなす
const docKey = (s: string) => s.normalize("NFKC").trim().toLowerCase()
const stripExt = (s: string) => s.replace(/\.[a-z0-9]{1,5}$/, "")
export function sameDocName(a: string | undefined, b: string): boolean {
  if (!a) return false
  const x = docKey(a)
  const y = docKey(b)
  return x === y || stripExt(x) === stripExt(y)
}

// 保存前の整形。文字列以外と空を捨て、同じ文書（sameDocName）は先に出たほうを残す
export function cleanSourceDocNames(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const v of value) {
    if (typeof v !== "string") continue
    const t = v.trim()
    if (t && !out.some((o) => sameDocName(o, t))) out.push(t)
  }
  return out
}

// 出典の一覧に足す（同じ文書が既にあれば足さない）。変わらなければ同じ配列を返す
export function addSourceDocName(list: string[] | undefined, docName: string | undefined): string[] {
  const current = list ?? []
  const t = (docName ?? "").trim()
  if (!t || current.some((o) => sameDocName(o, t))) return current
  return [...current, t]
}

// このノードは出典を自動で記録する対象か（「出典を記録する」ラベルが1つでも付いているか）
export function recordsSources(node: Pick<GraphNode, "labelIds">, labels: Pick<Label, "id" | "recordSources">[]): boolean {
  const recording = new Set(labels.filter((l) => l.recordSources).map((l) => l.id))
  return (node.labelIds ?? []).some((id) => recording.has(id))
}
