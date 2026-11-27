// ノードへ出典を自動で足す処理（サーバ専用。DB に触るので画面からは読み込まない）。
//
// 【いつ足すか】リレーションシップを出典つきで登録・変更したとき、その始点・終点のノードに足す。
//   ある文書から「A→B」を読み取って登録した以上、A も B もその文書に出てきているため。
//   LLM 抽出で新しく登録するノードは、POST /api/nodes が受け取った文書名で足す。
// 【どのノードに足すか】「出典を記録する」ラベル（Label.recordSources）が付いたノードだけ。
//   図面番号のようにどこにでも出てくるノードまで足すと、一覧が長くなるだけで役に立たないため。
// 【消さない】足すだけで、外すことはしない。外すのは人が詳細パネルで行う。

import { getContainer } from "./cosmos"
import { CONTAINERS, type GraphNode, type Label, type Relationship } from "./graph-types"
import { addSourceDocName, recordsSources } from "./node-sources"

export async function recordingLabels(projectId: string): Promise<Pick<Label, "id" | "recordSources">[]> {
  const container = await getContainer(CONTAINERS.labels)
  const { resources } = await container.items
    .query<Pick<Label, "id" | "recordSources">>({
      query: "SELECT c.id, c.recordSources FROM c WHERE c.projectId = @p AND c.recordSources = true",
      parameters: [{ name: "@p", value: projectId }],
    })
    .fetchAll()
  return resources
}

// 指定したノードのうち、出典を記録する対象のものに文書名を足す。足したノードの数を返す
export async function addSourceToNodes(projectId: string, nodeIds: string[], docName: string | undefined): Promise<number> {
  if (!(docName ?? "").trim() || nodeIds.length === 0) return 0
  const labels = await recordingLabels(projectId)
  if (labels.length === 0) return 0
  const container = await getContainer(CONTAINERS.nodes)
  let added = 0
  for (const id of [...new Set(nodeIds)]) {
    const { resource: node } = await container.item(id, id).read<GraphNode>()
    if (!node || node.projectId !== projectId || node.status === "merged") continue
    if (!recordsSources(node, labels)) continue
    const next = addSourceDocName(node.sourceDocNames, docName)
    if (next.length === (node.sourceDocNames ?? []).length) continue
    // 人の編集ではないので、更新者・確認履歴は動かさない
    await container.item(id, id).replace<GraphNode>({ ...node, sourceDocNames: next })
    added++
  }
  return added
}

// 既にあるリレーションシップの出典から、ノードの出典を補う。
//   ラベルの「出典を記録する」をあとからオンにしたときや、ノードにそのラベルをあとから付けたときに使う。
//   対象を絞るときは nodeIds を渡す（渡さなければ、そのプロジェクトの記録対象のノードすべて）。
export async function backfillNodeSources(projectId: string, nodeIds?: string[]): Promise<number> {
  const labels = await recordingLabels(projectId)
  if (labels.length === 0) return 0
  const relContainer = await getContainer(CONTAINERS.relationships)
  const { resources: rels } = await relContainer.items
    .query<Pick<Relationship, "startNodeId" | "endNodeId" | "sourceDocName">>({
      query: "SELECT c.startNodeId, c.endNodeId, c.sourceDocName FROM c WHERE c.projectId = @p",
      parameters: [{ name: "@p", value: projectId }],
    })
    .fetchAll()
  const docsByNode = new Map<string, string[]>()
  for (const r of rels) {
    if (!(r.sourceDocName ?? "").trim()) continue
    for (const id of [r.startNodeId, r.endNodeId]) {
      if (nodeIds && !nodeIds.includes(id)) continue
      docsByNode.set(id, [...(docsByNode.get(id) ?? []), r.sourceDocName!])
    }
  }
  if (docsByNode.size === 0) return 0
  const container = await getContainer(CONTAINERS.nodes)
  let added = 0
  for (const [id, docs] of docsByNode) {
    const { resource: node } = await container.item(id, id).read<GraphNode>()
    if (!node || node.projectId !== projectId || node.status === "merged") continue
    if (!recordsSources(node, labels)) continue
    let next = node.sourceDocNames ?? []
    for (const d of docs) next = addSourceDocName(next, d)
    if (next.length === (node.sourceDocNames ?? []).length) continue
    await container.item(id, id).replace<GraphNode>({ ...node, sourceDocNames: next })
    added++
  }
  return added
}
