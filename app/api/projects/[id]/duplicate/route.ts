// プロジェクトを複製する（抽出の精度検証用。一時的な機能）。
//   POST  このプロジェクトのスキーマとグラフデータを、新しいプロジェクトに写す
//
// 本番のデータに触れずに、検証用のプロジェクトで手動抽出の結果を整えたり、正解として使ったりするため。
// 写すもの：プロジェクト（整理用グループを含む）・ラベル・リレーションシップタイプ・プロパティ定義・
//           ノード・リレーションシップ・名寄せ辞書。id はすべて振り直し、参照も付け替える。
// 写さないもの：LLMによる解析の結果（extractions）。

import { NextRequest, NextResponse } from "next/server"
import { getContainer } from "@/lib/cosmos"
import { getPrincipalName } from "@/lib/auth"
import { checkProjectAccess } from "@/lib/project-access"
import { runWithConcurrency } from "@/lib/concurrency"
import {
  CONTAINERS,
  type GraphNode, type Label, type NodeNameResolution, type PropertyDef, type Relationship, type RelationshipType,
} from "@/lib/graph-types"
import type { Project } from "@/lib/types"

export const maxDuration = 300

async function byProject<T>(containerId: string, projectId: string): Promise<T[]> {
  const container = await getContainer(containerId)
  const { resources } = await container.items
    .query<T>({ query: "SELECT * FROM c WHERE c.projectId = @p", parameters: [{ name: "@p", value: projectId }] })
    .fetchAll()
  return resources
}

// Cosmos が付けるシステム項目は写さない
function strip<T extends object>(item: T): T {
  const { _rid, _self, _etag, _attachments, _ts, ...rest } = item as Record<string, unknown>
  void _rid; void _self; void _etag; void _attachments; void _ts
  return rest as T
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const access = await checkProjectAccess(request, id)
    if ("error" in access) return access.error
    const source = access.project as Project
    const actor = getPrincipalName(request)
    const now = new Date().toISOString()

    const [labels, relTypes, propertyDefs, nodes, relationships, resolutions] = await Promise.all([
      byProject<Label>(CONTAINERS.labels, id),
      byProject<RelationshipType>(CONTAINERS.relationshipTypes, id),
      byProject<PropertyDef>(CONTAINERS.propertyDefs, id),
      byProject<GraphNode>(CONTAINERS.nodes, id),
      byProject<Relationship>(CONTAINERS.relationships, id),
      byProject<NodeNameResolution>(CONTAINERS.nodeNameResolutions, id),
    ])

    const projectId = crypto.randomUUID()
    const newIds = (items: { id: string }[]) => new Map(items.map((x) => [x.id, crypto.randomUUID()]))
    const L = newIds(labels)
    const T = newIds(relTypes)
    const N = newIds(nodes)
    const mapL = (x: string) => L.get(x) ?? x
    const mapN = (x: string) => N.get(x) ?? x

    const stamp = now.slice(0, 10)
    const project: Project = {
      ...strip(source),
      id: projectId,
      name: `${source.name}（検証用コピー ${stamp}）`,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
    }

    const outLabels: Label[] = labels.map((l) => ({ ...strip(l), id: L.get(l.id)!, projectId }))
    const outTypes: RelationshipType[] = relTypes.map((t) => ({
      ...strip(t), id: T.get(t.id)!, projectId,
      labelPairs: (t.labelPairs ?? []).map((p) => ({ sourceLabelId: mapL(p.sourceLabelId), targetLabelId: mapL(p.targetLabelId) })),
      parentRelTypeId: t.parentRelTypeId ? T.get(t.parentRelTypeId) ?? null : t.parentRelTypeId,
    }))
    const outProps: PropertyDef[] = propertyDefs.map((d) => ({
      ...strip(d), id: crypto.randomUUID(), projectId,
      targetId: d.targetType === "project" ? projectId
        : d.targetType === "label" ? mapL(d.targetId) : T.get(d.targetId) ?? d.targetId,
    }))
    const outNodes: GraphNode[] = nodes.map((n) => ({
      ...strip(n), id: N.get(n.id)!, projectId,
      labelIds: (n.labelIds ?? []).map(mapL),
      mergedInto: n.mergedInto ? mapN(n.mergedInto) : n.mergedInto,
    }))
    const outRels: Relationship[] = relationships.map((r) => ({
      ...strip(r), id: crypto.randomUUID(), projectId,
      startNodeId: mapN(r.startNodeId), endNodeId: mapN(r.endNodeId),
      relTypeId: T.get(r.relTypeId) ?? r.relTypeId,
      startNodeLabelIds: (r.startNodeLabelIds ?? []).map(mapL),
      endNodeLabelIds: (r.endNodeLabelIds ?? []).map(mapL),
      sourceCandidateId: undefined,
    }))
    const outResolutions: NodeNameResolution[] = resolutions.map((x) => ({
      ...strip(x), id: crypto.randomUUID(), projectId,
      labelId: x.labelId ? mapL(x.labelId) : x.labelId,
      canonicalNodeId: mapN(x.canonicalNodeId),
    }))

    await (await getContainer("projects")).items.create(project)
    const writes: [string, object[]][] = [
      [CONTAINERS.labels, outLabels],
      [CONTAINERS.relationshipTypes, outTypes],
      [CONTAINERS.propertyDefs, outProps],
      [CONTAINERS.nodes, outNodes],
      [CONTAINERS.relationships, outRels],
      [CONTAINERS.nodeNameResolutions, outResolutions],
    ]
    for (const [containerId, items] of writes) {
      const container = await getContainer(containerId)
      await runWithConcurrency(items.map((item) => async () => { await container.items.create(item) }), 10)
    }

    return NextResponse.json({
      project,
      counts: {
        labels: outLabels.length, relTypes: outTypes.length, propertyDefs: outProps.length,
        nodes: outNodes.length, relationships: outRels.length,
      },
    }, { status: 201 })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error("POST /api/projects/[id]/duplicate:", message)
    return NextResponse.json({ error: `プロジェクトを複製できませんでした：${message}` }, { status: 500 })
  }
}
