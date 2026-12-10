import { NextRequest, NextResponse } from "next/server"
import { getContainer } from "@/lib/cosmos"
import { getPrincipalName } from "@/lib/auth"
import { checkProjectAccess } from "@/lib/project-access"
import { TABLE_IMPORT_CONTAINER } from "@/lib/table-import"
import { cleanLabelRules, labelRulesDocId, type LabelRulesDoc } from "@/lib/so-parts-import"

// SO部品摘要表の取り込み：品番ノードに付けるラベルの一覧（記号 → 付与するラベル）。プロジェクトごとに1件
export async function GET(request: NextRequest) {
  try {
    const projectId = new URL(request.url).searchParams.get("projectId")
    if (!projectId) return NextResponse.json({ error: "projectId が必要です" }, { status: 400 })
    const access = await checkProjectAccess(request, projectId)
    if ("error" in access) return access.error
    const container = await getContainer(TABLE_IMPORT_CONTAINER)
    const id = labelRulesDocId(projectId)
    const { resource } = await container.item(id, id).read<LabelRulesDoc>().catch(() => ({ resource: undefined }))
    return NextResponse.json({ rules: resource?.rules ?? [] })
  } catch (error) {
    console.error("GET /api/table-imports/label-rules:", error)
    return NextResponse.json({ error: "品番ノードに付けるラベルの一覧の取得に失敗しました" }, { status: 500 })
  }
}

export async function PUT(request: NextRequest) {
  try {
    const body = await request.json()
    if (!body.projectId) return NextResponse.json({ error: "projectId が必要です" }, { status: 400 })
    const access = await checkProjectAccess(request, body.projectId)
    if ("error" in access) return access.error
    const item: LabelRulesDoc = {
      id: labelRulesDocId(body.projectId),
      projectId: body.projectId,
      kind: "so-parts-label-rules",
      rules: cleanLabelRules(body.rules),
      updatedBy: getPrincipalName(request),
      updatedAt: new Date().toISOString(),
    }
    const container = await getContainer(TABLE_IMPORT_CONTAINER)
    await container.items.upsert(item)
    return NextResponse.json({ rules: item.rules })
  } catch (error) {
    console.error("PUT /api/table-imports/label-rules:", error)
    return NextResponse.json({ error: "品番ノードに付けるラベルの一覧の保存に失敗しました" }, { status: 500 })
  }
}
