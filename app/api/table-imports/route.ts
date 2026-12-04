import { NextRequest, NextResponse } from "next/server"
import { getContainer } from "@/lib/cosmos"
import { getPrincipalName } from "@/lib/auth"
import { checkProjectAccess } from "@/lib/project-access"
import { TABLE_IMPORT_CONTAINER } from "@/lib/table-import"
import { cleanModels, modelsDocId, type ModelsDoc } from "@/lib/so-parts-import"

// SO部品摘要表の取り込み：取り込む機種の一覧（管理表番号の先頭2文字 → 機種名）。プロジェクトごとに1件
export async function GET(request: NextRequest) {
  try {
    const projectId = new URL(request.url).searchParams.get("projectId")
    if (!projectId) return NextResponse.json({ error: "projectId が必要です" }, { status: 400 })
    const access = await checkProjectAccess(request, projectId)
    if ("error" in access) return access.error
    const container = await getContainer(TABLE_IMPORT_CONTAINER)
    const id = modelsDocId(projectId)
    const { resource } = await container.item(id, id).read<ModelsDoc>().catch(() => ({ resource: undefined }))
    return NextResponse.json({ models: resource?.models ?? [] })
  } catch (error) {
    console.error("GET /api/table-imports:", error)
    return NextResponse.json({ error: "機種の一覧の取得に失敗しました" }, { status: 500 })
  }
}

export async function PUT(request: NextRequest) {
  try {
    const body = await request.json()
    if (!body.projectId) return NextResponse.json({ error: "projectId が必要です" }, { status: 400 })
    const access = await checkProjectAccess(request, body.projectId)
    if ("error" in access) return access.error
    const item: ModelsDoc = {
      id: modelsDocId(body.projectId),
      projectId: body.projectId,
      kind: "so-parts-models",
      models: cleanModels(body.models),
      updatedBy: getPrincipalName(request),
      updatedAt: new Date().toISOString(),
    }
    const container = await getContainer(TABLE_IMPORT_CONTAINER)
    await container.items.upsert(item)
    return NextResponse.json({ models: item.models })
  } catch (error) {
    console.error("PUT /api/table-imports:", error)
    return NextResponse.json({ error: "機種の一覧の保存に失敗しました" }, { status: 500 })
  }
}
