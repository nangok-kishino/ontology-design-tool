// 予約ラベル「カテゴリ」（docs/graph-model.md §4）をプロジェクトに用意する（DB に触るので画面からは読み込まない）。
// プロジェクトを作ったときに必ず用意する。改名・削除はさせない（app/api/labels 側で止めている）。
// id は移行スクリプト（scripts/migrate-to-graph-model.mjs）と同じ決まりにして、プロジェクトに1つだけにする。

import { getContainer } from "./cosmos"
import { CATEGORY_LABEL_NAME, CONTAINERS, type Label } from "./graph-types"

export const categoryLabelId = (projectId: string) => `syslabel-category-${projectId}`

export async function ensureCategoryLabel(projectId: string, actor?: string): Promise<void> {
  const container = await getContainer(CONTAINERS.labels)
  const now = new Date().toISOString()
  const label: Label = {
    id: categoryLabelId(projectId),
    projectId,
    name: CATEGORY_LABEL_NAME,
    description: "カテゴリそのものを表すノードに付ける予約ラベル。個体と区別するために使う。",
    system: "category",
    ...(actor ? { createdBy: actor, updatedBy: actor } : {}),
    createdAt: now,
    updatedAt: now,
  }
  const { resources } = await container.items
    .query<Pick<Label, "id">>({
      query: "SELECT c.id FROM c WHERE c.projectId = @p AND c.system = 'category'",
      parameters: [{ name: "@p", value: projectId }],
    })
    .fetchAll()
  if (resources.length > 0) return
  await container.items.create(label)
}
