// ノードの登録・名前の変更で使う重複の判定（DB に触るので画面からは読み込まない）。
//
// 同じラベル集合に、同じ名前のノードがあれば重複とする。名寄せで代表にまとめた別名（代表の aliases）と
// 同じ名前のときも重複とする（人が承認して代表にまとめた表記なので、新しいノードにはしない）。
// 名前は一字一句で比べる。長音・記号・大文字小文字の違いを同じとはみなさない。

import type { Container } from "@azure/cosmos"
import type { GraphNode } from "./graph-types"

export function sameLabelSet(a: string[] | undefined, b: string[] | undefined): boolean {
  const x = [...(a ?? [])].sort()
  const y = [...(b ?? [])].sort()
  return x.length === y.length && x.every((v, i) => v === y[i])
}

export async function findSameName(
  container: Container,
  projectId: string,
  name: string,
  labelIds: string[],
  excludeId?: string,
): Promise<{ node: GraphNode; error: string } | null> {
  const { resources } = await container.items
    .query<GraphNode>({
      query: "SELECT * FROM c WHERE c.projectId = @p AND (c.name = @n OR ARRAY_CONTAINS(c.aliases, @n))",
      parameters: [{ name: "@p", value: projectId }, { name: "@n", value: name }],
    })
    .fetchAll()
  const live = resources.filter((n) => n.id !== excludeId && n.status !== "merged" && sameLabelSet(n.labelIds, labelIds))
  const same = live.find((n) => n.name === name)
  if (same) return { node: same, error: `同じラベルの「${same.name}」が既に登録されています` }
  const alias = live.find((n) => (n.aliases ?? []).includes(name))
  if (alias) return { node: alias, error: `「${name}」は名寄せで「${alias.name}」にまとめられています` }
  return null
}
