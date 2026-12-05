// LLMによる解析（AI活用）の候補の形。サーバとクライアントで共有する（SDK を import しない）。
//
// 1つの文書を解析した結果を Extraction として1件保存する。候補は人がアクションを選んで
// 実行するまで「pending」のまま残り、実行したら「done」と結果（outcome）を記録する。
// 自動で登録・名寄せすることはない（名寄せの原則：人の承認なしに既存データを変えない）。

import type { ConditionValue, PropertyRequired, RelationshipConditions } from "@/lib/graph-types"

export const LLM_ANALYSIS_MODEL = "claude-opus-5-5"
export const LLM_ANALYSIS_MODEL_LABEL = "Claude Opus 5.5"

export type CandidateStatus = "pending" | "done"

type CandidateBase = {
  id: string
  status: CandidateStatus
  // 実行後の結果の説明（「新規ラベルとして登録」「見送り」など）
  outcome?: string
  // 根拠となった原文の短い抜き出し
  evidence: string
  // 登録前に人が直したとき、直した欄の【AIの元の案】。キーは欄の名前。
  // 一度でも直した欄だけが入る（2回目以降に直しても、元の案は最初のまま残す）。無ければ直していない。
  // 「元の案に戻す」で、ここの値を書き戻して消す。
  original?: Record<string, unknown>
}

// プロパティ定義のデータ型。プロパティ管理の画面と同じ選択肢。
export const PROPERTY_DATA_TYPES = ["文字列", "数値", "日付", "真偽値"] as const
export type PropertyDataType = (typeof PROPERTY_DATA_TYPES)[number]

// ─── スキーマ抽出 ───

export type LabelCandidate = CandidateBase & {
  name: string
  // 英名（Neo4j のラベル名として使う）
  nameEn: string
  description: string
  // 既存類似ラベル（同義語登録の行き先）
  similarLabelId: string | null
  similarReason: string
  // 実行後に、このラベル候補が指すことになったラベル（新規ならその id、同義語なら寄せた先）
  resultLabelId?: string
}
export type LabelAction = "skip" | "synonym" | "new"

// 始点・終点の参照先。既存ラベルか、同じ解析のラベル候補か
export type LabelRef = { kind: "label"; id: string } | { kind: "candidate"; id: string }

// リレーションシップタイプの参照先。既存タイプか、同じ解析のタイプ候補か
export type RelTypeRef = { kind: "relType"; id: string } | { kind: "candidate"; id: string }

export type RelTypeCandidate = CandidateBase & {
  name: string
  // 英名（Neo4j のリレーションシップタイプ名として使う）
  nameEn: string
  description: string
  source: LabelRef | null
  target: LabelRef | null
  // LLM が挙げた始点・終点の名前（参照先が見つからないときの表示用）
  sourceName: string
  targetName: string
  // 既存類似タイプ（ペア追加の行き先）
  similarTypeId: string | null
  similarReason: string
  // 実行後に、このタイプ候補が指すことになったタイプ（新規ならその id、ペア追加ならその先）
  resultRelTypeId?: string
}
export type RelTypeAction = "skip" | "new" | "addPair"

// プロパティ定義の候補。ラベル用かリレーションシップタイプ用か。
// 付け先は既存のもの・同じ解析の候補のどちらでもよい（候補なら、先にそちらを登録する）。
export type PropertyCandidate = CandidateBase & {
  name: string
  description: string
  dataType: PropertyDataType
  required: PropertyRequired
  target:
    | { kind: "label"; ref: LabelRef }
    | { kind: "relationshipType"; ref: RelTypeRef }
    | null
  // LLM が挙げた付け先の名前（参照先が見つからないときの表示用）
  targetName: string
}
export type PropertyAction = "skip" | "new"

// 成立条件の項目の候補（対象データ名と単位だけ。具体値はリレーションシップ側が持つ）
export type ConditionSlotCandidate = CandidateBase & {
  variable: string
  unit: string
  description: string
  relType: RelTypeRef | null
  relTypeName: string
}
export type ConditionSlotAction = "skip" | "add"

// リレーションシップタイプ名の書き方：「AはB＋助詞（を・に・で）＋述語（動詞）」。
// 例：「AはBを審議する」「AはBに属する」「AはBで発生する」。合っていなければ理由を返す。
// チェック（lib/llm-check.ts）と候補一覧の画面の両方で使う。
export function relTypeNameIssue(name: string): string | null {
  const s = name.replace(/\s+/g, "").replace(/Ａ/g, "A").replace(/Ｂ/g, "B")
  if (!s.startsWith("AはB")) return "「AはB」で始まっていません"
  if (!"をにで".includes(s.charAt(3))) return "「AはB」のあとが「を」「に」「で」になっていません"
  if (s.length < 5) return "述語がありません"
  if (!/[うくぐすつぬぶむる]$/.test(s)) return "述語が動詞で終わっていません"
  return null
}

// ─── グラフデータ抽出 ───

export type NodeCandidate = CandidateBase & {
  name: string
  // 文書中での元の表記（name は既存ノードの書き方に揃えたもの）
  sourceText: string
  labelIds: string[]
  // 既存ノードの実績から、一緒に付いているはずなのに付いていないラベル（上位ラベルの付け忘れ）。
  // 自動では付けない。画面で人が付けるかどうかを決める。
  suggestedLabelIds?: string[]
  properties: Record<string, string>
  similarNodeId: string | null
  similarReason: string
  resultNodeId?: string
  // 既存ノード（同じ名前・同じラベル）に当たったときは、新しいノードではなく
  // 「文書に書かれたプロパティの値を、その既存ノードに設定する」提案になる。
  // properties は設定する値（今の値と違うものだけ）、currentProperties は解析した時点の既存ノードの値
  existingNodeId?: string
  currentProperties?: Record<string, string>
  // 既存ノードの今の値に「／」でつないで足すプロパティ（ノード名の制約が入ったラベルのノード。lib/node-name-rule.ts）。
  // ここに無いプロパティは、提案の値で上書きする
  appendKeys?: string[]
}
export type NodeAction = "skip" | "new" | "setProps"

export type NodeRef = { kind: "node"; id: string } | { kind: "candidate"; id: string }

export type RelationshipCandidate = CandidateBase & {
  start: NodeRef
  relTypeId: string
  end: NodeRef
  // タイプのプロパティ定義にある名前だけ。キーはプロパティ名
  properties?: Record<string, string>
  // 成立条件（条件セットの並び。セットの中は「かつ」、セット同士は「または」）。キーは条件項目の id
  conditionSets?: RelationshipConditions[]
  // 既存のリレーションシップ（同じ始点・タイプ・終点）に当たったときは、プロパティの値を設定する提案になる（ノードと同じ）
  existingRelationshipId?: string
  currentProperties?: Record<string, string>
}
export type RelationshipAction = "skip" | "register" | "setProps"

// 既存ノード・既存リレーションシップへのプロパティ設定の提案か（このときは、直せるのはプロパティと根拠だけ）
export const isPropertyProposal = (c: { existingNodeId?: string; existingRelationshipId?: string }) =>
  !!(c.existingNodeId || c.existingRelationshipId)

// ─── チェックで外した候補 ───
// 抽出（LLM が文書から挙げたもの）とチェック（それを照らし合わせて候補に残すか決めるもの）を
// 分けているので、チェックで外したものも理由つきで残し、人があとから確かめられるようにする。
export type RejectedCandidate = {
  stage: "schema" | "graph"
  // 何の候補だったか（「ラベル」「リレーションシップ」など）
  kind: string
  // 何を外したか（名前や「始点 →タイプ→ 終点」）
  summary: string
  reason: string
}
// 1件の保存の上限（Cosmos の 2MB）を超えないよう、残す件数を決めておく
export const MAX_REJECTED = 500

// 登録前に直せる欄（候補の種類ごと）。サーバはこれ以外の欄の書き換えを受け付けない。
export const EDITABLE_FIELDS = {
  labels: ["name", "nameEn", "description"],
  relTypes: ["name", "nameEn", "description", "source", "target"],
  properties: ["name", "description", "dataType", "required"],
  conditionSlots: ["variable", "unit", "description"],
  nodes: ["name", "labelIds", "suggestedLabelIds", "properties"],
  relationships: ["start", "end", "relTypeId", "properties", "conditionSets", "evidence"],
} as const
export type CandidateKind = keyof typeof EDITABLE_FIELDS

export type ExtractionTargets = { schema: boolean; graph: boolean }

// 個別の指示の長さの上限（文字数）
export const MAX_INSTRUCTION_CHARS = 4000

export type Extraction = {
  id: string
  projectId: string
  sourceDocName: string
  targets: ExtractionTargets
  model: string
  // 文書の本文。再解析するときに使う（一覧・詳細の応答には含めない）
  text?: string
  // 解析のときに利用者が書いた個別の指示（なければ無し）。再解析したときは、そのときの指示に置き換える
  instruction?: string
  // 最後に再解析した日時（文書一覧の［LLMで再解析］）
  reanalyzedAt?: string
  labels: LabelCandidate[]
  relTypes: RelTypeCandidate[]
  // 以前の解析結果には無い（読むときは ?? [] で扱う）
  properties?: PropertyCandidate[]
  conditionSlots?: ConditionSlotCandidate[]
  nodes: NodeCandidate[]
  relationships: RelationshipCandidate[]
  // 解析中に気づいたこと（読み飛ばした件数など）
  notes: string[]
  rejected?: RejectedCandidate[]
  graphExtractedAt?: string
  createdBy: string
  createdAt: string
  updatedAt: string
}

// 一覧用の要約
export type ExtractionSummary = Pick<Extraction, "id" | "sourceDocName" | "targets" | "createdAt" | "createdBy" | "instruction" | "reanalyzedAt"> & {
  pending: number
  // 本文が残っているか（残っていない以前の解析結果は再解析できない）
  hasText: boolean
}

export function pendingCount(
  e: Pick<Extraction, "labels" | "relTypes" | "properties" | "conditionSlots" | "nodes" | "relationships">,
): number {
  return [
    ...e.labels, ...e.relTypes, ...(e.properties ?? []), ...(e.conditionSlots ?? []), ...e.nodes, ...e.relationships,
  ].filter((c) => c.status === "pending").length
}

export type { ConditionValue }
