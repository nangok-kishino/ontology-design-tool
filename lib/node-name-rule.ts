// ノード名の制約（ラベルの「ノード名は半角の英数字・記号だけ」＝ Label.codeName）
//
// 制約の入ったラベルが付いたノードは、どの経路（手入力・名前の編集・LLM による解析・表の取り込み）で登録するときも、
// 名前の全角を半角に直し、空白を除き、英字の小文字を大文字に寄せてから保存する。それでも半角の英数字・記号以外の文字が残る名前は登録しない。

import { isHalfWidthCode, toHalfWidthCode } from "./normalize"
import type { Label } from "./graph-types"

export const CODE_NAME_VIOLATION = "半角の英数字・記号以外の文字がある"

export type NodeNameResult = { ok: true; name: string } | { ok: false; name: string; error: string }

// labelIds のどれかに制約が入っていれば、名前を直して返す。制約に合わなければ ok: false
export function applyNodeNameRule(
  name: string,
  labelIds: string[] | undefined,
  labels: Pick<Label, "id" | "name" | "codeName">[],
): NodeNameResult {
  const constrained = labels.filter((l) => l.codeName && (labelIds ?? []).includes(l.id))
  if (constrained.length === 0) return { ok: true, name }
  const code = toHalfWidthCode(name)
  if (isHalfWidthCode(code)) return { ok: true, name: code }
  return {
    ok: false,
    name: code,
    error: `ラベル「${constrained.map((l) => l.name).join("」「")}」のノード名は半角の英数字・記号だけです。「${name}」には${CODE_NAME_VIOLATION}ため登録できません`,
  }
}

// ── 同じ番号のノードに値を足すとき ──
// 制約の入ったラベルのノードは、同じ番号で別の書き方（品目名違いなど）が出てきたら、上書きせず「／」でつないで併記する。
// 選択型のプロパティは選択肢から1つを選ぶものなので、つながない。
export const CODE_NAME_JOIN = "／"

export function hasCodeNameLabel(labelIds: string[] | undefined, labels: Pick<Label, "id" | "codeName">[]): boolean {
  return labels.some((l) => l.codeName && (labelIds ?? []).includes(l.id))
}

// 「／」でつないだ今の値に、まだ無い書き方を後ろに足した値
export function appendJoined(current: string | undefined, add: string | undefined): string {
  const parts = (s: string | undefined) => (s ?? "").split(CODE_NAME_JOIN).map((x) => x.trim()).filter(Boolean)
  const out = parts(current)
  for (const a of parts(add)) if (!out.includes(a)) out.push(a)
  return out.join(CODE_NAME_JOIN)
}
