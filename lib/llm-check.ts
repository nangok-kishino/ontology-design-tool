// LLMによる解析の「チェック」。抽出（lib/llm-extract.ts）で LLM が挙げたものを、既存データと
// 決まりに照らして、候補として残すか・直すか・警告を付けるかを決める。
//
// - 外したものは、理由つきで RejectedCandidate として残す（人があとから確かめられるように）。
// - 残したものの気になる点は、候補に印を付ける（足りないラベルなど）。画面がそれを警告として出す。
// - 決まりに合うかの判定はコードで行う。言い換えの判定やタイプ名の書き直しのように、
//   言葉の意味を見ないとできないものだけを、チェック用の LLM に頼む（抽出とは別の呼び出し）。
//
// 【既存データは変えない】ここで行うのは候補を作るところまで。登録・名寄せは人がアクションを
// 選んで実行したときに、各画面と同じ API を通して行う。

import { normalizeName, toHalfWidthCode } from "@/lib/normalize"
import { appendJoined, applyNodeNameRule, hasCodeNameLabel } from "@/lib/node-name-rule"
import { CHOICE_TYPE, matchOption } from "@/lib/property-options"
import { callStructured } from "@/lib/llm-client"
import { isRangeOperator, isSetOperator } from "@/lib/relation-conditions"
import {
  CATEGORY_LABEL_NAME, normalizeConditionSets, relTypeAllows,
  type ConditionValue, type GraphNode, type Label, type PropertyDef, type RelationshipConditions, type RelationshipType,
} from "@/lib/graph-types"
import {
  MAX_REJECTED, PROPERTY_DATA_TYPES, relTypeNameIssue,
  type ConditionSlotCandidate, type LabelCandidate, type LabelRef, type NodeCandidate, type NodeRef,
  type PropertyCandidate, type PropertyDataType, type RejectedCandidate, type RelTypeCandidate, type RelTypeRef,
  type RelationshipCandidate,
} from "@/lib/llm-analysis-types"
import {
  REL_TYPE_NAMING_GUIDE, relTypesContextText,
  type GraphContext, type GraphRaw, type RawCondition, type SchemaContext, type SchemaRaw,
} from "@/lib/llm-extract"

const newId = () => crypto.randomUUID()

// ───────────────────────── 名前の照合 ─────────────────────────

// ラベル名の照合。名前・同義語のほか、LLM には英名も見せているので英名でも受け取る
function labelByTerm(labels: Label[], term: string): Label | undefined {
  const key = normalizeName(term)
  if (!key) return undefined
  return labels.find((l) =>
    normalizeName(l.name) === key || (l.synonyms ?? []).some((s) => normalizeName(s) === key)) ??
    labels.find((l) => !!l.nameEn && enKey(l.nameEn) === enKey(term))
}

// タイプ名の照合。LLM には英名も見せているので、英名で書いてきたものも同じタイプとして受け取る
// （英名は Neo4j のタイプ名なので、大文字小文字・区切り記号の違いも同じとみなす）
const enKey = (s: string) => s.normalize("NFKC").toUpperCase().replace(/[\s_\-]+/g, "")
function typeByName(relTypes: RelationshipType[], name: string): RelationshipType | undefined {
  const key = normalizeName(name)
  if (!key) return undefined
  return relTypes.find((t) => normalizeName(t.name) === key) ??
    relTypes.find((t) => !!t.nameEn && enKey(t.nameEn) === enKey(name))
}

function liveNodeByName(nodes: GraphNode[], name: string): GraphNode[] {
  const key = normalizeName(name)
  if (!key) return []
  return nodes.filter((n) => n.status !== "merged" &&
    (normalizeName(n.name) === key || (n.aliases ?? []).some((a) => normalizeName(a) === key)))
}

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|")

// 外した候補を集める。保存の上限を超えた分は件数だけ数える
function rejector(stage: RejectedCandidate["stage"]) {
  const list: RejectedCandidate[] = []
  let overflow = 0
  return {
    add(kind: string, summary: string, reason: string) {
      if (list.length < MAX_REJECTED) list.push({ stage, kind, summary, reason })
      else overflow++
    },
    count: (kind: string) => list.filter((r) => r.kind === kind).length,
    done(notes: string[]) {
      if (overflow) notes.push(`チェックで外した候補のうち ${overflow} 件は、多すぎるため一覧に残していません。`)
      return list
    },
  }
}

// ───────────────────────── ラベルの付け方の実績 ─────────────────────────

// 既存ノードで「X が付いたノードには必ず Y も付いている」組み合わせを集める
// （X が付いたノードが2件以上あるものだけ）。親子関係の設定ではなく、データから読み取った傾向。
// 上位ラベルの付け忘れを、抽出の指示と候補の警告の両方で防ぐために使う。予約ラベルは対象にしない。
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

function missingLabels(labelIds: string[], implied: Map<string, string[]>): string[] {
  const have = new Set(labelIds)
  const out = new Set<string>()
  for (const x of labelIds) for (const y of implied.get(x) ?? []) if (!have.has(y)) out.add(y)
  return [...out]
}

// ───────────────────────── スキーマのチェック ─────────────────────────

export type SchemaCheckResult = {
  labels: LabelCandidate[]
  relTypes: RelTypeCandidate[]
  properties: PropertyCandidate[]
  conditionSlots: ConditionSlotCandidate[]
  notes: string[]
  rejected: RejectedCandidate[]
}

export async function checkSchema(raws: SchemaRaw[], ctx: SchemaContext): Promise<SchemaCheckResult> {
  const { labels, relTypes } = ctx
  const nodes = ctx.nodes ?? []
  const propertyDefs = ctx.propertyDefs ?? []
  const notes: string[] = []
  const rejected = rejector("schema")

  // ── タイプ名の書き方：決まりに合わないものは、まとめて書き直させる。直らなかったものは画面で警告する ──
  const offNaming = raws.flatMap((r) => r.relationshipTypes ?? []).filter((t) => relTypeNameIssue(t.name))
  if (offNaming.length > 0) {
    const fixed = await rewriteRelTypeNames(offNaming, relTypes, ctx.signal)
    let rewritten = 0
    offNaming.forEach((t, i) => {
      const name = fixed[i]?.trim()
      if (name && !relTypeNameIssue(name)) { t.name = name; rewritten++ }
    })
    if (rewritten) notes.push(`名前の書き方が決まり（AはB＋を／に／で＋動詞）に合っていなかった ${rewritten} 件は書き直しました。`)
    if (rewritten < offNaming.length) {
      notes.push(`名前の書き方が決まりに合わないままのタイプ候補が ${offNaming.length - rewritten} 件あります。登録前に名前を直してください。`)
    }
  }

  // ── ラベル候補 ──
  const labelCands: LabelCandidate[] = []
  const seenLabel = new Map<string, LabelCandidate>()
  for (const raw of raws) for (const l of raw.labels ?? []) {
    const name = l.name.trim()
    const key = normalizeName(name)
    if (!key) continue
    // 既存ラベルの名前・同義語と同じなら、もう登録済み
    const existing = labelByTerm(labels, name)
    if (existing) { rejected.add("ラベル", name, `既存ラベル「${existing.name}」の名前・同義語と同じ`); continue }
    // 付けるノードを挙げられないもの、既存ノードと同じ名前のものは、ラベルではなくノード
    if ((l.exampleNodes ?? []).filter((x) => x.trim()).length === 0) {
      rejected.add("ラベル", name, "このラベルが付くノードの例を文書から挙げられなかった（ノード＝個体と判断）")
      continue
    }
    const sameNode = liveNodeByName(nodes, name)[0]
    if (sameNode) { rejected.add("ラベル", name, `既存ノード「${sameNode.name}」と同じ名前（ノード＝個体と判断）`); continue }
    if (seenLabel.has(key)) continue
    let similar = l.similarExistingLabel ? labelByTerm(labels, l.similarExistingLabel) : undefined
    let reason = similar ? (l.similarReason || "AIの判断：同じ意味の可能性") : ""
    // LLM が挙げなくても、表記が包含関係にある既存ラベルは近いものとして出す
    if (!similar) {
      similar = labels.find((x) => !x.system && key.length >= 2 && normalizeName(x.name).length >= 2 &&
        (normalizeName(x.name).includes(key) || key.includes(normalizeName(x.name))))
      if (similar) reason = "表記が近い"
    }
    const cand: LabelCandidate = {
      id: newId(), status: "pending", name, nameEn: (l.nameEn ?? "").trim(), description: l.description ?? "",
      evidence: l.evidence ?? "", similarLabelId: similar?.id ?? null, similarReason: reason,
    }
    seenLabel.set(key, cand)
    labelCands.push(cand)
  }
  if (rejected.count("ラベル")) notes.push(`ラベル候補のうち ${rejected.count("ラベル")} 件はチェックで外しました（既存と同じ・ノードと判断したもの）。`)

  // 名前 → 既存ラベルかラベル候補
  const labelRefOf = (name: string): LabelRef | null => {
    const existing = labelByTerm(labels, name)
    if (existing) return { kind: "label", id: existing.id }
    const cand = seenLabel.get(normalizeName(name))
    return cand ? { kind: "candidate", id: cand.id } : null
  }

  // ── リレーションシップタイプ候補 ──
  let typeCands: RelTypeCandidate[] = []
  const seenType = new Set<string>()
  for (const raw of raws) for (const t of raw.relationshipTypes ?? []) {
    const name = t.name.trim()
    if (!normalizeName(name)) continue
    // 既存タイプの向きを入れ替えただけのものは出さない（既存タイプで A・B を入れ替えて表せる）
    if (t.inverseOfExistingType?.trim()) {
      rejected.add("リレーションシップタイプ", name, `既存タイプ「${t.inverseOfExistingType.trim()}」の向きを入れ替えただけ（抽出時の申告）`)
      continue
    }
    const source = labelRefOf(t.sourceLabel)
    const target = labelRefOf(t.targetLabel)
    const sameName = typeByName(relTypes, name)
    // 同じ名前の既存タイプに、同じ始点・終点のペアがもうあれば登録済み
    if (sameName && source?.kind === "label" && target?.kind === "label" &&
      (sameName.labelPairs ?? []).some((p) => p.sourceLabelId === source.id && p.targetLabelId === target.id)) {
      rejected.add("リレーションシップタイプ", `${name}（${t.sourceLabel}→${t.targetLabel}）`, "同じ名前・同じ始点終点の既存タイプがある")
      continue
    }
    const key = `${normalizeName(name)}|${normalizeName(t.sourceLabel)}|${normalizeName(t.targetLabel)}`
    if (seenType.has(key)) continue
    seenType.add(key)
    const aiSimilar = t.similarExistingType ? typeByName(relTypes, t.similarExistingType) : undefined
    // LLM が挙げなくても、同じラベルどうし（逆向きも含む）を結ぶ既存タイプは近いものとして出す
    const samePair = source?.kind === "label" && target?.kind === "label"
      ? relTypes.find((x) => (x.labelPairs ?? []).some((p) =>
          (p.sourceLabelId === source.id && p.targetLabelId === target.id) ||
          (p.sourceLabelId === target.id && p.targetLabelId === source.id)))
      : undefined
    const similar = sameName ?? aiSimilar ?? samePair
    typeCands.push({
      id: newId(), status: "pending", name, nameEn: (t.nameEn ?? "").trim(), description: t.description ?? "",
      evidence: t.evidence ?? "", source, target, sourceName: t.sourceLabel, targetName: t.targetLabel,
      similarTypeId: similar?.id ?? null,
      similarReason: sameName ? "同じ名前の既存タイプ"
        : aiSimilar ? (t.similarReason || "AIの判断：同じ意味の可能性")
        : samePair ? "同じラベルどうしを結ぶ既存タイプ" : "",
    })
  }
  // LLM が申告しなかった言い換えも外す。候補と既存タイプを並べて、チェック用の LLM に
  // 「能動／受動・向きの入れ替えだけの言い換え」かどうかを確かめさせる（両方の向きを持たせない）
  if (typeCands.length > 0) {
    const drop = await findInverseParaphrases(typeCands, ctx)
    for (const c of typeCands) {
      const d = drop.get(c.id)
      if (d) rejected.add("リレーションシップタイプ", c.name, `「${d.of}」の能動／受動・向きの入れ替えだけの言い換え（${d.reason}）`)
    }
    typeCands = typeCands.filter((c) => !drop.has(c.id))
  }
  if (rejected.count("リレーションシップタイプ")) {
    notes.push(`タイプ候補のうち ${rejected.count("リレーションシップタイプ")} 件はチェックで外しました（既存と同じ・向きを入れ替えただけの言い換え）。`)
  }

  // 名前 → 既存タイプかタイプ候補
  const relTypeRefOf = (name: string): RelTypeRef | null => {
    const existing = typeByName(relTypes, name)
    if (existing) return { kind: "relType", id: existing.id }
    const key = normalizeName(name)
    const cand = typeCands.find((c) => normalizeName(c.name) === key)
    return cand ? { kind: "candidate", id: cand.id } : null
  }

  // ── プロパティ定義候補 ──
  const propCands: PropertyCandidate[] = []
  const seenProp = new Set<string>()
  const projectProps = new Set(propertyDefs.filter((d) => d.targetType === "project").map((d) => normalizeName(d.name)))
  for (const raw of raws) for (const p of raw.properties ?? []) {
    const name = p.name.trim()
    const key = normalizeName(name)
    if (!key) continue
    const isLabel = p.targetKind !== "relationshipType"
    const summary = `${name}（${p.targetName}）`
    const ref = isLabel ? labelRefOf(p.targetName) : relTypeRefOf(p.targetName)
    if (!ref) {
      rejected.add("プロパティ定義", summary, `付け先の${isLabel ? "ラベル" : "タイプ"}「${p.targetName}」が、既存にも候補にもない（候補がチェックで外れた場合を含む）`)
      continue
    }
    // ラベルで表せるもの（＝ノードにして結ぶもの）はプロパティにしない
    const asLabel = labelByTerm(labels, name) ?? (seenLabel.get(key) ? { name: seenLabel.get(key)!.name } : undefined)
    if (asLabel) {
      rejected.add("プロパティ定義", summary, `ラベル「${asLabel.name}」があるので、プロパティではなくノードとリレーションシップで表す`)
      continue
    }
    const existingId = ref.kind === "candidate" ? null : ref.id
    const targetType = isLabel ? "label" : "relationshipType"
    if (existingId && propertyDefs.some((d) => d.targetType === targetType && d.targetId === existingId && normalizeName(d.name) === key)) {
      rejected.add("プロパティ定義", summary, "付け先に同じ名前のプロパティがもうある")
      continue
    }
    if (isLabel && projectProps.has(key)) {
      rejected.add("プロパティ定義", summary, "全ノード共通のプロパティに同じ名前のものがある")
      continue
    }
    const dedup = `${targetType}|${ref.kind}:${ref.id}|${key}`
    if (seenProp.has(dedup)) continue
    seenProp.add(dedup)
    const dataType: PropertyDataType = (PROPERTY_DATA_TYPES as readonly string[]).includes(p.dataType)
      ? p.dataType as PropertyDataType : "文字列"
    propCands.push({
      id: newId(), status: "pending", name, description: p.description ?? "", dataType,
      required: p.required ? "必須" : "任意",
      target: isLabel ? { kind: "label", ref: ref as LabelRef } : { kind: "relationshipType", ref: ref as RelTypeRef },
      targetName: p.targetName, evidence: p.evidence ?? "",
    })
  }
  if (rejected.count("プロパティ定義")) notes.push(`プロパティ定義の候補のうち ${rejected.count("プロパティ定義")} 件はチェックで外しました。`)

  // ── 成立条件の項目の候補 ──
  const slotCands: ConditionSlotCandidate[] = []
  const seenSlot = new Set<string>()
  for (const raw of raws) for (const s of raw.conditionSlots ?? []) {
    const variable = s.variable.trim()
    const key = normalizeName(variable)
    if (!key) continue
    const summary = `${variable}（${s.relationshipType}）`
    const ref = relTypeRefOf(s.relationshipType)
    if (!ref) {
      rejected.add("成立条件の項目", summary, `タイプ「${s.relationshipType}」が、既存にも候補にもない（候補がチェックで外れた場合を含む）`)
      continue
    }
    if (ref.kind === "relType" &&
      (relTypes.find((t) => t.id === ref.id)?.conditions ?? []).some((x) => normalizeName(x.variable) === key)) {
      rejected.add("成立条件の項目", summary, "そのタイプに同じ対象データの項目がもうある")
      continue
    }
    const dedup = `${ref.kind}:${ref.id}|${key}`
    if (seenSlot.has(dedup)) continue
    seenSlot.add(dedup)
    slotCands.push({
      id: newId(), status: "pending", variable, unit: (s.unit ?? "").trim(), description: s.description ?? "",
      relType: ref, relTypeName: s.relationshipType, evidence: s.evidence ?? "",
    })
  }
  if (rejected.count("成立条件の項目")) notes.push(`成立条件の項目の候補のうち ${rejected.count("成立条件の項目")} 件はチェックで外しました。`)

  return {
    labels: labelCands, relTypes: typeCands, properties: propCands, conditionSlots: slotCands,
    notes, rejected: rejected.done(notes),
  }
}

// 書き方の決まりに合わないタイプ名を、意味を変えずに決まりの形へ書き直させる。
// 戻り値は入力と同じ順の新しい名前（書き直せなければ空文字）。
async function rewriteRelTypeNames(
  items: { name: string; description: string; sourceLabel: string; targetLabel: string }[],
  relTypes: RelationshipType[],
  signal?: AbortSignal,
): Promise<string[]> {
  const system = [
    "あなたはナレッジグラフのスキーマを点検します。リレーションシップタイプの名前を、意味を変えずに決まりの形に書き直してください。",
    "",
    REL_TYPE_NAMING_GUIDE,
    "",
    "- 始点(A)と終点(B)を入れ替えてはいけません。入れ替えないと決まりの形にできないときは、空文字を返します。",
  ].join("\n")
  const existing = relTypes.map((t) => `- ${t.name}`).join("\n") || "（なし）"
  const list = items.map((t, i) =>
    `${i + 1}：${t.name}（A＝${t.sourceLabel}、B＝${t.targetLabel}）${t.description ? `：${t.description}` : ""}`).join("\n")
  const raw = await callStructured<{ results: { index: number; name: string }[] }>(
    system, `【既存タイプの名前】（言い回しの手本）\n${existing}\n\n【書き直すタイプ】\n${list}`, {
      type: "object",
      additionalProperties: false,
      required: ["results"],
      properties: {
        results: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["index", "name"],
            properties: { index: { type: "integer" }, name: { type: "string" } },
          },
        },
      },
    }, signal)
  const out: string[] = items.map(() => "")
  for (const r of raw.results ?? []) if (r.index >= 1 && r.index <= items.length) out[r.index - 1] = r.name ?? ""
  return out
}

// 能動／受動・向きの入れ替えだけの言い換えになっているタイプ候補を見つける。
// 理由（両方の向きを登録してはいけない）は抽出の指示の【絶対の禁止】と同じ。
const INVERSE_CHECK_SYSTEM = [
  "あなたはナレッジグラフのスキーマを点検します。リレーションシップタイプは、1つの関係を1つの向きのタイプだけで表します。",
  "能動と受動、または始点と終点を入れ替えただけの言い換え（例：「AはBを愛している」と「AはBに愛されている」、「AはBを構成部品に持つ」と「AはBの構成部品である」）を両方登録すると、片方だけ消したときにデータが矛盾し、リレーションシップが2倍になり、LLM が Cypher を作るときにどちらを使うか迷う。だから言い換えは必ず除く。",
  "",
  "【候補】それぞれについて、【既存タイプ】のどれか、または番号の小さいほかの【候補】の、能動／受動・向きの入れ替えだけの言い換えになっていないかを判定してください。",
  "- 言い換えなら paraphraseOf にその既存タイプ名か候補番号（例：「候補2」）を書きます。言い換えでなければ空文字にします。",
  "- 候補どうしが言い換えのときは、能動の向きのほうを残し、受動・逆向きのほうに paraphraseOf を書きます。",
  "- 意味が違う関係（例：「AはBを加工する」と「AはBで作られる」）は言い換えではありません。始点・終点のラベルの向きも見て判断してください。",
].join("\n")

const INVERSE_CHECK_FORMAT = {
  type: "object",
  additionalProperties: false,
  required: ["results"],
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["candidate", "paraphraseOf", "reason"],
        properties: {
          candidate: { type: "integer" },
          paraphraseOf: { type: "string" },
          reason: { type: "string" },
        },
      },
    },
  },
}

async function findInverseParaphrases(
  cands: RelTypeCandidate[], ctx: SchemaContext,
): Promise<Map<string, { of: string; reason: string }>> {
  const labelName = new Map(ctx.labels.map((l) => [l.id, l.name]))
  // ラベル候補を指す始点・終点は、LLM が挙げた名前で見せる
  const refName = (ref: LabelRef | null, fallback: string) =>
    ref?.kind === "label" ? labelName.get(ref.id) ?? fallback : fallback
  const existing = relTypesContextText(ctx.labels, ctx.relTypes)
  const list = cands.map((c, i) =>
    `候補${i + 1}：${c.name}（${refName(c.source, c.sourceName)}→${refName(c.target, c.targetName)}）`).join("\n")
  const raw = await callStructured<{ results: { candidate: number; paraphraseOf: string; reason: string }[] }>(
    INVERSE_CHECK_SYSTEM, `【既存タイプ】\n${existing}\n\n【候補】\n${list}`, INVERSE_CHECK_FORMAT, ctx.signal)
  const drop = new Map<string, { of: string; reason: string }>()
  for (const r of raw.results ?? []) {
    const c = cands[r.candidate - 1]
    const of = r.paraphraseOf?.trim()
    if (!c || !of) continue
    const m = /^候補(\d+)$/.exec(of)
    drop.set(c.id, { of: m ? cands[Number(m[1]) - 1]?.name ?? of : of, reason: r.reason ?? "" })
  }
  return drop
}

// ───────────────────────── グラフデータのチェック ─────────────────────────

export type GraphCheckResult = {
  nodes: NodeCandidate[]
  relationships: RelationshipCandidate[]
  notes: string[]
  rejected: RejectedCandidate[]
}

// LLM が挙げた条件を、タイプの成立条件の項目に当てはめて ConditionValue にする。
// 項目にない対象データや、演算子に合う値が入っていないものは使わない（数を返す）。
function toConditionSets(
  raw: { conditions: RawCondition[] }[], type: RelationshipType,
): { sets: RelationshipConditions[]; dropped: number } {
  let dropped = 0
  const slots = type.conditions ?? []
  const sets = (raw ?? []).map((set) => {
    const out: RelationshipConditions = {}
    for (const c of set.conditions ?? []) {
      const slot = slots.find((s) => normalizeName(s.variable) === normalizeName(c.variable))
      if (!slot) { dropped++; continue }
      let v: ConditionValue | null = null
      if (isRangeOperator(c.operator)) {
        if (c.valueMin?.trim() && c.valueMax?.trim()) v = { operator: c.operator, valueMin: c.valueMin.trim(), valueMax: c.valueMax.trim() }
      } else if (isSetOperator(c.operator)) {
        const values = (c.values ?? []).map((x) => x.trim()).filter(Boolean)
        if (values.length) v = { operator: c.operator, values }
      } else if (c.value?.trim()) {
        v = { operator: c.operator, value: c.value.trim() }
      }
      if (!v) { dropped++; continue }
      out[slot.id] = v
    }
    return out
  })
  return { sets: normalizeConditionSets(sets), dropped }
}

// 文書から読んだプロパティの値のうち、既存の値と違うもの（設定の提案にするもの）。表記揺れだけの違いは除く
export function propertyChanges(found: Record<string, string>, current: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(found)) {
    if (normalizeName(String(current?.[k] ?? "")) !== normalizeName(v)) out[k] = v
  }
  return out
}

export function checkGraph(raws: GraphRaw[], ctx: GraphContext, implied: Map<string, string[]>): GraphCheckResult {
  const { labels, relTypes, nodes, relationships, propertyDefs } = ctx
  const notes: string[] = []
  const rejected = rejector("graph")
  const nodeKeysOf = (labelIds: string[]) => new Set(propertyDefs
    .filter((d) => d.targetType === "project" || (d.targetType === "label" && labelIds.includes(d.targetId)))
    .map((d) => d.name))
  // 選択型のプロパティの値を選択肢に揃える（表記揺れは選択肢の書き方に直す）。
  // 当たらなければ null（その値は外す）。選択型でなければそのまま返す
  const choiceDefs = propertyDefs.filter((d) => d.dataType === CHOICE_TYPE)
  const fitChoice = (scope: (d: PropertyDef) => boolean, key: string, value: string): string | null => {
    const defs = choiceDefs.filter((d) => d.name === key && scope(d))
    if (defs.length === 0) return value
    for (const d of defs) {
      const hit = matchOption(d.options, value)
      if (hit) return hit
    }
    return null
  }

  // ── ノード候補 ──
  const categoryLabel = labels.find((l) => l.system === "category")
  const nodeCands: NodeCandidate[] = []
  const byKey = new Map<string, NodeCandidate>()
  const byName = new Map<string, NodeCandidate>()
  let noCategoryLabel = 0
  let suggested = 0
  let droppedNodeProps = 0
  // 既存ノード id → そのノードへのプロパティ設定の提案（同じノードは1つにまとめる）
  const proposalByNode = new Map<string, NodeCandidate>()
  // ノード名の制約に合わず外したノードの名前（リレーションシップの端に書かれていたら、そのリレーションシップも外す）
  const rejectedNodeNames = new Map<string, string>()
  // ノード名の制約が入ったラベルのノード候補。番号はハイフンなどの記号の違いも別の番号なので、直した名前の完全一致で引く
  const codeCandByName = new Map<string, NodeCandidate>()
  let codeNameRejected = 0
  for (const raw of raws) for (const n of raw.nodes ?? []) {
    const writtenName = n.name.trim()
    if (!normalizeName(writtenName)) continue
    const labelIds = [...new Set((n.labels ?? []).map((t) => labelByTerm(labels, t)).filter((l): l is Label => !!l && !l.system).map((l) => l.id))]
    // カテゴリノードには予約ラベル「カテゴリ」を付ける（LLM には名前で書かせず、isCategory で受け取る）
    if (n.isCategory) {
      if (categoryLabel) labelIds.push(categoryLabel.id)
      else noCategoryLabel++
    }
    // ノード名の制約（ラベルの「ノード名は半角の英数字・記号だけ」）：全角を半角に直し空白を除いてから候補にする。合わなければ外す
    const rule = applyNodeNameRule(writtenName, labelIds, labels)
    if (!rule.ok) {
      codeNameRejected++
      rejected.add("ノード", writtenName, rule.error)
      for (const k of [writtenName, n.sourceText ?? ""]) if (k.trim()) rejectedNodeNames.set(normalizeName(k), writtenName)
      continue
    }
    const name = rule.name
    const isCode = hasCodeNameLabel(labelIds, labels)
    const key = isCode ? `code:${name}` : normalizeName(name)
    const sameName = isCode
      ? nodes.filter((x) => x.status !== "merged" && x.name === name)
      : liveNodeByName(nodes, name)
    const setKey = `${key}|${[...labelIds].sort().join(",")}`
    const keys = nodeKeysOf(labelIds)
    const props: Record<string, string> = {}
    for (const p of n.properties ?? []) {
      if (!p.value.trim()) continue
      const fitted = keys.has(p.key)
        ? fitChoice((d) => d.targetType === "project" || (d.targetType === "label" && labelIds.includes(d.targetId)), p.key, p.value.trim())
        : null
      if (fitted) props[p.key] = fitted
      else droppedNodeProps++
    }
    // 同じ名前・同じラベルの既存ノードがあれば登録済み。文書に、そのノードの今の値と違うプロパティの値が
    // 書かれていれば、その既存ノードにプロパティを設定する提案にする（設定するかは人が決める）
    const existing = sameName.find((x) => sameSet(x.labelIds ?? [], labelIds))
    if (existing) {
      // ノード名の制約が入ったラベルのノードは、選択型でないプロパティを上書きせず「／」でつないで足す。もう入っている書き方は足さない
      const appendKeys = isCode ? Object.keys(props).filter((k) => !choiceDefs.some((d) => d.name === k)) : []
      const proposal = propertyChanges(props, existing.properties)
      for (const k of appendKeys) {
        if (appendJoined(existing.properties?.[k], props[k]) === (existing.properties?.[k] ?? "")) delete proposal[k]
      }
      if (Object.keys(proposal).length === 0) {
        rejected.add("ノード", name, "同じ名前・同じラベルの既存ノードがある")
        continue
      }
      const dupProposal = proposalByNode.get(existing.id)
      if (dupProposal) {
        for (const [k, v] of Object.entries(proposal)) {
          dupProposal.properties[k] = (dupProposal.appendKeys ?? []).includes(k)
            ? appendJoined(dupProposal.properties[k], v)
            : dupProposal.properties[k] ?? v
        }
        continue
      }
      const keysToAppend = appendKeys.filter((k) => k in proposal)
      const cand: NodeCandidate = {
        id: newId(), status: "pending", name: existing.name, sourceText: n.sourceText ?? "", labelIds: existing.labelIds ?? [],
        properties: proposal,
        currentProperties: { ...(existing.properties ?? {}) },
        existingNodeId: existing.id,
        ...(keysToAppend.length ? { appendKeys: keysToAppend } : {}),
        evidence: n.evidence ?? "",
        similarNodeId: null, similarReason: "",
      }
      proposalByNode.set(existing.id, cand)
      nodeCands.push(cand)
      continue
    }
    const dup = byKey.get(setKey)
    if (dup) {
      // 同じ番号で別の書き方（品目名違いなど）が出てきたら「／」でつないで併記する。選択型と、制約のないラベルは先に出たほうの値
      for (const [k, v] of Object.entries(props)) {
        dup.properties[k] = isCode && !choiceDefs.some((d) => d.name === k)
          ? appendJoined(dup.properties[k], v)
          : dup.properties[k] ?? v
      }
      continue
    }
    const aiSimilar = n.similarExistingNode ? liveNodeByName(nodes, n.similarExistingNode)[0] : undefined
    const similar = sameName[0] ?? aiSimilar
    const suggestedLabelIds = missingLabels(labelIds, implied)
    if (suggestedLabelIds.length) suggested++
    const cand: NodeCandidate = {
      id: newId(), status: "pending", name, sourceText: n.sourceText ?? "", labelIds,
      ...(suggestedLabelIds.length ? { suggestedLabelIds } : {}),
      properties: props,
      evidence: n.evidence ?? "",
      similarNodeId: similar?.id ?? null,
      similarReason: sameName[0] ? "同じ名前で別のラベル" : aiSimilar ? (n.similarReason || "AIの判断：同じものの可能性") : "",
    }
    byKey.set(setKey, cand)
    if (isCode) {
      if (!codeCandByName.has(name)) codeCandByName.set(name, cand)
    } else {
      if (!byName.has(key)) byName.set(key, cand)
      // リレーションシップの端に、文書中の表記のまま書かれることもあるので、その表記でも引けるようにする
      const srcKey = normalizeName(n.sourceText ?? "")
      if (srcKey && !byName.has(srcKey)) byName.set(srcKey, cand)
    }
    nodeCands.push(cand)
  }
  if (codeNameRejected) notes.push(`ノード名が、ラベルで決めた「半角の英数字・記号だけ」に合わなかった ${codeNameRejected} 件は、ノード候補から外しました（全角は半角に直し、空白は除いたうえで判定しています）。`)
  if (rejected.count("ノード") - codeNameRejected) notes.push(`既存ノードと同じ名前・同じラベルだった ${rejected.count("ノード") - codeNameRejected} 件はノード候補から外しました。`)
  if (proposalByNode.size) notes.push(`既存ノード ${proposalByNode.size} 件について、文書に書かれたプロパティの値を設定する提案を出しました。ノードのタブで確認してください。`)
  if (suggested) notes.push(`既存ノードの実績から見て、付いているはずのラベルが足りないノード候補が ${suggested} 件あります。ノードのタブで確認してください。`)
  if (noCategoryLabel) notes.push(`予約ラベル「${CATEGORY_LABEL_NAME}」がプロジェクトにないため、カテゴリノード ${noCategoryLabel} 件に「${CATEGORY_LABEL_NAME}」を付けられませんでした。`)
  if (droppedNodeProps) notes.push(`付けたラベルのプロパティにない値と、選択型の選択肢に当たらない値 ${droppedNodeProps} 件は、ノード候補に入れませんでした。`)

  // 名前 → 既存ノードかノード候補
  // ノード名の制約が入ったラベルのノードは、端の名前を同じように直して、完全一致で引く
  const isCodeNode = (x: GraphNode) => hasCodeNameLabel(x.labelIds, labels)
  const refOf = (name: string): NodeRef | null => {
    const code = toHalfWidthCode(name)
    const existing = liveNodeByName(nodes, name).find((x) => !isCodeNode(x) || x.name === code) ??
      nodes.find((x) => x.status !== "merged" && isCodeNode(x) && x.name === code)
    if (existing) return { kind: "node", id: existing.id }
    const codeCand = codeCandByName.get(code)
    if (codeCand) return { kind: "candidate", id: codeCand.id }
    const cand = byName.get(normalizeName(name))
    return cand ? { kind: "candidate", id: cand.id } : null
  }
  // ラベルペアの照合に使うラベル。ノード候補は、実績から足りないとわかったラベルも含めて見る
  // （付け忘れだけで外さないため。足りないラベルは画面で警告し、人が付けるかを決める）
  const nodeById = new Map(nodes.map((x) => [x.id, x]))
  const candById = new Map(nodeCands.filter((x) => !x.existingNodeId).map((x) => [x.id, x]))
  const labelsOfRef = (ref: NodeRef): string[] => ref.kind === "node"
    ? nodeById.get(ref.id)?.labelIds ?? []
    : [...(candById.get(ref.id)?.labelIds ?? []), ...(candById.get(ref.id)?.suggestedLabelIds ?? [])]

  // ── リレーションシップ候補 ──
  const existingByKey = new Map(relationships.map((r) => [`${r.startNodeId}|${r.relTypeId}|${r.endNodeId}`, r]))
  let relProposals = 0
  const relCands: RelationshipCandidate[] = []
  const seen = new Set<string>()
  let unresolved = 0
  let offPair = 0
  let alreadyRels = 0
  let droppedRelProps = 0
  let droppedConditions = 0
  let codeNameEnds = 0
  for (const raw of raws) for (const r of raw.relationships ?? []) {
    const type = typeByName(relTypes, r.relationshipType)
    const start = refOf(r.startNode)
    const end = refOf(r.endNode)
    // 一覧で読めるよう、タイプは登録済みの日本語の名前で出す（引き当てられなかったときだけ LLM が書いたまま）
    const summary = `${r.startNode} →${type?.name ?? r.relationshipType}→ ${r.endNode}`
    // 端のノードが、ノード名の制約に合わず外したものなら、このリレーションシップも外す
    const rejectedEnd = [!start && rejectedNodeNames.get(normalizeName(r.startNode)), !end && rejectedNodeNames.get(normalizeName(r.endNode))].filter(Boolean)
    if (rejectedEnd.length > 0) {
      codeNameEnds++
      rejected.add("リレーションシップ", summary, `端のノード「${rejectedEnd.join("」「")}」を、ノード名の制約（半角の英数字・記号だけ）に合わないため外した`)
      continue
    }
    if (!type || !start || !end) {
      unresolved++
      const missing = [!start && `始点「${r.startNode}」`, !end && `終点「${r.endNode}」`].filter(Boolean).join("と")
      rejected.add("リレーションシップ", summary,
        !type
          ? `LLM が書いたタイプ名「${r.relationshipType}」が、登録済みのどのタイプの名前（英名を含む）とも一致しない`
          : `${missing}が、既存ノードの名前・別名にも、ノード候補の名前・文書中の表記にも一致しない`)
      continue
    }
    // ラベルペアに合わない組み合わせは出さない（抽出のガードレール）
    if (!relTypeAllows(type, labelsOfRef(start), labelsOfRef(end))) {
      offPair++
      rejected.add("リレーションシップ", summary, "始点・終点のノードのラベルが、タイプのラベルペアに合わない")
      continue
    }
    const key = `${start.kind}:${start.id}|${type.id}|${end.kind}:${end.id}`
    if (seen.has(key)) continue
    seen.add(key)
    // プロパティは、そのタイプのプロパティ定義にある名前だけ
    const keys = new Set(propertyDefs.filter((d) => d.targetType === "relationshipType" && d.targetId === type.id).map((d) => d.name))
    const props: Record<string, string> = {}
    for (const p of r.properties ?? []) {
      if (!p.value.trim()) continue
      const fitted = keys.has(p.key)
        ? fitChoice((d) => d.targetType === "relationshipType" && d.targetId === type.id, p.key, p.value.trim())
        : null
      if (fitted) props[p.key] = fitted
      else droppedRelProps++
    }
    // 同じリレーションシップがもうあれば登録済み。今の値と違うプロパティの値が文書にあれば、設定の提案にする
    const existingRel = start.kind === "node" && end.kind === "node" ? existingByKey.get(`${start.id}|${type.id}|${end.id}`) : undefined
    if (existingRel) {
      const proposal = propertyChanges(props, existingRel.properties)
      if (Object.keys(proposal).length === 0) {
        alreadyRels++
        rejected.add("リレーションシップ", summary, "同じリレーションシップがもうある")
        continue
      }
      relProposals++
      relCands.push({
        id: newId(), status: "pending", start, relTypeId: type.id, end, evidence: r.evidence ?? "",
        properties: proposal,
        currentProperties: { ...(existingRel.properties ?? {}) },
        existingRelationshipId: existingRel.id,
      })
      continue
    }
    const { sets, dropped } = toConditionSets(r.conditionSets ?? [], type)
    droppedConditions += dropped
    relCands.push({
      id: newId(), status: "pending", start, relTypeId: type.id, end, evidence: r.evidence ?? "",
      ...(Object.keys(props).length ? { properties: props } : {}),
      ...(sets.length ? { conditionSets: sets } : {}),
    })
  }
  if (codeNameEnds) notes.push(`端のノードをノード名の制約に合わないため外した、リレーションシップ候補 ${codeNameEnds} 件も外しました。`)
  if (alreadyRels) notes.push(`既存と同じリレーションシップ ${alreadyRels} 件は候補から外しました。`)
  if (relProposals) notes.push(`既存のリレーションシップ ${relProposals} 件について、文書に書かれたプロパティの値を設定する提案を出しました。リレーションシップのタブで確認してください。`)
  if (unresolved) notes.push(`始点・終点のノードかタイプがスキーマ・候補に見つからなかった ${unresolved} 件は候補から外しました。`)
  if (offPair) notes.push(`始点・終点のノードのラベルが、タイプのラベルペアに合わなかった ${offPair} 件は候補から外しました。`)
  if (droppedRelProps) notes.push(`タイプのプロパティにない値と、選択型の選択肢に当たらない値 ${droppedRelProps} 件は、リレーションシップ候補に入れませんでした。`)
  if (droppedConditions) notes.push(`タイプの成立条件の項目にない、または値が足りない条件 ${droppedConditions} 件は、リレーションシップ候補に入れませんでした。`)

  return { nodes: nodeCands, relationships: relCands, notes, rejected: rejected.done(notes) }
}
