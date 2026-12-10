// SO部品摘要表の取り込みで、SO の品目名（SOノードの「部品名」）から SO仕様を読み取る。
//   1) 照らし合わせ：登録済みの SO仕様ノードの名前・別名が品目名に含まれていれば、そのノードにつなぐ
//   2) 照らし合わせで拾えなかったものは LLM で読む（lib/so-spec-llm.ts。サーバだけで使う）
//   LLM には、ラベル「SO仕様」の説明を基準として渡す。言い換えはさせない（品目名にない言葉は使わない）。
//   ノード名には、言葉の終わりの「仕様」を付けない（ラベルがすでに「SO仕様」のため）。
//   言い換えをまとめるのは人（登録前の名前の修正と、名寄せ）。
// 画面とサーバの両方から使うので、DB には触らない。

import { widthFoldName } from "./normalize"

export const SPEC_LABEL_NAME = "SO仕様"
export const SPEC_REL_TYPE_NAME = "AはBを仕様に持つ"
// SO ノードの、品目名を入れているプロパティ
export const SPEC_SOURCE_PROPERTY = "部品名"

export type SpecNode = { id: string; name: string; aliases: string[] }
// name：名前と一致／alias：別名と一致／llm：LLM で読んだ
export type SpecMethod = "name" | "alias" | "llm"
// word：品目名に書かれていた言葉。name：ノード名の案（終わりの「仕様」を除いたもの）
export type SpecRead = { word: string; name: string; method: SpecMethod }
// rejected：LLM が返したが、品目名に書かれていない言葉（言い換えになるため使わない）
export type SpecTextResult = { text: string; reads: SpecRead[]; rejected: string[] }

export const SPEC_METHOD_LABEL: Record<SpecMethod, string> = { name: "名前と一致", alias: "別名と一致", llm: "LLM" }

// 照合のキー：全角・半角の違いだけを同じとみなす（名寄せの候補と同じ）。前後の空白は除く
export const specKey = (s: string) => widthFoldName(s).trim()

// 言葉の終わりの「仕様」を除く（除くと空になるときは、そのまま）
export function stripSpecSuffix(word: string): string {
  const t = word.trim()
  const s = t.replace(/\s*仕様$/, "").trim()
  return s || t
}

// 名前・別名から、そのノードを引く表（キーは specKey）
export function specNodeIndex(nodes: SpecNode[]): Map<string, { node: SpecNode; method: SpecMethod }> {
  const m = new Map<string, { node: SpecNode; method: SpecMethod }>()
  for (const n of nodes) {
    const k = specKey(n.name)
    if (k && !m.has(k)) m.set(k, { node: n, method: "name" })
  }
  for (const n of nodes) {
    for (const a of n.aliases ?? []) {
      const k = specKey(a)
      if (k && !m.has(k)) m.set(k, { node: n, method: "alias" })
    }
  }
  return m
}

// 照らし合わせ：品目名に、登録済みの SO仕様ノードの名前・別名が含まれているか。
//   長い言葉から順に探し、すでに当たった範囲と重なるものは取らない（「下段オープン」と「オープン」が両方あれば「下段オープン」）。
//   当たった言葉の直後に「仕様」が続いていれば、読み取った言葉に含める（ノード名には含めない）。
export function matchSpecs(text: string, nodes: SpecNode[]): { reads: SpecRead[]; rest: string } {
  const folded = widthFoldName(text)
  const terms = [...specNodeIndex(nodes)].map(([k, v]) => ({ k, ...v })).sort((a, b) => b.k.length - a.k.length)
  const covered: [number, number][] = []
  const reads: SpecRead[] = []
  const seen = new Set<string>()
  for (const t of terms) {
    for (let i = folded.indexOf(t.k); i >= 0; i = folded.indexOf(t.k, i + 1)) {
      let end = i + t.k.length
      if (covered.some(([s, e]) => i < e && end > s)) continue
      if (folded.startsWith("仕様", end)) end += 2
      covered.push([i, end])
      if (!seen.has(t.node.id)) {
        seen.add(t.node.id)
        reads.push({ word: folded.slice(i, end), name: t.node.name, method: t.method })
      }
    }
  }
  // 当たった範囲を除いた残り（LLM に回すかどうかの判断に使う）
  let rest = ""
  let pos = 0
  for (const [s, e] of [...covered].sort((a, b) => a[0] - b[0])) {
    rest += folded.slice(pos, s) + " "
    pos = e
  }
  rest += folded.slice(pos)
  return { reads, rest }
}

// 照らし合わせの残りに、SO仕様になりうる文字が残っているか。
// 機種名・別の呼び方・「SO」・括弧・区切り・空白を除いて何も残らなければ、LLM には回さない
export function needsLlm(rest: string, modelWords: string[]): boolean {
  let s = rest
  for (const w of [...modelWords].filter(Boolean).sort((a, b) => b.length - a.length)) s = s.split(widthFoldName(w)).join(" ")
  s = s.replace(/SO/gi, " ").replace(/[\s【】（）()［］\[\]「」、,，・。.:：;；/／\-－ー~～]/g, "")
  return s.length > 0
}
