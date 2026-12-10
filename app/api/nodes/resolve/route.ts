import { NextRequest, NextResponse } from "next/server"
import { getContainer } from "@/lib/cosmos"
import { getPrincipalName } from "@/lib/auth"
import { checkProjectAccess } from "@/lib/project-access"
import { widthFoldName } from "@/lib/normalize"
import { addSourceDocName } from "@/lib/node-sources"
import {
  CONTAINERS,
  type GraphNode,
  type NameResolutionMethod,
  type NodeNameResolution,
  type Relationship,
  type RelinkedRelationship,
} from "@/lib/graph-types"

const RESOLUTIONS = CONTAINERS.nodeNameResolutions

// 名寄せの「単一の出口」。すべての確定操作（人の承認結果）をここに集約する。
//   action=confirm : 未チェック → チェック済み（重複なし／別物として確定）。nodeIds[] を一括処理。
//   action=merge   : loserId を canonicalId に統合。loser は統合済みになり、辞書へ登録する。
//   action=swap    : 確定した後で代表を入れ替える。統合済みの aliasId を代表にし、今の代表 canonicalId をその別名にする。
//                    ラベル・プロパティ・出典・リレーションシップ・ほかの別名・確認の済／未は、そのまま新しい代表へ引き継ぐ（変わるのは代表の名前だけ）。
//   action=unmerge : 統合の取り消し。統合済みノードを未チェックへ戻し、統合で足した辞書エントリを消し、
//                    統合で代表へ付け替えたリレーションシップを元のノードへ戻す。
//
// 【原則】システムによる自動統合は一切しない。正規化で一致しても候補を出すだけで、
// 確定はここを通した人の承認に限る。統合は削除ではなく「代表＋別名」で残す。
export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const projectId: string | undefined = body.projectId
    if (!projectId) return NextResponse.json({ error: "projectId が必要です" }, { status: 400 })
    const access = await checkProjectAccess(request, projectId)
    if ("error" in access) return access.error

    const actor = getPrincipalName(request)
    const nowIso = new Date().toISOString()
    const nodes = await getContainer(CONTAINERS.nodes)
    const resolutions = await getContainer(RESOLUTIONS)

    const readNode = async (id: string): Promise<GraphNode | null> => {
      const { resource } = await nodes.item(id, id).read<GraphNode>()
      return resource ?? null
    }

    // --- confirm: 未チェック → チェック済み ---
    if (body.action === "confirm") {
      const ids: string[] = Array.isArray(body.nodeIds) ? body.nodeIds : []
      let confirmed = 0
      for (const id of ids) {
        const node = await readNode(id)
        if (!node || node.projectId !== projectId) continue
        if (node.status === "merged") continue
        await nodes.item(id, id).replace({
          ...node, status: "confirmed", updatedBy: actor, updatedAt: nowIso,
        })
        confirmed++
      }
      return NextResponse.json({ confirmed })
    }

    // --- merge: loser を canonical に統合 ---
    if (body.action === "merge") {
      const loserId: string = body.loserId
      const canonicalId: string = body.canonicalId
      const method: NameResolutionMethod = body.method ?? "manual"
      if (!loserId || !canonicalId || loserId === canonicalId) {
        return NextResponse.json({ error: "loserId と canonicalId（別々）が必要です" }, { status: 400 })
      }
      const loser = await readNode(loserId)
      const canonical = await readNode(canonicalId)
      if (!loser || !canonical) return NextResponse.json({ error: "対象が見つかりません" }, { status: 404 })
      if (loser.projectId !== projectId || canonical.projectId !== projectId) {
        return NextResponse.json({ error: "プロジェクトが一致しません" }, { status: 400 })
      }

      // loser が代表として持っていた別名ノード（グループごと統合するとき）。新しい代表に付け直す
      const { resources: loserChildren } = await nodes.items
        .query<GraphNode>({
          query: "SELECT * FROM c WHERE c.projectId = @p AND c.mergedInto = @l",
          parameters: [{ name: "@p", value: projectId }, { name: "@l", value: loserId }],
        })
        .fetchAll()
      const absorbed = new Set<string>()
      for (const c of loserChildren) {
        absorbed.add(c.name)
        for (const a of c.aliases ?? []) absorbed.add(a)
      }

      // 代表の別名に loser の名前とその別名を足す
      const aliasSet = new Set<string>(canonical.aliases ?? [])
      aliasSet.add(loser.name)
      for (const a of loser.aliases ?? []) aliasSet.add(a)

      // プロパティ値は自動では移さない。UI が人の選んだ結果を渡してきたときだけ差し替える。
      const canonicalProperties =
        body.canonicalProperties !== undefined ? body.canonicalProperties : canonical.properties

      // 出典は両方を合わせる（同じものを指している以上、どちらの文書にも出てきたことになるため）。
      // 統合を解除しても、代表に足した出典は外さない（どれが元々どちらの分だったか決められないため）
      let sourceDocNames = canonical.sourceDocNames ?? []
      for (const d of loser.sourceDocNames ?? []) sourceDocNames = addSourceDocName(sourceDocNames, d)

      // 統合は代表の名寄せチェックも済ませたことにする
      await nodes.item(canonicalId, canonicalId).replace({
        ...canonical,
        status: "confirmed",
        aliases: Array.from(aliasSet),
        properties: canonicalProperties,
        ...(sourceDocNames.length > 0 ? { sourceDocNames } : {}),
        updatedBy: actor,
        updatedAt: nowIso,
      })
      // 名寄せ辞書へ登録（loser の元表記）。loser がそれまでにまとめていた別名のエントリは、下で代表へ付け替える
      {
        const record: NodeNameResolution = {
          id: crypto.randomUUID(),
          projectId,
          // 辞書のスコープは代表のラベル集合に合わせる（先頭ラベル。無ければプロジェクト全体）
          labelId: (canonical.labelIds ?? [])[0] ?? null,
          alias: loser.name,
          normalizedAlias: widthFoldName(loser.name),
          canonicalNodeId: canonicalId,
          method,
          approvedBy: actor,
          approvedAt: nowIso,
        }
        await resolutions.items.create(record)
      }

      // loser を代表としていた既存の辞書エントリを canonical へ付け替える（統合を解除したら loser へ戻す）
      const { resources: pointingToLoser } = await resolutions.items
        .query<NodeNameResolution>({
          query: "SELECT * FROM c WHERE c.projectId = @p AND c.canonicalNodeId = @loser",
          parameters: [{ name: "@p", value: projectId }, { name: "@loser", value: loserId }],
        })
        .fetchAll()
      for (const r of pointingToLoser) {
        await resolutions.item(r.id, r.id).replace({ ...r, canonicalNodeId: canonicalId })
      }

      // loser が端になっていたリレーションシップを代表へ付け替える
      // （統合した以上、同じものを指しているため。スナップショットも更新する）
      const relContainer = await getContainer(CONTAINERS.relationships)
      const { resources: rels } = await relContainer.items
        .query<Relationship>({
          query:
            "SELECT * FROM c WHERE c.projectId = @p AND (c.startNodeId = @id OR c.endNodeId = @id)",
          parameters: [{ name: "@p", value: projectId }, { name: "@id", value: loserId }],
        })
        .fetchAll()
      // どのリレーションシップのどちらの端を付け替えたかを統合済みノードに残す（統合を解除したら元へ戻す）
      // loser の別名ノードから付け替えてきた分は、その別名ノードの記録に任せる（loser の分には入れない）
      const childRel = new Map<string, { start: boolean; end: boolean }>()
      for (const c of loserChildren) {
        for (const x of c.relinkedRelationships ?? []) {
          const prev = childRel.get(x.id) ?? { start: false, end: false }
          childRel.set(x.id, { start: prev.start || x.start, end: prev.end || x.end })
        }
      }
      const relinked: RelinkedRelationship[] = rels
        .map((r) => ({
          id: r.id,
          start: r.startNodeId === loserId && !childRel.get(r.id)?.start,
          end: r.endNodeId === loserId && !childRel.get(r.id)?.end,
        }))
        .filter((x) => x.start || x.end)
      for (const r of rels) {
        await relContainer.item(r.id, r.id).replace({
          ...r,
          startNodeId: r.startNodeId === loserId ? canonicalId : r.startNodeId,
          startNodeName: r.startNodeId === loserId ? canonical.name : r.startNodeName,
          startNodeLabelIds: r.startNodeId === loserId ? (canonical.labelIds ?? []) : r.startNodeLabelIds,
          endNodeId: r.endNodeId === loserId ? canonicalId : r.endNodeId,
          endNodeName: r.endNodeId === loserId ? canonical.name : r.endNodeName,
          endNodeLabelIds: r.endNodeId === loserId ? (canonical.labelIds ?? []) : r.endNodeLabelIds,
          updatedBy: actor,
          updatedAt: nowIso,
        })
      }

      for (const c of loserChildren) {
        await nodes.item(c.id, c.id).replace({ ...c, mergedInto: canonicalId, updatedBy: actor, updatedAt: nowIso })
      }
      await nodes.item(loserId, loserId).replace({
        ...loser,
        status: "merged",
        mergedInto: canonicalId,
        // loser の別名は、自分の分だけを残す（別名ノードは新しい代表に直接付くため。統合を解除したときに外すのはこの分だけ）
        aliases: (loser.aliases ?? []).filter((a) => !absorbed.has(a)),
        relinkedRelationships: relinked,
        updatedBy: actor,
        updatedAt: nowIso,
      })

      return NextResponse.json({ merged: loserId, canonical: canonicalId, relinked: rels.length })
    }

    // --- swap: 代表の入れ替え ---
    if (body.action === "swap") {
      const aliasId: string = body.aliasId
      const canonicalId: string = body.canonicalId
      if (!aliasId || !canonicalId || aliasId === canonicalId) {
        return NextResponse.json({ error: "aliasId と canonicalId（別々）が必要です" }, { status: 400 })
      }
      const alias = await readNode(aliasId)
      const canonical = await readNode(canonicalId)
      if (!alias || !canonical) return NextResponse.json({ error: "対象が見つかりません" }, { status: 404 })
      if (alias.projectId !== projectId || canonical.projectId !== projectId) {
        return NextResponse.json({ error: "プロジェクトが一致しません" }, { status: 400 })
      }
      if (alias.status !== "merged" || alias.mergedInto !== canonicalId) {
        return NextResponse.json({ error: "この代表に統合された別名ではありません" }, { status: 400 })
      }

      // 今の代表に統合されている別名ノード（入れ替えるもの以外は、新しい代表に付け直す）
      const { resources: children } = await nodes.items
        .query<GraphNode>({
          query: "SELECT * FROM c WHERE c.projectId = @p AND c.mergedInto = @c",
          parameters: [{ name: "@p", value: projectId }, { name: "@c", value: canonicalId }],
        })
        .fetchAll()

      // 今の代表が「自分の分」として持つ別名（統合で吸収した別名ノードの名前・別名を除いたもの）。
      // 入れ替えた後に今の代表の統合を解除したとき、新しい代表から外すのはこの分だけにするため
      const absorbed = new Set<string>()
      for (const c of children) {
        absorbed.add(c.name)
        for (const a of c.aliases ?? []) absorbed.add(a)
      }
      const ownAliases = (canonical.aliases ?? []).filter((a) => !absorbed.has(a))

      // リレーションシップ：今の代表に付いているものを、すべて新しい代表へ付け替える。
      // 別名ノードから付け替えてきた分を除いたものを、今の代表の分として記録する（統合を解除したら今の代表へ戻す）
      const relContainer = await getContainer(CONTAINERS.relationships)
      const { resources: rels } = await relContainer.items
        .query<Relationship>({
          query: "SELECT * FROM c WHERE c.projectId = @p AND (c.startNodeId = @id OR c.endNodeId = @id)",
          parameters: [{ name: "@p", value: projectId }, { name: "@id", value: canonicalId }],
        })
        .fetchAll()
      const childRel = new Map<string, { start: boolean; end: boolean }>()
      for (const c of children) {
        for (const x of c.relinkedRelationships ?? []) {
          const prev = childRel.get(x.id) ?? { start: false, end: false }
          childRel.set(x.id, { start: prev.start || x.start, end: prev.end || x.end })
        }
      }
      const canonicalRelinked: RelinkedRelationship[] = []
      for (const r of rels) {
        const c = childRel.get(r.id)
        const start = r.startNodeId === canonicalId && !c?.start
        const end = r.endNodeId === canonicalId && !c?.end
        if (start || end) canonicalRelinked.push({ id: r.id, start, end })
      }

      // 新しい代表：今の代表の中身をそのまま引き継ぎ、名前だけを別名ノードのものにする
      const newAliases = new Set<string>((canonical.aliases ?? []).filter((a) => a !== alias.name))
      newAliases.add(canonical.name)
      const newCanonical: GraphNode = {
        ...alias,
        labelIds: canonical.labelIds ?? [],
        properties: canonical.properties ?? {},
        ...(canonical.order !== undefined ? { order: canonical.order } : {}),
        status: canonical.status,
        aliases: Array.from(newAliases),
        mergedInto: null,
        relinkedRelationships: [],
        sourceDocNames: canonical.sourceDocNames ?? [],
        confirmations: canonical.confirmations ?? [],
        updatedBy: actor,
        updatedAt: nowIso,
      }
      await nodes.item(aliasId, aliasId).replace(newCanonical)
      await nodes.item(canonicalId, canonicalId).replace({
        ...canonical,
        status: "merged",
        mergedInto: aliasId,
        aliases: ownAliases,
        relinkedRelationships: canonicalRelinked,
        updatedBy: actor,
        updatedAt: nowIso,
      })
      for (const c of children) {
        if (c.id === aliasId) continue
        await nodes.item(c.id, c.id).replace({ ...c, mergedInto: aliasId, updatedBy: actor, updatedAt: nowIso })
      }

      for (const r of rels) {
        await relContainer.item(r.id, r.id).replace({
          ...r,
          startNodeId: r.startNodeId === canonicalId ? aliasId : r.startNodeId,
          startNodeName: r.startNodeId === canonicalId ? newCanonical.name : r.startNodeName,
          startNodeLabelIds: r.startNodeId === canonicalId ? newCanonical.labelIds : r.startNodeLabelIds,
          endNodeId: r.endNodeId === canonicalId ? aliasId : r.endNodeId,
          endNodeName: r.endNodeId === canonicalId ? newCanonical.name : r.endNodeName,
          endNodeLabelIds: r.endNodeId === canonicalId ? newCanonical.labelIds : r.endNodeLabelIds,
          updatedBy: actor,
          updatedAt: nowIso,
        })
      }

      // 名寄せ辞書：今の代表を指していたものは新しい代表へ。新しい代表の名前の行は、今の代表の名前の行に置き換える
      const { resources: entries } = await resolutions.items
        .query<NodeNameResolution>({
          query: "SELECT * FROM c WHERE c.projectId = @p AND c.canonicalNodeId = @c",
          parameters: [{ name: "@p", value: projectId }, { name: "@c", value: canonicalId }],
        })
        .fetchAll()
      let renamed = false
      for (const r of entries) {
        if (r.alias === alias.name && !renamed) {
          renamed = true
          await resolutions.item(r.id, r.id).replace({
            ...r, alias: canonical.name, normalizedAlias: widthFoldName(canonical.name), canonicalNodeId: aliasId,
            approvedBy: actor, approvedAt: nowIso,
          })
        } else if (r.alias === alias.name) {
          await resolutions.item(r.id, r.id).delete()
        } else {
          await resolutions.item(r.id, r.id).replace({ ...r, canonicalNodeId: aliasId })
        }
      }
      if (!renamed) {
        const record: NodeNameResolution = {
          id: crypto.randomUUID(),
          projectId,
          labelId: (newCanonical.labelIds ?? [])[0] ?? null,
          alias: canonical.name,
          normalizedAlias: widthFoldName(canonical.name),
          canonicalNodeId: aliasId,
          method: "manual",
          approvedBy: actor,
          approvedAt: nowIso,
        }
        await resolutions.items.create(record)
      }

      return NextResponse.json({ canonical: aliasId, merged: canonicalId, relinked: rels.length })
    }

    // --- unmerge: 統合の取り消し ---
    if (body.action === "unmerge") {
      const nodeId: string = body.nodeId
      const node = await readNode(nodeId)
      if (!node) return NextResponse.json({ error: "対象が見つかりません" }, { status: 404 })
      if (node.projectId !== projectId) {
        return NextResponse.json({ error: "プロジェクトが一致しません" }, { status: 400 })
      }
      if (node.status !== "merged") {
        return NextResponse.json({ error: "統合済みのノードではありません" }, { status: 400 })
      }
      const canonicalId = node.mergedInto ?? null

      const relinked = node.relinkedRelationships ?? []
      await nodes.item(nodeId, nodeId).replace({
        ...node, status: "provisional", mergedInto: null, relinkedRelationships: [], updatedBy: actor, updatedAt: nowIso,
      })

      if (canonicalId) {
        const canonical = await readNode(canonicalId)
        if (canonical) {
          const removeSet = new Set<string>([node.name, ...(node.aliases ?? [])])
          await nodes.item(canonicalId, canonicalId).replace({
            ...canonical,
            aliases: (canonical.aliases ?? []).filter((a) => !removeSet.has(a)),
            updatedBy: actor,
            updatedAt: nowIso,
          })
        }
        // 統合で足した辞書エントリ（このノードの名前）は消し、統合で代表へ付け替えたエントリ（このノードの別名）は戻す
        const { resources: entries } = await resolutions.items
          .query<NodeNameResolution>({
            query: "SELECT * FROM c WHERE c.projectId = @p AND c.canonicalNodeId = @canon",
            parameters: [{ name: "@p", value: projectId }, { name: "@canon", value: canonicalId }],
          })
          .fetchAll()
        const ownAliases = new Set(node.aliases ?? [])
        for (const r of entries) {
          if (r.alias === node.name) await resolutions.item(r.id, r.id).delete()
          else if (ownAliases.has(r.alias)) await resolutions.item(r.id, r.id).replace({ ...r, canonicalNodeId: nodeId })
        }

        // 統合で代表へ付け替えたリレーションシップを、このノードへ戻す（その後に別の端へ付け替えられたものは触らない）
        const relContainer = await getContainer(CONTAINERS.relationships)
        for (const x of relinked) {
          const { resource: r } = await relContainer.item(x.id, x.id).read<Relationship>()
          if (!r) continue
          const backStart = x.start && r.startNodeId === canonicalId
          const backEnd = x.end && r.endNodeId === canonicalId
          if (!backStart && !backEnd) continue
          await relContainer.item(r.id, r.id).replace({
            ...r,
            startNodeId: backStart ? nodeId : r.startNodeId,
            startNodeName: backStart ? node.name : r.startNodeName,
            startNodeLabelIds: backStart ? (node.labelIds ?? []) : r.startNodeLabelIds,
            endNodeId: backEnd ? nodeId : r.endNodeId,
            endNodeName: backEnd ? node.name : r.endNodeName,
            endNodeLabelIds: backEnd ? (node.labelIds ?? []) : r.endNodeLabelIds,
            updatedBy: actor,
            updatedAt: nowIso,
          })
        }
      }

      return NextResponse.json({ unmerged: nodeId, restored: relinked.length })
    }

    return NextResponse.json({ error: "不明な action です" }, { status: 400 })
  } catch (error) {
    console.error("POST /api/nodes/resolve:", error)
    return NextResponse.json({ error: "名寄せの確定に失敗しました" }, { status: 500 })
  }
}
