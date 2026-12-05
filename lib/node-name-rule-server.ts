// ノード名の制約（Label.codeName）をサーバで当てはめるための読み出し（DB に触るので画面からは読み込まない）。

import { getContainer } from "./cosmos"
import { CONTAINERS, type Label } from "./graph-types"

export async function codeNameLabels(projectId: string): Promise<Pick<Label, "id" | "name" | "codeName">[]> {
  const container = await getContainer(CONTAINERS.labels)
  const { resources } = await container.items
    .query<Pick<Label, "id" | "name" | "codeName">>({
      query: "SELECT c.id, c.name, c.codeName FROM c WHERE c.projectId = @p AND c.codeName = true",
      parameters: [{ name: "@p", value: projectId }],
    })
    .fetchAll()
  return resources
}
