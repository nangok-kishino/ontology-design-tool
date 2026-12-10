import { NextRequest, NextResponse } from "next/server"
import { getContainer } from "@/lib/cosmos"
import { getPrincipalName } from "@/lib/auth"
import { checkProjectAccess } from "@/lib/project-access"
import { isHalfWidthCode, toHalfWidthCode, widthFoldName } from "@/lib/normalize"
import { retryThrottled, runWithConcurrency } from "@/lib/concurrency"
import {
  CONTAINERS,
  relTypeAllows,
  type GraphNode,
  type Label,
  type PropertyDef,
  type Relationship,
  type RelationshipType,
} from "@/lib/graph-types"
import { addSourceDocName, recordsSources } from "@/lib/node-sources"
import { recordingLabels } from "@/lib/node-sources-server"
import {
  TABLE_IMPORT_CONTAINER,
  TABLE_IMPORT_RECORD_CONTAINER,
  detailProperties,
  headerNodeName,
  recordId,
  sameProperties,
  type PlannedDetail,
  type PlannedHeader,
  type TableImportRecord,
  type TableImportSettingBody,
} from "@/lib/table-import"
import { cleanModels, labelMarkers, labelRulesDocId, partLabels, soPartsSetting, type LabelRulesDoc } from "@/lib/so-parts-import"
import { syncNodeCopies } from "@/lib/relationship-copies"

// SO部品摘要表の取り込みの登録。画面が取り込み案を小分けにして順に送ってくる。
//   check   … 登録の前に、ラベル・リレーションシップタイプ・プロパティ定義の有無と、既に登録済みのものを返す
//   schema  … 足りないプロパティ定義を作る
//   headers … 始点ノード（例：SO）を作る。同じ行から作ったものは「登録済み」として飛ばす
//   details … 終点ノード（例：品番）を作る。既にあれば、書き方の並びと展開の印だけを足す。
//             部品名から求めたラベル（品番ノードに付けるラベルの一覧）も付ける。既にあるノードには、足りないラベルだけを足す
//   links   … リレーションシップを作る。同じ組み合わせが既にあれば飛ばす
// 名前が同じものを同じものとして扱うのは、終点ノード（品目番号のように、名前で1つに決まるもの）だけ。
// 推測で同じものとみなすこと（正規化した名前での照合など）はしない。

type Schema = {
  labels: Label[]
  headerLabel?: Label
  detailLabel?: Label
  relType?: RelationshipType
  problems: string[]
  missingProps: { labelName: string; labelId: string; name: string; dataType: string }[]
}

async function loadSchema(projectId: string, s: TableImportSettingBody): Promise<Schema> {
  const [labelC, typeC, propC] = await Promise.all([
    getContainer(CONTAINERS.labels),
    getContainer(CONTAINERS.relationshipTypes),
    getContainer(CONTAINERS.propertyDefs),
  ])
  const p = [{ name: "@p", value: projectId }]
  const [{ resources: labels }, { resources: types }, { resources: props }] = await Promise.all([
    labelC.items.query<Label>({ query: "SELECT * FROM c WHERE c.projectId = @p", parameters: p }).fetchAll(),
    typeC.items.query<RelationshipType>({ query: "SELECT * FROM c WHERE c.projectId = @p", parameters: p }).fetchAll(),
    propC.items.query<PropertyDef>({ query: "SELECT * FROM c WHERE c.projectId = @p", parameters: p }).fetchAll(),
  ])
  const problems: string[] = []
  const headerLabel = labels.find((l) => l.name === s.header.labelName)
  const detailLabel = labels.find((l) => l.name === s.detail.labelName)
  const relType = types.find((t) => t.name === s.relTypeName)
  if (!headerLabel) problems.push(`ラベル「${s.header.labelName}」がありません。ラベルの画面で登録してください`)
  if (!detailLabel) problems.push(`ラベル「${s.detail.labelName}」がありません。ラベルの画面で登録してください`)
  if (!relType) problems.push(`リレーションシップタイプ「${s.relTypeName}」がありません。リレーションシップタイプの画面で登録してください`)
  else if (headerLabel && detailLabel && !relTypeAllows(relType, [headerLabel.id], [detailLabel.id])) {
    problems.push(`リレーションシップタイプ「${s.relTypeName}」に、「${headerLabel.name}」→「${detailLabel.name}」のラベルペアがありません`)
  }
  // プロパティ定義：ラベルのもの・プロジェクト共通のものに同名があればよい
  const missingProps: Schema["missingProps"] = []
  const want = (label: Label | undefined, list: { name: string; dataType: string }[]) => {
    if (!label) return
    for (const w of list) {
      const has = props.some(
        (d) => d.name === w.name && ((d.targetType === "label" && d.targetId === label.id) || d.targetType === "project"),
      )
      if (!has && !missingProps.some((m) => m.labelId === label.id && m.name === w.name)) {
        missingProps.push({ labelName: label.name, labelId: label.id, name: w.name, dataType: w.dataType })
      }
    }
  }
  want(headerLabel, s.header.properties.map((p) => ({ name: p.property, dataType: p.dataType })))
  want(detailLabel, [
    ...s.detail.properties.map((p) => ({ name: p.property, dataType: p.dataType })),
    ...(s.detail.expansion ? [{ name: s.detail.expansion.property, dataType: "真偽値" }] : []),
  ])
  return { labels, headerLabel, detailLabel, relType, problems, missingProps }
}

async function labelNodes(projectId: string, labelId: string) {
  const container = await getContainer(CONTAINERS.nodes)
  const { resources } = await container.items
    .query<Pick<GraphNode, "id" | "name" | "labelIds" | "properties" | "status">>({
      query: "SELECT c.id, c.name, c.labelIds, c.properties, c.status FROM c WHERE c.projectId = @p AND ARRAY_CONTAINS(c.labelIds, @l)",
      parameters: [{ name: "@p", value: projectId }, { name: "@l", value: labelId }],
    })
    .fetchAll()
  return resources.filter((n) => n.status !== "merged")
}

function newNode(projectId: string, name: string, labelId: string, properties: Record<string, string>, actor: string, sourceDocNames: string[]): GraphNode {
  const now = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    projectId,
    name,
    labelIds: [labelId],
    properties,
    ...(sourceDocNames.length > 0 ? { sourceDocNames } : {}),
    status: "provisional",
    normalizedName: widthFoldName(name),
    registeredBy: actor,
    registeredAt: now,
    updatedBy: actor,
    updatedAt: now,
  }
}

export async function POST(request: NextRequest) {
  // 失敗の文言を操作に合わせるため、try の外で持つ（check は抽出、ほかは登録）
  let action = ""
  try {
    const body = await request.json()
    const projectId: string = body.projectId
    if (!projectId) return NextResponse.json({ error: "projectId が必要です" }, { status: 400 })
    const access = await checkProjectAccess(request, projectId)
    if ("error" in access) return access.error
    // 読み方は SO部品摘要表の決まりで固定。画面から受け取るのは機種の一覧だけ
    const setting = soPartsSetting(cleanModels(body.models))
    const actor = getPrincipalName(request)
    const schema = await loadSchema(projectId, setting)
    action = typeof body.action === "string" ? body.action : ""

    if (action === "check") {
      const recC = await getContainer(TABLE_IMPORT_RECORD_CONTAINER)
      const { resources: records } = await recC.items
        .query<Pick<TableImportRecord, "recordKey" | "nodeId">>({
          query: "SELECT c.recordKey, c.nodeId FROM c WHERE c.projectId = @p",
          parameters: [{ name: "@p", value: projectId }],
        })
        .fetchAll()
      const headers = schema.headerLabel ? await labelNodes(projectId, schema.headerLabel.id) : []
      const details = schema.detailLabel ? await labelNodes(projectId, schema.detailLabel.id) : []
      const headerIds = new Set(headers.map((n) => n.id))
      // ノードに出典を足すかどうか（ラベルの「出典を記録する」がオンのノードだけ）。画面の表示に使う
      const recLabels = await recordingLabels(projectId)
      return NextResponse.json({
        problems: schema.problems,
        missingProps: schema.missingProps,
        headerNames: headers.map((n) => n.name),
        headerNodes: headers.map((n) => ({ id: n.id, name: n.name, recordSources: recordsSources(n, recLabels) })),
        // 記録が残っていても、ノードが消されていれば登録済みとはみなさない
        records: records.filter((r) => headerIds.has(r.nodeId)),
        details: details.map((n) => ({ id: n.id, name: n.name, labelIds: n.labelIds ?? [], properties: n.properties ?? {}, recordSources: recordsSources(n, recLabels) })),
        // 始点・終点のラベルの、ノード名の制約（半角の英数字・記号だけ）。画面はこれに従って名前を直して見せる
        codeName: { header: !!schema.headerLabel?.codeName, detail: !!schema.detailLabel?.codeName },
        // 始点・終点のラベルの「出典を記録する」。新しく作るノードに出典を足すかどうか
        recordSources: { header: !!schema.headerLabel?.recordSources, detail: !!schema.detailLabel?.recordSources },
      })
    }

    if (schema.problems.length > 0) return NextResponse.json({ error: schema.problems.join("\n") }, { status: 400 })
    const headerLabel = schema.headerLabel!
    const detailLabel = schema.detailLabel!
    const relType = schema.relType!

    if (action === "schema") {
      const propC = await getContainer(CONTAINERS.propertyDefs)
      const now = new Date().toISOString()
      for (const m of schema.missingProps) {
        const item: PropertyDef = {
          id: crypto.randomUUID(),
          projectId,
          name: m.name,
          description: "",
          dataType: m.dataType,
          required: "任意",
          targetType: "label",
          targetId: m.labelId,
          createdAt: now,
          updatedAt: now,
        }
        await retryThrottled(() => propC.items.create(item))
      }
      return NextResponse.json({ created: schema.missingProps.length })
    }

    // 出典：リレーションシップには必ずエクセルのファイル名を入れる。ノードに足すのは、ラベルの「出典を記録する」が
    // オンのノードだけ（作るノード・つなぐ今あるノードとも）。足すだけで、今ある出典は消さない

    if (action === "headers") {
      const items: (PlannedHeader & { reuseNodeId?: string })[] = Array.isArray(body.items) ? body.items : []
      // 始点のラベルにノード名の制約が入っていれば、名前の全角を半角に直し空白を除く。それでも合わなければ登録しない
      if (headerLabel.codeName) {
        for (const h of items) h.baseName = toHalfWidthCode(h.baseName)
        const badHeader = items.find((h) => !isHalfWidthCode(h.baseName ?? ""))
        if (badHeader) return NextResponse.json({ error: `ラベル「${headerLabel.name}」のノード名は半角の英数字・記号だけです。「${badHeader.baseName}」は登録できません` }, { status: 400 })
      }
      const [nodeC, recC] = await Promise.all([getContainer(CONTAINERS.nodes), getContainer(TABLE_IMPORT_RECORD_CONTAINER)])
      const recLabels = await recordingLabels(projectId)
      const existing = await labelNodes(projectId, headerLabel.id)
      const existingIds = new Set(existing.map((n) => n.id))
      const taken = new Set(existing.map((n) => n.name))
      const results: { recordKey: string; nodeId: string; name: string; created: boolean; reused?: boolean }[] = []
      // 名前の重なりを見ながら決めるので、1件ずつ順に作る
      for (const h of items) {
        const rid = await recordId(projectId, h.recordKey)
        // 記録がないとき（404）だけ未登録とみなす。ほかの失敗で未登録とみなすと、同じノードを二重に登録してしまう
        const { resource: rec } = await retryThrottled(() => recC.item(rid, rid).read<TableImportRecord>()).catch((e: { code?: number }) => {
          if (e?.code === 404) return { resource: undefined }
          throw e
        })
        if (rec && existingIds.has(rec.nodeId)) {
          results.push({ recordKey: h.recordKey, nodeId: rec.nodeId, name: "", created: false })
          continue
        }
        // 新しく作らない（画面で選んだもの）：同じ名前の今あるノードにつなぐ。そのノードのプロパティは変えない
        if (h.reuseNodeId && existingIds.has(h.reuseNodeId)) {
          const { resource: node } = await retryThrottled(() => nodeC.item(h.reuseNodeId!, h.reuseNodeId!).read<GraphNode>())
          if (node && recordsSources(node, recLabels)) {
            const next = addSourceDocName(node.sourceDocNames, h.file)
            if (next.length !== (node.sourceDocNames ?? []).length) await retryThrottled(() => nodeC.item(node.id, node.id).replace<GraphNode>({ ...node, sourceDocNames: next }))
          }
          const record: TableImportRecord = { id: rid, projectId, recordKey: h.recordKey, nodeId: h.reuseNodeId, createdAt: new Date().toISOString() }
          await retryThrottled(() => recC.items.upsert(record))
          results.push({ recordKey: h.recordKey, nodeId: h.reuseNodeId, name: "", created: false, reused: true })
          continue
        }
        const name = headerNodeName(h.baseName, h.suffixValue, (n) => taken.has(n), !!headerLabel.codeName)
        const node = newNode(projectId, name, headerLabel.id, h.properties ?? {}, actor, headerLabel.recordSources ? addSourceDocName([], h.file) : [])
        await retryThrottled(() => nodeC.items.create(node))
        taken.add(name)
        existingIds.add(node.id)
        const record: TableImportRecord = { id: rid, projectId, recordKey: h.recordKey, nodeId: node.id, createdAt: node.registeredAt }
        await retryThrottled(() => recC.items.upsert(record))
        results.push({ recordKey: h.recordKey, nodeId: node.id, name, created: true })
      }
      return NextResponse.json({ results })
    }

    if (action === "details") {
      const items: Pick<PlannedDetail, "name" | "variants" | "expanded">[] = Array.isArray(body.items) ? body.items : []
      // 終点のラベルにノード名の制約が入っていれば、名前の全角を半角に直し空白を除く。それでも合わなければ登録しない
      if (detailLabel.codeName) {
        for (const d of items) d.name = toHalfWidthCode(d.name)
        const badDetail = items.find((d) => !isHalfWidthCode(d.name ?? ""))
        if (badDetail) return NextResponse.json({ error: `ラベル「${detailLabel.name}」のノード名は半角の英数字・記号だけです。「${badDetail.name}」は登録できません` }, { status: 400 })
      }
      const nodeC = await getContainer(CONTAINERS.nodes)
      // 品番ノードに付けるラベル：保存してある一覧と、取り込む機種の「ラベル付与の識別テキスト」から、部品名で決める。
      // プロジェクトにないラベル（一覧に残っていても消されたもの）は付けない
      const ruleId = labelRulesDocId(projectId)
      const { resource: ruleDoc } = await (await getContainer(TABLE_IMPORT_CONTAINER)).item(ruleId, ruleId).read<LabelRulesDoc>()
        .catch(() => ({ resource: undefined }))
      const validLabelIds = new Set(schema.labels.map((l) => l.id))
      const markers = labelMarkers(cleanModels(body.models))
      const partProp = setting.detail.properties.find((p) => p.source.kind === "column" && p.source.column === "品目名")?.property ?? "部品名"
      const labelsFor = (props: Record<string, string>) =>
        partLabels(props[partProp] ?? "", markers, ruleDoc?.rules ?? []).labelIds.filter((id) => validLabelIds.has(id))
      // 既にある終点ノードとは名前の一致で突き合わせる。一致したら、そのノードに部品名を「／」で追記する
      const names = [...new Set(items.map((d) => d.name))]
      const { resources: found } = await nodeC.items
        .query<GraphNode>({
          query:
            "SELECT * FROM c WHERE c.projectId = @p AND ARRAY_CONTAINS(c.labelIds, @l) AND ARRAY_CONTAINS(@names, c.name)",
          parameters: [{ name: "@p", value: projectId }, { name: "@l", value: detailLabel.id }, { name: "@names", value: names }],
        })
        .fetchAll()
      const byName = new Map(found.filter((n) => n.status !== "merged").map((n) => [n.name, n]))
      const results: { name: string; nodeId: string; status: "created" | "updated" | "unchanged" }[] = []
      const now = new Date().toISOString()
      // 同じ品目番号が重ねて送られてきても、1 回だけ登録する
      const unique = [...new Map(items.map((d) => [d.name, d])).values()]
      await runWithConcurrency(
        unique.map((d) => async () => {
          const node = byName.get(d.name)
          if (node) {
            const props = detailProperties(d, setting.detail, node.properties)
            // 付いているラベルは外さず、足りないラベルだけを足す
            const addLabels = labelsFor(props).filter((id) => !(node.labelIds ?? []).includes(id))
            if (sameProperties(node.properties, props) && addLabels.length === 0) {
              results.push({ name: d.name, nodeId: node.id, status: "unchanged" })
              return
            }
            const next: GraphNode = { ...node, labelIds: [...(node.labelIds ?? []), ...addLabels], properties: props, updatedBy: actor, updatedAt: now }
            await retryThrottled(() => nodeC.item(node.id, node.id).replace<GraphNode>(next))
            // ラベルを足したら、リレーションシップに持たせているラベルの写しも合わせる
            if (addLabels.length > 0) await retryThrottled(() => syncNodeCopies(next))
            results.push({ name: d.name, nodeId: node.id, status: "updated" })
            return
          }
          const props = detailProperties(d, setting.detail)
          const created = newNode(projectId, d.name, detailLabel.id, props, actor, [])
          created.labelIds = [detailLabel.id, ...labelsFor(props).filter((id) => id !== detailLabel.id)]
          await retryThrottled(() => nodeC.items.create(created))
          results.push({ name: d.name, nodeId: created.id, status: "created" })
        }),
        8,
      )
      return NextResponse.json({ results })
    }

    if (action === "links") {
      const items: { startNodeId: string; endNodeId: string; sourceDocName: string }[] = Array.isArray(body.items) ? body.items : []
      const [nodeC, relC] = await Promise.all([getContainer(CONTAINERS.nodes), getContainer(CONTAINERS.relationships)])
      const recLabels = await recordingLabels(projectId)
      const ids = [...new Set(items.flatMap((x) => [x.startNodeId, x.endNodeId]))]
      const { resources: nodes } = await nodeC.items
        .query<GraphNode>({
          query: "SELECT * FROM c WHERE c.projectId = @p AND ARRAY_CONTAINS(@ids, c.id)",
          parameters: [{ name: "@p", value: projectId }, { name: "@ids", value: ids }],
        })
        .fetchAll()
      const nodeById = new Map(nodes.map((n) => [n.id, n]))
      const starts = [...new Set(items.map((x) => x.startNodeId))]
      const { resources: existing } = await relC.items
        .query<Pick<Relationship, "startNodeId" | "endNodeId">>({
          query:
            "SELECT c.startNodeId, c.endNodeId FROM c WHERE c.projectId = @p AND c.relTypeId = @t AND ARRAY_CONTAINS(@s, c.startNodeId)",
          parameters: [{ name: "@p", value: projectId }, { name: "@t", value: relType.id }, { name: "@s", value: starts }],
        })
        .fetchAll()
      const seen = new Set(existing.map((r) => `${r.startNodeId}|${r.endNodeId}`))
      let created = 0
      let skipped = 0
      const now = new Date().toISOString()
      const jobs: (() => Promise<void>)[] = []
      // 出典を足すノード（リレーションシップが既にあって作らなかったものも含め、この表に出てきたノードのうち、
      // ラベルの「出典を記録する」がオンのもの）
      const docsByNode = new Map<string, string[]>()
      for (const x of items) {
        const key = `${x.startNodeId}|${x.endNodeId}`
        const start = nodeById.get(x.startNodeId)
        const end = nodeById.get(x.endNodeId)
        if (!start || !end || !(x.sourceDocName ?? "").trim()) { skipped++; continue }
        for (const n of [start, end]) {
          if (recordsSources(n, recLabels)) docsByNode.set(n.id, [...(docsByNode.get(n.id) ?? []), x.sourceDocName.trim()])
        }
        if (seen.has(key)) { skipped++; continue }
        seen.add(key)
        const item: Relationship = {
          id: crypto.randomUUID(),
          projectId,
          startNodeId: start.id,
          relTypeId: relType.id,
          endNodeId: end.id,
          startNodeName: start.name,
          startNodeLabelIds: start.labelIds ?? [],
          relTypeName: relType.name,
          endNodeName: end.name,
          endNodeLabelIds: end.labelIds ?? [],
          conditionSets: [],
          sourceDocName: x.sourceDocName.trim(),
          approvedBy: actor,
          approvedAt: now,
          createdBy: actor,
          createdAt: now,
          updatedBy: actor,
          updatedAt: now,
        }
        jobs.push(async () => { await retryThrottled(() => relC.items.create(item)); created++ })
      }
      for (const [id, docs] of docsByNode) {
        const node = nodeById.get(id)!
        let next = node.sourceDocNames ?? []
        for (const d of docs) next = addSourceDocName(next, d)
        if (next.length === (node.sourceDocNames ?? []).length) continue
        // 人の編集ではないので、更新者は動かさない
        jobs.push(async () => { await retryThrottled(() => nodeC.item(id, id).replace<GraphNode>({ ...node, sourceDocNames: next })) })
      }
      await runWithConcurrency(jobs, 8)
      return NextResponse.json({ created, skipped })
    }

    return NextResponse.json({ error: "action が不正です" }, { status: 400 })
  } catch (error) {
    console.error("POST /api/table-imports/apply:", error)
    return NextResponse.json({ error: action === "check" ? "SO部品摘要表の抽出に失敗しました" : "SO部品摘要表の登録に失敗しました" }, { status: 500 })
  }
}
