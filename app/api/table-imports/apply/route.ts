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
import {
  SPEC_LABEL_NAME,
  SPEC_REL_TYPE_NAME,
  matchSpecs,
  needsLlm,
  specKey,
  specNodeIndex,
  stripSpecSuffix,
  type SpecNode,
  type SpecRead,
  type SpecTextResult,
} from "@/lib/so-spec-import"
import { readSpecsByLlm } from "@/lib/so-spec-llm"
import type { NodeNameResolution } from "@/lib/graph-types"

// SO仕様の読み取り（LLM）に時間がかかるため
export const maxDuration = 300

// SO部品摘要表の取り込みの登録。画面が取り込み案を小分けにして順に送ってくる。
//   check   … 登録の前に、ラベル・リレーションシップタイプ・プロパティ定義の有無と、既に登録済みのものを返す
//   schema  … 足りないプロパティ定義を作る
//   headers … 始点ノード（例：SO）を作る。同じ行から作ったものは「登録済み」として飛ばす
//   details … 終点ノード（例：品番）を作る。既にあれば、書き方の並びと展開の印だけを足す。
//             部品名から求めたラベル（品番ノードに付けるラベルの一覧）も付ける。既にあるノードには、足りないラベルだけを足す
//   links   … リレーションシップを作る。同じ組み合わせが既にあれば飛ばす（kind が "spec" なら「AはBを仕様に持つ」）
//   specRead  … SO の品目名から SO仕様を読み取る（照らし合わせ → 残りを LLM）。DB には書かない
//   specNodes … SO仕様ノードを作る。同じ名前・別名のノードが既にあれば、それを使う。名前を直した行の元の言葉は別名に入れる
// 名前が同じものを同じものとして扱うのは、終点ノード（品目番号のように、名前で1つに決まるもの）だけ。
// 推測で同じものとみなすこと（正規化した名前での照合など）はしない。

type Schema = {
  labels: Label[]
  headerLabel?: Label
  detailLabel?: Label
  relType?: RelationshipType
  problems: string[]
  missingProps: { labelName: string; labelId: string; name: string; dataType: string }[]
  // SO仕様（ラベル・リレーションシップタイプ）。揃っていなければ specProblems に理由を入れる（SO・品番の登録は止めない）
  specLabel?: Label
  specRelType?: RelationshipType
  specProblems: string[]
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
  const specLabel = labels.find((l) => l.name === SPEC_LABEL_NAME)
  const specRelType = types.find((t) => t.name === SPEC_REL_TYPE_NAME)
  const specProblems: string[] = []
  if (!specLabel) specProblems.push(`ラベル「${SPEC_LABEL_NAME}」がありません。ラベルの画面で登録してください`)
  if (!specRelType) specProblems.push(`リレーションシップタイプ「${SPEC_REL_TYPE_NAME}」がありません。リレーションシップタイプの画面で登録してください`)
  else if (headerLabel && specLabel && !relTypeAllows(specRelType, [headerLabel.id], [specLabel.id])) {
    specProblems.push(`リレーションシップタイプ「${SPEC_REL_TYPE_NAME}」に、「${headerLabel.name}」→「${specLabel.name}」のラベルペアがありません`)
  }
  return { labels, headerLabel, detailLabel, relType, problems, missingProps, specLabel, specRelType, specProblems }
}

async function specNodes(projectId: string, labelId: string): Promise<(SpecNode & { labelIds: string[] })[]> {
  const container = await getContainer(CONTAINERS.nodes)
  const { resources } = await container.items
    .query<Pick<GraphNode, "id" | "name" | "aliases" | "labelIds" | "status">>({
      query: "SELECT c.id, c.name, c.aliases, c.labelIds, c.status FROM c WHERE c.projectId = @p AND ARRAY_CONTAINS(c.labelIds, @l)",
      parameters: [{ name: "@p", value: projectId }, { name: "@l", value: labelId }],
    })
    .fetchAll()
  return resources.filter((n) => n.status !== "merged").map((n) => ({ id: n.id, name: n.name, aliases: n.aliases ?? [], labelIds: n.labelIds ?? [] }))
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
      // SO仕様：登録済みのノード（名前・別名）と、登録済みの「AはBを仕様に持つ」
      const spec = { problems: schema.specProblems, nodes: [] as SpecNode[], links: [] as { startNodeId: string; endNodeId: string }[] }
      if (schema.specProblems.length === 0) {
        spec.nodes = (await specNodes(projectId, schema.specLabel!.id)).map(({ id, name, aliases }) => ({ id, name, aliases }))
        const relC = await getContainer(CONTAINERS.relationships)
        const { resources: rels } = await relC.items
          .query<{ startNodeId: string; endNodeId: string }>({
            query: "SELECT c.startNodeId, c.endNodeId FROM c WHERE c.projectId = @p AND c.relTypeId = @t",
            parameters: [{ name: "@p", value: projectId }, { name: "@t", value: schema.specRelType!.id }],
          })
          .fetchAll()
        spec.links = rels
      }
      // 登録済みの「AはBを構成部品に持つ」。画面は、登録済みのものを出さず、数えない
      let partLinks: { startNodeId: string; endNodeId: string }[] = []
      if (schema.relType) {
        const relC = await getContainer(CONTAINERS.relationships)
        const { resources } = await relC.items
          .query<{ startNodeId: string; endNodeId: string }>({
            query: "SELECT c.startNodeId, c.endNodeId FROM c WHERE c.projectId = @p AND c.relTypeId = @t",
            parameters: [{ name: "@p", value: projectId }, { name: "@t", value: schema.relType.id }],
          })
          .fetchAll()
        partLinks = resources
      }
      return NextResponse.json({
        spec,
        partLinks,
        problems: schema.problems,
        missingProps: schema.missingProps,
        headerNames: headers.map((n) => n.name),
        // properties：同じ管理表番号・工事名・発行日の SO があるかを画面で見分けるのに使う
        headerNodes: headers.map((n) => ({ id: n.id, name: n.name, properties: n.properties ?? {}, recordSources: recordsSources(n, recLabels) })),
        // 記録が残っていても、ノードが消されていれば登録済みとはみなさない
        records: records.filter((r) => headerIds.has(r.nodeId)),
        details: details.map((n) => ({ id: n.id, name: n.name, labelIds: n.labelIds ?? [], properties: n.properties ?? {}, recordSources: recordsSources(n, recLabels) })),
        // 始点・終点のラベルの、ノード名の制約（半角の英数字・記号だけ）。画面はこれに従って名前を直して見せる
        codeName: { header: !!schema.headerLabel?.codeName, detail: !!schema.detailLabel?.codeName },
        // 始点・終点のラベルの「出典を記録する」。新しく作るノードに出典を足すかどうか
        recordSources: { header: !!schema.headerLabel?.recordSources, detail: !!schema.detailLabel?.recordSources },
      })
    }

    if (action === "specRead") {
      if (schema.specProblems.length > 0) return NextResponse.json({ error: schema.specProblems.join("\n") }, { status: 400 })
      const texts: string[] = (Array.isArray(body.texts) ? body.texts : []).filter((t: unknown): t is string => typeof t === "string" && !!t.trim()).slice(0, 100)
      const nodes = await specNodes(projectId, schema.specLabel!.id)
      const index = specNodeIndex(nodes)
      const modelWords = cleanModels(body.models).flatMap((m) => [m.model, ...m.aliases.split("／")])
      // 1) 照らし合わせ
      const matched = texts.map((text) => ({ text, ...matchSpecs(text, nodes) }))
      // 2) 残りに SO仕様になりうる文字があるものだけ、LLM で読む
      const toLlm = matched.filter((m) => needsLlm(m.rest, modelWords))
      const examples = [...new Set(nodes.flatMap((n) => [n.name, ...n.aliases]))].slice(0, 300)
      const llm = await readSpecsByLlm(toLlm.map((m) => ({ text: m.text, known: m.reads.map((r) => r.word) })), examples)
      const llmByText = new Map(toLlm.map((m, i) => [m.text, llm[i]]))
      const results: SpecTextResult[] = matched.map((m) => {
        const reads: SpecRead[] = [...m.reads]
        const got = llmByText.get(m.text)
        for (const w of got?.words ?? []) {
          // LLM が読んだ言葉も、登録済みの名前・別名と同じならそのノードの名前にする
          const hit = index.get(specKey(stripSpecSuffix(w)))
          // 新しい名前は、半角カナを全角に・全角の英数字を半角に揃える（書き方の違いだけを揃える。言い換えはしない）
          const name = hit ? hit.node.name : widthFoldName(stripSpecSuffix(w)).trim()
          if (!reads.some((r) => specKey(r.name) === specKey(name))) reads.push({ word: w, name, method: "llm" })
        }
        return { text: m.text, reads, rejected: got?.rejected ?? [] }
      })
      return NextResponse.json({ results })
    }

    if (action === "specNodes") {
      if (schema.specProblems.length > 0) return NextResponse.json({ error: schema.specProblems.join("\n") }, { status: 400 })
      const specLabel = schema.specLabel!
      const items: { key: string; name: string; aliases: string[] }[] = Array.isArray(body.items) ? body.items : []
      const [nodeC, resC] = await Promise.all([getContainer(CONTAINERS.nodes), getContainer(CONTAINERS.nodeNameResolutions)])
      const nodes = await specNodes(projectId, specLabel.id)
      // 名前・別名 → ノード（作ったもの・別名を足したものも、その場で反映する）
      const index = new Map<string, string>()
      const byId = new Map<string, SpecNode & { labelIds: string[] }>()
      const put = (n: SpecNode & { labelIds: string[] }) => {
        byId.set(n.id, n)
        for (const k of [n.name, ...n.aliases].map(specKey)) if (k && !index.has(k)) index.set(k, n.id)
      }
      nodes.forEach(put)
      const results: { key: string; nodeId: string; created: boolean; addedAliases: number }[] = []
      const now = new Date().toISOString()
      // 名前の重なりを見ながら決めるので、1件ずつ順に作る
      for (const item of items) {
        const name = widthFoldName(item.name ?? "").trim()
        if (!name) continue
        let nodeId = index.get(specKey(name))
        let created = false
        if (!nodeId) {
          const node = newNode(projectId, name, specLabel.id, {}, actor, [])
          await retryThrottled(() => nodeC.items.create(node))
          put({ id: node.id, name: node.name, aliases: [], labelIds: node.labelIds })
          nodeId = node.id
          created = true
        }
        const target = byId.get(nodeId)!
        // 名前を直した行の元の言葉を、別名に入れる。ほかの SO仕様ノードの名前・別名になっているものは入れない
        const add = [...new Set((Array.isArray(item.aliases) ? item.aliases : []).map((a) => (a ?? "").trim()).filter(Boolean))]
          .filter((a) => {
            const k = specKey(a)
            const owner = index.get(k)
            return k !== specKey(target.name) && !target.aliases.some((x) => specKey(x) === k) && (!owner || owner === nodeId)
          })
        if (add.length > 0) {
          const { resource: node } = await retryThrottled(() => nodeC.item(nodeId!, nodeId!).read<GraphNode>())
          if (node) {
            const aliases = [...(node.aliases ?? []), ...add]
            await retryThrottled(() => nodeC.item(node.id, node.id).replace<GraphNode>({ ...node, aliases, updatedBy: actor, updatedAt: now }))
            put({ ...target, aliases })
            // 名寄せの記録（名寄せ画面で統合したときと同じく、登録した人・日時を残す）
            for (const alias of add) {
              const record: NodeNameResolution = {
                id: crypto.randomUUID(),
                projectId,
                labelId: specLabel.id,
                alias,
                normalizedAlias: widthFoldName(alias),
                canonicalNodeId: node.id,
                method: "manual",
                approvedBy: actor,
                approvedAt: now,
              }
              await retryThrottled(() => resC.items.create(record))
            }
          }
        }
        results.push({ key: item.key, nodeId, created, addedAliases: add.length })
      }
      return NextResponse.json({ results })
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
      // kind が "spec" なら「AはBを仕様に持つ」（SO → SO仕様）
      const spec = body.kind === "spec"
      if (spec && schema.specProblems.length > 0) return NextResponse.json({ error: schema.specProblems.join("\n") }, { status: 400 })
      const linkType = spec ? schema.specRelType! : relType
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
          parameters: [{ name: "@p", value: projectId }, { name: "@t", value: linkType.id }, { name: "@s", value: starts }],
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
          relTypeId: linkType.id,
          endNodeId: end.id,
          startNodeName: start.name,
          startNodeLabelIds: start.labelIds ?? [],
          relTypeName: linkType.name,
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
    const message = action === "check" ? "SO部品摘要表の抽出に失敗しました"
      : action === "specRead" ? "SO仕様の読み取りに失敗しました"
      : "SO部品摘要表の登録に失敗しました"
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
