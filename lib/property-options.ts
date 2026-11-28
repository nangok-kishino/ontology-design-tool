// 選択型プロパティの選択肢まわり。画面とサーバの両方から使う（DB には触らない）。
//   選択型は dataType が "選択" で、PropertyDef.options に選択肢を持つ。
//   値は選んだ選択肢の文字列そのものを入れる（Neo4j にもそのまま出る）。

import { normalizeName } from "./normalize"

export const CHOICE_TYPE = "選択"

// 保存前の整形。文字列以外と空を捨て、同じもの（正規化して一致）は先に出たほうを残す
export function cleanOptions(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const v of value) {
    if (typeof v !== "string") continue
    const t = v.trim()
    const key = normalizeName(t)
    if (!t || seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

// 値を選択肢に合わせる。表記揺れ（全角半角・大文字小文字など）は選択肢の書き方に直し、
// どれにも当たらなければ null（LLM の抽出結果を選択肢に揃えるときに使う）
export function matchOption(options: string[] | undefined, value: string): string | null {
  const key = normalizeName(value)
  return (options ?? []).find((o) => normalizeName(o) === key) ?? null
}
