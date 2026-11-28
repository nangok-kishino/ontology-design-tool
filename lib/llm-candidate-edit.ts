// LLMによる解析の候補を、登録する前に人が直す処理（PATCH /api/extractions/[id] の edit／revert）。
// DB には触らない。直した解析結果を返すだけで、保存は呼び出し側が行う。
//
// 【AIの元の案を残す】直した欄の、AI が出した元の値を候補の original に残す。
//   一度でも直した欄だけが入り、2回目以降に直しても元の案は最初のまま。
//   元の案と同じ値に直し戻した欄は、直していないことにする（original から消す）。
//   revert で original の値を書き戻し、original を消す。
// 【実行済みは直さない】登録したものと候補の中身がずれるため。

import { normalizeConditionSets } from "./graph-types"
import { EDITABLE_FIELDS, PROPERTY_DATA_TYPES, isPropertyProposal, type CandidateKind, type Extraction } from "./llm-analysis-types"

export type CandidateEditRequest = {
  edit?: { kind?: string; id?: string; fields?: Record<string, unknown> }
  revert?: { kind?: string; id?: string }
}
export type CandidateEditResult =
  | { ok: true; extraction: Extraction }
  | { ok: false; error: string; status: number }

type Clean = { ok: true; value: unknown } | { ok: false; error: string }
const isRef = (v: unknown, kinds: string[]) =>
  !!v && typeof v === "object" && kinds.includes((v as { kind?: unknown }).kind as string) &&
  typeof (v as { id?: unknown }).id === "string"

// 直した欄の値を、欄ごとの形に整える。形が合わなければエラーの文言を返す
function cleanField(field: string, v: unknown): Clean {
  switch (field) {
    case "name":
    case "variable": {
      const t = typeof v === "string" ? v.trim() : ""
      return t ? { ok: true, value: t } : { ok: false, error: "名前を入力してください" }
    }
    case "nameEn":
    case "description":
    case "unit":
    case "evidence":
      return typeof v === "string" ? { ok: true, value: v.trim() } : { ok: false, error: `${field} は文字列です` }
    case "relTypeId":
      return typeof v === "string" && v ? { ok: true, value: v } : { ok: false, error: "リレーションシップタイプを選んでください" }
    case "dataType":
      return (PROPERTY_DATA_TYPES as readonly string[]).includes(v as string)
        ? { ok: true, value: v } : { ok: false, error: "データ型が正しくありません" }
    case "required":
      return v === "必須" || v === "任意" ? { ok: true, value: v } : { ok: false, error: "必須・任意を選んでください" }
    case "source":
    case "target":
      return v === null || isRef(v, ["label", "candidate"])
        ? { ok: true, value: v } : { ok: false, error: "始点・終点のラベルが正しくありません" }
    case "start":
    case "end":
      return isRef(v, ["node", "candidate"]) ? { ok: true, value: v } : { ok: false, error: "始点・終点のノードを選んでください" }
    case "labelIds":
    case "suggestedLabelIds":
      return Array.isArray(v) && v.every((x) => typeof x === "string")
        ? { ok: true, value: [...new Set(v as string[])] } : { ok: false, error: "ラベルが正しくありません" }
    case "properties": {
      if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "プロパティが正しくありません" }
      const out: Record<string, string> = {}
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (typeof x === "string" && x.trim()) out[k] = x.trim()
      }
      return { ok: true, value: out }
    }
    case "conditionSets":
      return { ok: true, value: normalizeConditionSets(v) }
  }
  return { ok: false, error: `${field} は直せません` }
}

type AnyCandidate = Record<string, unknown> & { id: string; status: string; original?: Record<string, unknown> }
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

export function applyCandidateEdit(extraction: Extraction, body: CandidateEditRequest, now: string): CandidateEditResult {
  const req = body.edit ?? body.revert
  if (!req) return { ok: false, error: "直す内容がありません", status: 400 }
  const kind = req.kind as CandidateKind
  if (!(kind in EDITABLE_FIELDS)) return { ok: false, error: "候補の種類が正しくありません", status: 400 }
  const list = (extraction[kind] ?? []) as unknown as AnyCandidate[]
  const target = list.find((c) => c.id === req.id)
  if (!target) return { ok: false, error: "候補が見つかりません", status: 404 }
  if (target.status !== "pending") return { ok: false, error: "実行済みの候補は直せません", status: 409 }

  let next: AnyCandidate
  if (body.revert) {
    const { original, ...rest } = target
    // 元の案で無かった欄（null で残してある）は、欄ごと無くす
    const restored = Object.fromEntries(Object.entries(original ?? {}).map(([k, v]) => [k, v ?? undefined]))
    next = { ...rest, ...restored } as AnyCandidate
  } else {
    // 既存ノード・既存リレーションシップへのプロパティ設定の提案は、設定先を変えられない（プロパティと根拠だけ）
    const allowed: readonly string[] = isPropertyProposal(target as { existingNodeId?: string; existingRelationshipId?: string })
      ? ["properties", "evidence"]
      : EDITABLE_FIELDS[kind]
    const original = { ...(target.original ?? {}) }
    const changes: Record<string, unknown> = {}
    for (const [field, raw] of Object.entries(body.edit?.fields ?? {})) {
      if (!allowed.includes(field)) return { ok: false, error: `${field} は直せません`, status: 400 }
      const c = cleanField(field, raw)
      if (!c.ok) return { ok: false, error: c.error, status: 400 }
      if (same(c.value, target[field])) continue
      // 最初に直したときの AI の案だけを残す（無かった欄は null として残し、戻すときに欄ごと無くす）
      if (!(field in original)) original[field] = target[field] ?? null
      changes[field] = c.value
    }
    // 元の案と同じ値に直し戻した欄は、直していないことにする
    for (const field of Object.keys(original)) {
      const value = field in changes ? changes[field] : target[field]
      if (same(value, original[field])) delete original[field]
    }
    next = { ...target, ...changes, original: Object.keys(original).length > 0 ? original : undefined }
  }
  return {
    ok: true,
    extraction: {
      ...extraction,
      [kind]: list.map((c) => (c.id === target.id ? next : c)),
      updatedAt: now,
    },
  }
}
