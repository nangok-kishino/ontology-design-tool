// 登録済みの品番ノード・SO ノードの名前（品目番号・管理表番号）を、番号のルールに合わせて直す。
//
//   npx tsx scripts/fix-part-codes.mts <.envファイル> <プロジェクト名> <実行者>                          # 下見（書き込みなし）
//   npx tsx scripts/fix-part-codes.mts <.envファイル> <プロジェクト名> <実行者> --write <書き出し先.json>  # 実行
//
// 【番号のルール】品目番号と管理表番号は、半角の英数字・記号だけで構成する（lib/normalize.ts の toHalfWidthCode / isHalfWidthCode）。
//
// 【手順】
//   1. 全角を半角に直し、空白を除き、英字の小文字を大文字に直す。リレーションシップはそのまま引き継ぐ（リレーションシップに持たせた名前の写しも直す）。
//   2. 品番：直した結果、同じ品目番号のノードが複数になる場合は1件に残す。残すノードに、ほかのノードの「文字列」のプロパティを「／」でつないで追記する
//      （文字列でないプロパティは触らず、残すノードの値のまま）。ほかのノードのリレーションシップを引き継いだうえで、ほかのノードを消す。
//      残すのは、もともとその品目番号だったもの（無ければ先に登録されたもの）。
//   3. SO：直した結果、同じ管理表番号になる場合は、SO の名前の付け方（「管理表番号(発行日)」、それも埋まっていれば「_01」「_02」…）で名前を変える。
//      もともとその管理表番号だったもの（無ければ先に登録されたもの）の名前は変えない。
//   4. 直したあとも半角以外の文字が残るものは、ルールに合わないので、つながるリレーションシップごと消す。
//   書き込むときは、消すものと、直す前の値を JSON に書き出してから書き込む。

import { readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { isHalfWidthCode, toHalfWidthCode, widthFoldName } from "../lib/normalize.ts"
import { headerNodeName } from "../lib/table-import.ts"

const require = createRequire(new URL("../package.json", import.meta.url))
const { CosmosClient } = require("@azure/cosmos")

const [envPath, projectName, actor] = process.argv.slice(2)
const WRITE = process.argv.includes("--write")
const backupPath = WRITE ? process.argv[process.argv.indexOf("--write") + 1] : undefined
if (!envPath || !projectName || !actor || (WRITE && !backupPath)) {
  console.error("使い方: npx tsx scripts/fix-part-codes.mts <.envファイル> <プロジェクト名> <実行者> [--write <書き出し先.json>]")
  process.exit(1)
}

const env: Record<string, string> = {}
for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/)
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "")
}
const db = new CosmosClient({ endpoint: env.COSMOS_ENDPOINT, key: env.COSMOS_KEY }).database(env.COSMOS_DATABASE_ID || "ontology-db")

const PART_LABEL = "品番"
const SO_LABEL = "SO"
const SUFFIX_PROP = "発行日"
const STRING_TYPE = "文字列"
const SEP = "／"
const KEY_SEP = "\t"

type Doc = Record<string, any>
const strip = (o: Doc) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_")))

async function retry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e: any) {
      if (e?.code === 429 && i < 10) {
        await new Promise((r) => setTimeout(r, e?.retryAfterInMs ?? 1000))
        continue
      }
      throw e
    }
  }
}
const query = async (container: string, q: string, params: Record<string, unknown>) =>
  (await db.container(container).items.query({ query: q, parameters: Object.entries(params).map(([name, value]) => ({ name, value })) }).fetchAll()).resources as Doc[]
const replace = (container: string, doc: Doc) => retry(() => db.container(container).item(doc.id, doc.id).replace(strip(doc)))
const remove = (container: string, id: string) => retry(() => db.container(container).item(id, id).delete())

const projects = await query("projects", "SELECT * FROM c WHERE c.name = @n", { "@n": projectName })
if (projects.length !== 1) { console.error(`プロジェクト「${projectName}」が ${projects.length} 件あります`); process.exit(1) }
const P = projects[0].id
const labels = await query("labels", "SELECT * FROM c WHERE c.projectId = @p", { "@p": P })
const partLabel = labels.find((l) => l.name === PART_LABEL)
const soLabel = labels.find((l) => l.name === SO_LABEL)
if (!partLabel || !soLabel) { console.error(`ラベル「${PART_LABEL}」「${SO_LABEL}」が見つかりません`); process.exit(1) }

const propertyDefs = await query("propertyDefs", "SELECT * FROM c WHERE c.projectId = @p", { "@p": P })
// ノードに付いたラベル（とプロジェクト共通）のプロパティ定義で、そのプロパティが「文字列」かどうか
const isStringProp = (n: Doc, name: string) =>
  propertyDefs.some((d) => d.name === name && d.dataType === STRING_TYPE &&
    (d.targetType === "project" || (d.targetType === "label" && (n.labelIds ?? []).includes(d.targetId))))

const allNodes = await query("nodes", "SELECT * FROM c WHERE c.projectId = @p", { "@p": P })
const rels = await query("relationships", "SELECT * FROM c WHERE c.projectId = @p", { "@p": P })
const relsOf = (id: string) => rels.filter((r) => r.startNodeId === id || r.endNodeId === id)

const isSO = (n: Doc) => (n.labelIds ?? []).includes(soLabel.id)
const isPart = (n: Doc) => (n.labelIds ?? []).includes(partLabel.id)
const labelName = (n: Doc) => (isSO(n) ? SO_LABEL : PART_LABEL)
const targets = allNodes.filter((n) => n.status !== "merged" && (isPart(n) || isSO(n)))

// ── 4. ルールに合わないもの ──
const toDelete = targets.filter((n) => !isHalfWidthCode(toHalfWidthCode(n.name)))
const deleteIds = new Set(toDelete.map((n) => n.id))
const deleteRels = rels.filter((r) => deleteIds.has(r.startNodeId) || deleteIds.has(r.endNodeId))
const removedRelIds = new Set(deleteRels.map((r) => r.id))

// ── 1〜3. ラベルごとに、直したあとの名前でまとめる ──
const groups = new Map<string, Doc[]>()
for (const n of targets.filter((n) => !deleteIds.has(n.id))) {
  const k = `${labelName(n)}${KEY_SEP}${toHalfWidthCode(n.name)}`
  groups.set(k, [...(groups.get(k) ?? []), n])
}

type Fix = { code: string; keep: Doc; absorbed: Doc[] }
const fixes: Fix[] = []
const soRenames: { node: Doc; to: string }[] = []
const soLater: { code: string; node: Doc }[] = []
const soTaken = new Set<string>()
for (const [k, members] of groups) {
  const code = k.split(KEY_SEP)[1]
  const sorted = [...members].sort((a, b) => String(a.registeredAt ?? "").localeCompare(String(b.registeredAt ?? "")))
  const keep = sorted.find((m) => m.name === code) ?? sorted[0]
  const others = sorted.filter((m) => m !== keep)
  if (isSO(keep)) {
    soTaken.add(code)
    if (keep.name !== code) soRenames.push({ node: keep, to: code })
    for (const o of others) soLater.push({ code, node: o })
    continue
  }
  if (keep.name === code && others.length === 0) continue
  fixes.push({ code, keep, absorbed: others })
}
// 重なった SO は、SO の名前の付け方で名前を決める（直したあとの名前と、もともとの名前の両方と重ならないように）
for (const n of targets) if (isSO(n) && !deleteIds.has(n.id)) soTaken.add(n.name)
for (const { code, node } of soLater) {
  const to = headerNodeName(code, String(node.properties?.[SUFFIX_PROP] ?? ""), (x) => soTaken.has(x), true)
  soTaken.add(to)
  soRenames.push({ node, to })
}

// 残すノードに、ほかのノードの「文字列」のプロパティを「／」でつないで追記する。文字列でないものは残すノードの値のまま
const joinValues = (a: string | undefined, b: string | undefined) => {
  const out: string[] = []
  for (const v of [...(a ?? "").split(SEP), ...(b ?? "").split(SEP)].map((x) => x.trim()).filter(Boolean)) if (!out.includes(v)) out.push(v)
  return out.join(SEP)
}
function appendedProperties(keep: Doc, absorbed: Doc[]): Record<string, string> {
  const out: Record<string, string> = { ...(keep.properties ?? {}) }
  for (const a of absorbed) {
    for (const [k, v] of Object.entries((a.properties ?? {}) as Record<string, string>)) {
      if (isStringProp(keep, k)) out[k] = joinValues(out[k], v)
    }
  }
  return out
}
// 文字列でないために残すノードに入らない値（下見で見せ、書き出しにも残る）
function droppedValues(keep: Doc, absorbed: Doc[]): string[] {
  const out: string[] = []
  for (const a of absorbed) {
    for (const [k, v] of Object.entries((a.properties ?? {}) as Record<string, string>)) {
      if (!isStringProp(keep, k) && v && v !== keep.properties?.[k]) out.push(`${k}=${v}（残すノードの値: ${keep.properties?.[k] || "なし"}）`)
    }
  }
  return out
}
const unionSources = (docs: Doc[]) => {
  const out: string[] = []
  for (const d of docs) for (const s of d.sourceDocNames ?? []) if (!out.includes(s)) out.push(s)
  return out
}

// ── 下見の表示 ──
const renames = fixes.filter((f) => f.absorbed.length === 0)
const appends = fixes.filter((f) => f.absorbed.length > 0)
console.log(`\n== ルールに合わないので消す: ノード ${toDelete.length} 件、リレーションシップ ${deleteRels.length} 件`)
for (const n of toDelete) console.log(`  [${labelName(n)}] ${n.name}  リレーションシップ ${relsOf(n.id).length} 件  出典: ${(n.sourceDocNames ?? []).join("、") || "なし"}`)
console.log(`\n== 品番：名前を直す: ${renames.length} 件`)
for (const f of renames) console.log(`  ${f.keep.name} → ${f.code}`)
console.log(`\n== 品番：同じ品目番号になるので1件に残し、ほかを消す: ${appends.length} 件`)
for (const f of appends) {
  const moved = f.absorbed.reduce((s, a) => s + relsOf(a.id).length, 0)
  console.log(`  ${f.code}（残す: ${f.keep.name}） ← ${f.absorbed.map((a) => a.name).join(" | ")}  引き継ぐリレーションシップ ${moved} 件`)
  const props = appendedProperties(f.keep, f.absorbed)
  for (const [k, v] of Object.entries(props)) if (v !== f.keep.properties?.[k]) console.log(`    ${k}: ${f.keep.properties?.[k] ?? ""} → ${v}`)
  for (const d of droppedValues(f.keep, f.absorbed)) console.log(`    文字列でないので追記しない: ${d}`)
}
console.log(`\n== SO：名前を直す: ${soRenames.length} 件`)
for (const r of soRenames) console.log(`  ${r.node.name} → ${r.to}`)

if (!WRITE) {
  console.log("\n（下見のみ。書き込みはしていません）")
  process.exit(0)
}

// ── 書き込み ──
const absorbedNodes = appends.flatMap((f) => f.absorbed)
const changedNodes = [...fixes.flatMap((f) => [f.keep, ...f.absorbed]), ...soRenames.map((r) => r.node)]
writeFileSync(backupPath!, JSON.stringify({
  project: projectName, at: new Date().toISOString(), by: actor,
  deletedNodes: [...toDelete, ...absorbedNodes].map(strip),
  deletedRelationships: deleteRels.map(strip),
  nodesBefore: [...fixes.map((f) => f.keep), ...soRenames.map((r) => r.node)].map(strip),
  relationshipsBefore: changedNodes.flatMap((n) => relsOf(n.id)).filter((r) => !removedRelIds.has(r.id)).map(strip),
}, null, 2), "utf8")
console.log(`\n消すものと直す前の値を書き出しました: ${backupPath}`)

const now = new Date().toISOString()
for (const r of deleteRels) await remove("relationships", r.id)
for (const n of toDelete) await remove("nodes", n.id)

for (const { code, keep, absorbed } of fixes) {
  const sources = unionSources([keep, ...absorbed])
  await replace("nodes", {
    ...keep,
    name: code,
    normalizedName: widthFoldName(code),
    properties: absorbed.length > 0 ? appendedProperties(keep, absorbed) : keep.properties,
    ...(sources.length > 0 ? { sourceDocNames: sources } : {}),
    updatedBy: actor,
    updatedAt: now,
  })

  // リレーションシップを残すノードに引き継ぎ、名前の写しを直す。引き継いで同じものが二重になるなら、引き継いだほうを消す
  const ids = new Set([keep.id, ...absorbed.map((a) => a.id)])
  const touching = rels.filter((r) => !removedRelIds.has(r.id) && (ids.has(r.startNodeId) || ids.has(r.endNodeId)))
  const seen = new Set<string>()
  const own = (r: Doc) => (r.startNodeId === keep.id || r.endNodeId === keep.id ? 0 : 1)
  for (const r of [...touching].sort((a, b) => own(a) - own(b))) {
    const startNodeId = ids.has(r.startNodeId) ? keep.id : r.startNodeId
    const endNodeId = ids.has(r.endNodeId) ? keep.id : r.endNodeId
    const key = `${startNodeId}|${r.relTypeId}|${endNodeId}`
    if (seen.has(key)) { await remove("relationships", r.id); console.log(`  引き継いで二重になったリレーションシップを消しました: ${r.id}`); continue }
    seen.add(key)
    await replace("relationships", {
      ...r,
      startNodeId,
      endNodeId,
      ...(ids.has(r.startNodeId) ? { startNodeName: code, startNodeLabelIds: keep.labelIds ?? [] } : {}),
      ...(ids.has(r.endNodeId) ? { endNodeName: code, endNodeLabelIds: keep.labelIds ?? [] } : {}),
    })
  }
  for (const a of absorbed) await remove("nodes", a.id)
}

for (const { node, to } of soRenames) {
  await replace("nodes", { ...node, name: to, normalizedName: widthFoldName(to), updatedBy: actor, updatedAt: now })
  for (const r of relsOf(node.id).filter((r) => !removedRelIds.has(r.id))) {
    await replace("relationships", {
      ...r,
      ...(r.startNodeId === node.id ? { startNodeName: to } : {}),
      ...(r.endNodeId === node.id ? { endNodeName: to } : {}),
    })
  }
}
console.log("\n書き込みが終わりました")
