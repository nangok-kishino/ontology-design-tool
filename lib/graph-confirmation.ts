// 新モデル（ラベル／リレーションシップタイプ／ノード／リレーションシップ）の
// 確認履歴まわり。派生状態の判定そのものは lib/confirmation.ts を使い回す。

import type { ConfirmationEvent, Label, LabelPair, RelationshipType } from "./graph-types"
import { deriveConfirmationStatus } from "./confirmation"

// ラベル編集で確認履歴の [edit] を積むべきフィールドを比較。
// 対象: 名前(name)・英名(nameEn)・同義語(synonyms)・説明(description)・出典の記録(recordSources)・ノード名の制約(codeName)
// groupId / order は整理の都合なので含めない（確認済みを無効化しない）。
export function diffLabelFields(before: Label, after: Label): string[] {
  const changed: string[] = []
  if ((before.name ?? "") !== (after.name ?? "")) changed.push("name")
  if ((before.nameEn ?? "") !== (after.nameEn ?? "")) changed.push("nameEn")
  if ((before.synonyms ?? []).join("\n") !== (after.synonyms ?? []).join("\n")) changed.push("synonyms")
  if ((before.description ?? "") !== (after.description ?? "")) changed.push("description")
  if (!!before.recordSources !== !!after.recordSources) changed.push("recordSources")
  if (!!before.codeName !== !!after.codeName) changed.push("codeName")
  return changed
}

export const LABEL_FIELD_LABEL: Record<string, string> = {
  name: "ラベル名",
  nameEn: "英語名",
  synonyms: "同義語",
  description: "説明",
  recordSources: "出典の記録",
  codeName: "ノード名は半角の英数字・記号だけ",
  properties: "プロパティ",
}

function byPair(a: LabelPair, b: LabelPair) {
  return (a.sourceLabelId + "|" + a.targetLabelId).localeCompare(b.sourceLabelId + "|" + b.targetLabelId)
}

// リレーションシップタイプ編集で [edit] を積むべきフィールドを比較。
export function diffRelTypeFields(before: RelationshipType, after: RelationshipType): string[] {
  const changed: string[] = []
  if ((before.name ?? "") !== (after.name ?? "")) changed.push("name")
  if ((before.nameEn ?? "") !== (after.nameEn ?? "")) changed.push("nameEn")
  if ((before.description ?? "") !== (after.description ?? "")) changed.push("description")
  const beforePairs = JSON.stringify([...(before.labelPairs ?? [])].sort(byPair))
  const afterPairs = JSON.stringify([...(after.labelPairs ?? [])].sort(byPair))
  if (beforePairs !== afterPairs) changed.push("labelPairs")
  if (JSON.stringify(before.conditions ?? []) !== JSON.stringify(after.conditions ?? [])) changed.push("conditions")
  return changed
}

// ─── グラフデータ（ノード／リレーションシップ）の確認：未／済の2状態 ───
// 確認したあとに編集されたら「未」に戻す（確認したときの内容のままのものだけ「済」）。
// 記録（confirm / unconfirm / edit）はそのまま積み、判定だけを2状態にまとめる。
export type GraphConfirmation = {
  confirmed: boolean
  // confirmed のとき、最後に確認した日時と確認した人（ログインのメールアドレス）
  at?: string
  by?: string
}

export function deriveGraphConfirmation(events: ConfirmationEvent[] | undefined): GraphConfirmation {
  const status = deriveConfirmationStatus(events)
  if (status.state !== "confirmed" || !status.latestConfirm) return { confirmed: false }
  return { confirmed: true, at: status.latestConfirm.at, by: status.latestConfirm.actor }
}
