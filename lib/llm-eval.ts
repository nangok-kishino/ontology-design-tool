// 抽出の精度検証（一時的な機能）。プロジェクトに登録済みのグラフデータと、LLM のグラフデータ抽出の結果を
// 並べて比べる。正しいかどうかの判定はしない（比べた結果を見て人が判断する）。
//
// 【比べる相手】出典（sourceDocName）が検証する文書と同じ名前のリレーションシップと、
// そのリレーションシップにしか使われていないノード。これを「登録済み」として、抽出の結果と比べる。
//
// 【それ以外は既存として見せる】本番の抽出と同じ条件にするため、比べる相手を除いたデータは
// そのまま既存データとして LLM に見せる（既存ノード・リレーションシップの手本、ラベルの付け方の実績）。
// 比べる相手のノードも見せてしまうと「既存と同じ」として外され、比べられなくなるので隠す。
// ほかの出典のリレーションシップにも使われているノードは、その文書より前からあったものとして見せる。
//
// 何も登録しない。結果は画面に返すだけで保存もしない。

import { normalizeName } from "@/lib/normalize"
import { extractGraph, type GraphContext } from "@/lib/llm-analysis"
import type { GraphNode, Relationship } from "@/lib/graph-types"
import type { RejectedCandidate } from "@/lib/llm-analysis-types"

export type EvalNodeRow = {
  registered?: { id: string; name: string; labelIds: string[] }
  extracted?: { name: string; labelIds: string[]; suggestedLabelIds: string[]; sourceText: string; evidence: string }
  // 両方にあるもののラベルが同じか
  sameLabels?: boolean
}

export type EvalRelRow = {
  startName: string
  relTypeName: string
  endName: string
  // 始点・終点のノードが、既存（隠していないノード）か、この文書のノードか
  startIsExisting: boolean
  endIsExisting: boolean
  evidence?: string
  // both：両方にある / typeDiff：始点・終点は同じでタイプが違う
  // registeredOnly：登録済みにだけある / extractedOnly：抽出にだけある
  kind: "both" | "typeDiff" | "registeredOnly" | "extractedOnly"
  // typeDiff のときの登録済み側のタイプ名
  registeredTypeName?: string
}

export type EvalResult = {
  sourceDocName: string
  nodes: EvalNodeRow[]
  relationships: EvalRelRow[]
  summary: {
    // 隠した（比べる相手にした）件数と、既存として見せた件数
    hidden: { nodes: number; relationships: number }
    shown: { nodes: number; relationships: number }
    nodes: { registered: number; extracted: number; both: number; sameLabels: number }
    relationships: { registered: number; extracted: number; both: number; typeDiff: number }
  }
  notes: string[]
  rejected: RejectedCandidate[]
}

// 出典と文書名の照合。前後の空白・全角半角・大文字小文字の違いと、拡張子の有無は同じとみなす
const docKey = (s: string) => s.normalize("NFKC").trim().toLowerCase()
const stripExt = (s: string) => s.replace(/\.[a-z0-9]{1,5}$/, "")
export function sameDocName(a: string | undefined, b: string): boolean {
  if (!a) return false
  const x = docKey(a)
  const y = docKey(b)
  return x === y || stripExt(x) === stripExt(y)
}

const nameKeys = (n: GraphNode) => [n.name, ...(n.aliases ?? [])].map(normalizeName).filter(Boolean)
const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|")

// 出典がこの文書のリレーションシップがあるか（なければ比べられない）。登録されている出典の一覧も返す
export function docRelationships(ctx: GraphContext, sourceDocName: string) {
  const target = ctx.relationships.filter((r) => sameDocName(r.sourceDocName, sourceDocName))
  const sources = [...new Set(ctx.relationships.map((r) => r.sourceDocName?.trim()).filter((s): s is string => !!s))]
  return { target, sources }
}

export async function evaluateGraphExtraction(text: string, sourceDocName: string, ctx: GraphContext): Promise<EvalResult> {
  const typeName = new Map(ctx.relTypes.map((t) => [t.id, t.name]))

  // ── 比べる相手（登録済み）と、既存として見せるものに分ける ──
  const regRels: Relationship[] = docRelationships(ctx, sourceDocName).target
  const regRelIds = new Set(regRels.map((r) => r.id))
  const otherRels = ctx.relationships.filter((r) => !regRelIds.has(r.id))
  const usedByOthers = new Set(otherRels.flatMap((r) => [r.startNodeId, r.endNodeId]))
  const regNodeIds = new Set(regRels.flatMap((r) => [r.startNodeId, r.endNodeId]).filter((id) => !usedByOthers.has(id)))
  const liveNodes = ctx.nodes.filter((n) => n.status !== "merged")
  const regNodes = liveNodes.filter((n) => regNodeIds.has(n.id))
  const shownNodes = ctx.nodes.filter((n) => !regNodeIds.has(n.id))

  const result = await extractGraph(text, { ...ctx, nodes: shownNodes, relationships: otherRels })
  const cands = result.nodes

  // ── ノード：抽出したノード候補と、隠したノードを名前（正規化・別名）で突き合わせる ──
  const candToReg = new Map<string, string>()
  const regUsed = new Set<string>()
  for (const c of cands) {
    const keys = [c.name, c.sourceText].map(normalizeName).filter(Boolean)
    // 同じ名前が複数あるときは、ラベルが同じものを優先する
    const hits = regNodes.filter((n) => !regUsed.has(n.id) && nameKeys(n).some((k) => keys.includes(k)))
    const hit = hits.find((n) => sameSet(n.labelIds ?? [], c.labelIds)) ?? hits[0]
    if (hit) { candToReg.set(c.id, hit.id); regUsed.add(hit.id) }
  }
  const regById = new Map(regNodes.map((n) => [n.id, n]))
  const nodeRows: EvalNodeRow[] = cands.map((c) => {
    const r = regById.get(candToReg.get(c.id) ?? "")
    return {
      ...(r ? { registered: { id: r.id, name: r.name, labelIds: r.labelIds ?? [] }, sameLabels: sameSet(r.labelIds ?? [], c.labelIds) } : {}),
      extracted: {
        name: c.name, labelIds: c.labelIds, suggestedLabelIds: c.suggestedLabelIds ?? [],
        sourceText: c.sourceText, evidence: c.evidence,
      },
    }
  })
  for (const n of regNodes) {
    if (!regUsed.has(n.id)) nodeRows.push({ registered: { id: n.id, name: n.name, labelIds: n.labelIds ?? [] } })
  }

  // ── リレーションシップ：始点・終点をノード id にそろえて、始点・タイプ・終点で突き合わせる ──
  // 抽出側の端は、既存ノード（見せたもの）か、ノード候補（隠したノードに当たれば、その id）
  const nodeName = new Map(ctx.nodes.map((n) => [n.id, n.name]))
  const candName = new Map(cands.map((c) => [c.id, c.name]))
  const key3 = (s: string, t: string, e: string) => `${s}|${t}|${e}`
  const regByTriple = new Map(regRels.map((r) => [key3(r.startNodeId, r.relTypeId, r.endNodeId), r]))
  const regByPair = new Map<string, Relationship[]>()
  for (const r of regRels) {
    const k = `${r.startNodeId}|${r.endNodeId}`
    regByPair.set(k, [...(regByPair.get(k) ?? []), r])
  }
  const regRelUsed = new Set<string>()
  const relRows: EvalRelRow[] = []
  for (const r of result.relationships) {
    const s = r.start.kind === "node" ? r.start.id : candToReg.get(r.start.id)
    const e = r.end.kind === "node" ? r.end.id : candToReg.get(r.end.id)
    const base = {
      startName: r.start.kind === "node" ? nodeName.get(r.start.id) ?? "?" : candName.get(r.start.id) ?? "?",
      endName: r.end.kind === "node" ? nodeName.get(r.end.id) ?? "?" : candName.get(r.end.id) ?? "?",
      startIsExisting: r.start.kind === "node", endIsExisting: r.end.kind === "node",
      relTypeName: typeName.get(r.relTypeId) ?? "?", evidence: r.evidence,
    }
    const exact = s && e ? regByTriple.get(key3(s, r.relTypeId, e)) : undefined
    if (exact && !regRelUsed.has(exact.id)) {
      regRelUsed.add(exact.id)
      relRows.push({ ...base, kind: "both" })
      continue
    }
    const samePair = s && e ? (regByPair.get(`${s}|${e}`) ?? []).find((x) => !regRelUsed.has(x.id)) : undefined
    if (samePair) {
      regRelUsed.add(samePair.id)
      relRows.push({ ...base, kind: "typeDiff", registeredTypeName: typeName.get(samePair.relTypeId) ?? samePair.relTypeName })
      continue
    }
    relRows.push({ ...base, kind: "extractedOnly" })
  }
  for (const r of regRels) {
    if (regRelUsed.has(r.id)) continue
    relRows.push({
      startName: r.startNodeName, endName: r.endNodeName,
      startIsExisting: !regNodeIds.has(r.startNodeId), endIsExisting: !regNodeIds.has(r.endNodeId),
      relTypeName: typeName.get(r.relTypeId) ?? r.relTypeName, evidence: r.evidence, kind: "registeredOnly",
    })
  }

  const both = nodeRows.filter((r) => r.registered && r.extracted)
  return {
    sourceDocName,
    nodes: nodeRows,
    relationships: relRows,
    summary: {
      hidden: { nodes: regNodes.length, relationships: regRels.length },
      shown: { nodes: shownNodes.filter((n) => n.status !== "merged").length, relationships: otherRels.length },
      nodes: {
        registered: regNodes.length, extracted: cands.length, both: both.length,
        sameLabels: both.filter((r) => r.sameLabels).length,
      },
      relationships: {
        registered: regRels.length, extracted: result.relationships.length,
        both: relRows.filter((r) => r.kind === "both").length,
        typeDiff: relRows.filter((r) => r.kind === "typeDiff").length,
      },
    },
    notes: result.notes,
    rejected: result.rejected,
  }
}
