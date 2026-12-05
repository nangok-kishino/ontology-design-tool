import { NextRequest, NextResponse } from "next/server"
import { getContainer } from "@/lib/cosmos"
import { getPrincipalName } from "@/lib/auth"
import { checkProjectAccess } from "@/lib/project-access"
import { appendEditEvent } from "@/lib/confirmation"
import { trimName, widthFoldName } from "@/lib/normalize"
import { CONTAINERS, type GraphNode, type Relationship } from "@/lib/graph-types"
import { syncNodeCopies } from "@/lib/relationship-copies"
import { cleanSourceDocNames } from "@/lib/node-sources"
import { backfillNodeSources } from "@/lib/node-sources-server"
import { applyNodeNameRule } from "@/lib/node-name-rule"
import { codeNameLabels } from "@/lib/node-name-rule-server"
import { findSameName, sameLabelSet } from "@/lib/node-duplicate-server"

const CONTAINER = CONTAINERS.nodes

// ノード編集で確認履歴の [edit] を積むべきフィールド。order は整理の都合なので含めない。
function diffNodeFields(before: GraphNode, after: GraphNode): string[] {
  const changed: string[] = []
  if ((before.name ?? "") !== (after.name ?? "")) changed.push("name")
  const a = [...(before.labelIds ?? [])].sort().join("|")
  const b = [...(after.labelIds ?? [])].sort().join("|")
  if (a !== b) changed.push("labelIds")
  if (JSON.stringify(before.properties ?? {}) !== JSON.stringify(after.properties ?? {})) {
    changed.push("properties")
  }
  if (JSON.stringify(before.sourceDocNames ?? []) !== JSON.stringify(after.sourceDocNames ?? [])) {
    changed.push("sourceDocNames")
  }
  return changed
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const container = await getContainer(CONTAINER)
    const { resource } = await container.item(id, id).read<GraphNode>()
    if (!resource) return NextResponse.json({ error: "見つかりません" }, { status: 404 })
    const access = await checkProjectAccess(request, resource.projectId)
    if ("error" in access) return access.error
    return NextResponse.json(resource)
  } catch (error: any) {
    if (error?.code === 404) return NextResponse.json({ error: "見つかりません" }, { status: 404 })
    console.error("GET /api/nodes/[id]:", error)
    return NextResponse.json({ error: "ノードの取得に失敗しました" }, { status: 500 })
  }
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const body = await request.json()
    const container = await getContainer(CONTAINER)
    const { resource: existing } = await container.item(id, id).read<GraphNode>()
    if (!existing) return NextResponse.json({ error: "見つかりません" }, { status: 404 })
    const access = await checkProjectAccess(request, existing.projectId)
    if ("error" in access) return access.error

    const actor = getPrincipalName(request)
    const typedName = body.name !== undefined ? trimName(body.name) : existing.name
    if (!typedName) return NextResponse.json({ error: "ノード名を入力してください" }, { status: 400 })
    const labelIds: string[] = Array.isArray(body.labelIds)
      ? [...new Set(body.labelIds.filter((v: unknown) => typeof v === "string"))] as string[]
      : (existing.labelIds ?? [])
    // ノード名の制約（ラベルの「ノード名は半角の英数字・記号だけ」）：全角を半角に直し空白を除き大文字に寄せる。合わなければ保存しない
    const rule = applyNodeNameRule(typedName, labelIds, await codeNameLabels(existing.projectId))
    if (!rule.ok) return NextResponse.json({ error: rule.error }, { status: 400 })
    const name = rule.name
    const normalized = widthFoldName(name)

    // 名前・ラベルを変えた結果、同じラベルに同じ名前のノードができるときは保存しない（登録と同じ判定）
    if (name !== existing.name || !sameLabelSet(labelIds, existing.labelIds)) {
      const dup = await findSameName(container, existing.projectId, name, labelIds, id)
      if (dup) return NextResponse.json({ error: dup.error, existing: dup.node }, { status: 409 })
    }

    const merged: GraphNode = {
      ...existing,
      name,
      labelIds,
      properties: body.properties !== undefined ? body.properties : existing.properties,
      sourceDocNames: body.sourceDocNames !== undefined ? cleanSourceDocNames(body.sourceDocNames) : existing.sourceDocNames,
      normalizedName: normalized,
      status: body.status ?? existing.status,
      aliases: body.aliases !== undefined ? body.aliases : existing.aliases,
      mergedInto: body.mergedInto !== undefined ? body.mergedInto : existing.mergedInto,
      updatedBy: actor,
      updatedAt: new Date().toISOString(),
    }
    // 名寄せチェック済みのノードの名前が変わったら（全角・半角の違いだけの変更は除く）、未チェックへ差し戻す
    if (
      existing.status === "confirmed" &&
      body.status === undefined &&
      widthFoldName(existing.name) !== normalized
    ) {
      merged.status = "provisional"
    }

    const updated: GraphNode = {
      ...merged,
      confirmations: appendEditEvent(
        existing.confirmations,
        actor,
        diffNodeFields(existing, merged),
        merged.updatedAt,
      ),
    }
    const { resource } = await container.item(id, id).replace(updated)
    // 名前・ラベルが変わったら、リレーションシップ側の写しも合わせる
    const changed = diffNodeFields(existing, merged)
    if (resource && (changed.includes("name") || changed.includes("labelIds"))) {
      await syncNodeCopies(resource)
    }
    // 出典を記録するラベルをあとから付けたら、既にあるリレーションシップの出典から補う
    if (resource && changed.includes("labelIds")) {
      const filled = await backfillNodeSources(existing.projectId, [id])
      if (filled > 0) {
        const { resource: refreshed } = await container.item(id, id).read<GraphNode>()
        return NextResponse.json(refreshed ?? resource)
      }
    }
    return NextResponse.json(resource)
  } catch (error: any) {
    if (error?.code === 404) return NextResponse.json({ error: "見つかりません" }, { status: 404 })
    console.error("PUT /api/nodes/[id]:", error)
    return NextResponse.json({ error: "ノードの更新に失敗しました" }, { status: 500 })
  }
}

// このノードが端になっているリレーションシップが残っていたら消させない。
// 端を失ったリレーションシップは意味を持てないため（リレーションシップタイプと同じ扱い）。
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const container = await getContainer(CONTAINER)
    const { resource: existing } = await container.item(id, id).read<GraphNode>()
    if (!existing) return NextResponse.json({ error: "見つかりません" }, { status: 404 })
    const access = await checkProjectAccess(request, existing.projectId)
    if ("error" in access) return access.error

    const relContainer = await getContainer(CONTAINERS.relationships)
    const { resources: inUse } = await relContainer.items
      .query<Pick<Relationship, "id">>({
        query:
          "SELECT c.id FROM c WHERE c.projectId = @p AND (c.startNodeId = @id OR c.endNodeId = @id)",
        parameters: [{ name: "@p", value: existing.projectId }, { name: "@id", value: id }],
      })
      .fetchAll()
    if (inUse.length > 0) {
      return NextResponse.json(
        {
          error: `このノードが端になっているリレーションシップが${inUse.length}件あります。先にそちらを削除してください`,
          inUse: inUse.length,
        },
        { status: 409 },
      )
    }

    await container.item(id, id).delete()
    return new NextResponse(null, { status: 204 })
  } catch (error: any) {
    if (error?.code === 404) return NextResponse.json({ error: "見つかりません" }, { status: 404 })
    console.error("DELETE /api/nodes/[id]:", error)
    return NextResponse.json({ error: "ノードの削除に失敗しました" }, { status: 500 })
  }
}
