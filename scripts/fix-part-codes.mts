// 登録済みの品番ノード・SO ノードの名前（品目番号・管理表番号）を、番号のルールに合わせて直す。
//
//   npx tsx scripts/fix-part-codes.mts <.envファイル> <プロジェクト名> <実行者>                          # 下見（書き込みなし）
//   npx tsx scripts/fix-part-codes.mts <.envファイル> <プロジェクト名> <実行者> --write <書き出し先.json>  # 実行
//
// 【番号のルール】品目番号と管理表番号は、半角の英数字・記号だけで構成する（lib/normalize.ts の toHalfWidthCode / isHalfWidthCode）。
//
// 【手順】
//   1. 全角を半角に直し、空白を除く。リレーションシップはそのまま引き継ぐ（リレーションシップに持たせた名前の写しも直す）。
//   2. 直した結果、同じ名前の半角のノードがすでにある場合は、そのノードに全角のノードのプロパティを「／」でつないで追記し、
//      全角のノードのリレーションシップを引き継いだうえで、全角のノードを消す。
//   3. 直したあとも半角以外の文字が残るものは、ルールに合わないので、つながるリレーションシップごと消す。
//   書き込むときは、消すものと、直す前の値を JSON に書き出してから書き込む。

import { readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { isHalfWidthCode, normalizeName, toHalfWidthCode } from "../lib/normalize.ts"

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
const PART_NAME_PROP = "部品名"
const EXPANSION_PROP = "展開有無"
const SEP = "／"
const TRUE_VALUE = "true"
const FALSE_VALUE = "false"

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

const allNodes = await query("nodes", "SELECT * FROM c WHERE c.projectId = @p", { "@p": P })
const rels = await query("relationships", "SELECT * FROM c WHERE c.projectId = @p", { "@p": P })
const relsOf = (id: string) => rels.filter((r) => r.startNodeId === id || r.endNodeId === id)

const isSO = (n: Doc) => (n.labelIds ?? []).includes(soLabel.id)
const isPart = (n: Doc) => (n.labelIds ?? []).includes(partLabel.id)
const labelName = (n: Doc) => (isSO(n) ? SO_LABEL : PART_LABEL)
const targets = allNodes.filter((n) => n.status !== "merged" && (isPart(n) || isSO(n)))

// ── 3. ルールに合わないもの ──
const toDelete = targets.filter((n) => !isHalfWidthCode(toHalfWidthCode(n.name)))
const deleteIds = new Set(toDelete.map((n) => n.id))
const deleteRels = rels.filter((r) => deleteIds.has(r.startNodeId) || deleteIds.has(r.endNodeId))

// ── 1・2. 半角に直すもの・追記して消すもの ──
// ラベルごとに、直したあとの名前でまとめる。半角のノードがすでにあればそれを残し、無ければ先に登録されたものを直して残す
const groups = new Map<string, Doc[]>()
for (const n of targets.filter((n) => !deleteIds.has(n.id))) {
  const k = `${labelName(n)}\u0000${toHalfWidthCode(n.name)}`
  groups.set(k, [...(groups.get(k) ?? []), n])
}
type Fix = { code: string; keep: Doc; absorbed: Doc[] }
const fixes: Fix[] = []
for (const [k, members] of groups) {
  const code = k.split("\u0000")[1]
  if (members.every((m) => m.name === code) && members.length === 1) continue
  if (members.length > 1 && isSO(members[0])) {
    console.error(`SO ノードで、直すと同じ管理表番号になるものがあります（中止します）: ${members.map((m) => m.name).join(" | ")}`)
    process.exit(1)
  }
  const sorted = [...members].sort((a, b) => String(a.registeredAt ?? "").localeCompare(String(b.registeredAt ?? "")))
  const keep = sorted.find((m) => m.name === code) ?? sorted[0]
  fixes.push({ code, keep, absorbed: sorted.filter((m) => m !== keep) })
}

const joinValues = (a: string | undefined, b: string | undefined) => {
  const out: string[] = []
  for (const v of [...(a ?? "").split(SEP), ...(b ?? "").split(SEP)].map((x) => x.trim()).filter(Boolean)) if (!out.includes(v)) out.push(v)
  return out.join(SEP)
}
// 全角のノードのプロパティを、残すノードに追記する。部品名は「／」でつなぎ、展開有無はどちらかが「はい」なら「はい」、ほかは空のときだけ埋める
function appendedProperties(keep: Doc, absorbed: Doc[]): Record<string, string> {
  const out: Record<string, string> = { ...(keep.properties ?? {}) }
  for (const a of absorbed) {
    for (const [k, v] of Object.entries((a.properties ?? {}) as Record<string, string>)) {
      if (k === PART_NAME_PROP) out[k] = joinValues(out[k], v)
      else if (k === EXPANSION_PROP) out[k] = out[k] === TRUE_VALUE || v === TRUE_VALUE ? TRUE_VALUE : FALSE_VALUE
      else if (!out[k]) out[k] = v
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
console.log(`\n== ルールに合わないので消す: ノード ${toDelete.length} 件、リレーションシップ ${deleteRels.length} 件`)
for (const n of toDelete) console.log(`  [${labelName(n)}] ${n.name}  リレーションシップ ${relsOf(n.id).length} 件  出典: ${(n.sourceDocNames ?? []).join("、") || "なし"}`)
const renames = fixes.filter((f) => f.absorbed.length === 0)
const appends = fixes.filter((f) => f.absorbed.length > 0)
console.log(`\n== 半角に直す: ${renames.length} 件`)
for (const f of renames) console.log(`  [${labelName(f.keep)}] ${f.keep.name} → ${f.code}`)
console.log(`\n== 半角のノードに追記して、全角のノードを消す: ${appends.length} 件`)
for (const f of appends) {
  const moved = f.absorbed.reduce((s, a) => s + relsOf(a.id).length, 0)
  console.log(`  ${f.code} ← ${f.absorbed.map((a) => a.name).join(" | ")}  引き継ぐリレーションシップ ${moved} 件  部品名: ${appendedProperties(f.keep, f.absorbed)[PART_NAME_PROP] ?? ""}`)
}

if (!WRITE) {
  console.log("\n（下見のみ。書き込みはしていません）")
  process.exit(0)
}

// ── 書き込み ──
const absorbedNodes = appends.flatMap((f) => f.absorbed)
writeFileSync(backupPath!, JSON.stringify({
  project: projectName, at: new Date().toISOString(), by: actor,
  deletedNodes: [...toDelete, ...absorbedNodes].map(strip),
  deletedRelationships: deleteRels.map(strip),
  nodesBefore: fixes.map((f) => strip(f.keep)),
  relationshipsBefore: fixes.flatMap((f) => [f.keep, ...f.absorbed]).flatMap((n) => relsOf(n.id)).filter((r) => !deleteRels.includes(r)).map(strip),
}, null, 2), "utf8")
console.log(`\n消すものと直す前の値を書き出しました: ${backupPath}`)

const now = new Date().toISOString()
for (const r of deleteRels) await remove("relationships", r.id)
for (const n of toDelete) await remove("nodes", n.id)
const removedRelIds = new Set(deleteRels.map((r) => r.id))

for (const { code, keep, absorbed } of fixes) {
  const sources = unionSources([keep, ...absorbed])
  await replace("nodes", {
    ...keep,
    name: code,
    normalizedName: normalizeName(code),
    properties: absorbed.length > 0 ? appendedProperties(keep, absorbed) : keep.properties,
    ...(sources.length > 0 ? { sourceDocNames: sources } : {}),
    updatedBy: actor,
    updatedAt: now,
  })

  // リレーションシップを残すノードに引き継ぎ、名前の写しを直す。引き継いで同じものが二重になるなら、引き継いだほうを消す
  const ids = new Set([keep.id, ...absorbed.map((a) => a.id)])
  const touching = rels.filter((r) => !removedRelIds.has(r.id) && (ids.has(r.startNodeId) || ids.has(r.endNodeId)))
  const seen = new Set<string>()
  // 残すノードにもともとあるリレーションシップを先に見て、二重になったときは引き継いだほうを消す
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
console.log("\n書き込みが終わりました")
