// 品番ノードに、プロパティ「部品名」の ERLP- に続く英字（＝ラベルの英語名）から部品のラベルを付ける（2026-12-10 の依頼による）。
//
//   npx tsx scripts/assign-part-labels.mts <.envファイル> <下見の書き出し先.txt>                          # 下見（書き込みなし）
//   npx tsx scripts/assign-part-labels.mts <.envファイル> <下見の書き出し先.txt> --write <書き出し先.json>  # 実行
//
// 対象はプロジェクト「ITOKI_ナレッジ」の、ラベル「品番」が付いたノード（統合済みは除く）。
//   ・部品名を全角→半角に寄せてから、ERLP- の直後の英字を取り出し、ラベルの英語名と完全一致で照合する。
//   ・一致したラベルと、その上位ラベル（下の PARENT）を付ける。付いているラベルは外さない。
// 書き込むときは、直す前の labelIds を JSON に書き出してから書き込む。

import { readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"

const require = createRequire(new URL("../package.json", import.meta.url))
const { CosmosClient } = require("@azure/cosmos")

const [envPath, reportPath] = process.argv.slice(2)
const WRITE = process.argv.includes("--write")
const backupPath = WRITE ? process.argv[process.argv.indexOf("--write") + 1] : undefined
const ACTOR = "assign-part-labels"
const PROJECT = "ITOKI_ナレッジ"
if (!envPath || !reportPath || (WRITE && !backupPath)) {
  console.error("使い方: npx tsx scripts/assign-part-labels.mts <.envファイル> <下見.txt> [--write <書き出し先.json>]")
  process.exit(1)
}

// ラベルの親子関係（2026-12-10 にいただいたもの）。子 → 親
// 側網押え金具・裏網押え金具は英語名がどちらも F だったため削除され、押え金具の英語名が F になった（同日）。
const PARENT: Record<string, string> = {
  "棚板": "板",
  "棚板(150kg/段)": "棚板",
  "棚板(200kg/段)": "棚板",
  "裏板": "板",
  "側板": "板",
  "横板": "板",
  "仕切り板": "板",
  "奥行補強板": "板",
  "側網": "網",
  "裏網": "網",
  "回転式落下防止バー": "バー",
  "床固定金具": "固定金具",
  "壁固定金具": "固定金具",
  "奥行連結金具": "連結金具",
  "間口ブレース": "ブレース",
  "奥行ブレース": "ブレース",
  "ハンガーパイプブラケット": "ブラケット",
  "ハンガーパイプ": "パイプ",
}
// 英語名で照合する部品のラベル（画像でいただいた一覧のうち英語名のあるもの。パネルの英語名「Panel」は部品名の略号ではないため除く）
const PART_LABELS = [
  "支柱", "間口ビーム", "奥行ビーム", "棚受", "棚板(150kg/段)", "棚板(200kg/段)", "裏板", "側板", "横板", "仕切り板",
  "奥行補強板", "側網", "裏網", "押え金具", "回転式落下防止バー", "床固定金具", "壁固定金具",
  "奥行連結金具", "間口ブレース", "奥行ブレース", "ハンガーパイプブラケット", "ハンガーパイプ", "ベースプレート",
  "抜け止めピン", "タッピングビス",
]

const env: Record<string, string> = {}
for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/)
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "")
}
const db = new CosmosClient({ endpoint: env.COSMOS_ENDPOINT, key: env.COSMOS_KEY }).database(env.COSMOS_DATABASE_ID || "ontology-db")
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
const all = async (c: string) => (await db.container(c).items.query("SELECT * FROM c").fetchAll()).resources as Doc[]

const project = (await all("projects")).find((p) => p.name === PROJECT)
if (!project) throw new Error(`プロジェクト ${PROJECT} がありません`)
const labels = (await all("labels")).filter((l) => l.projectId === project.id)
const nodes = (await all("nodes")).filter((n) => n.projectId === project.id)
const byName = new Map(labels.map((l) => [l.name, l]))
for (const name of [...PART_LABELS, ...Object.keys(PARENT), ...Object.values(PARENT), "品番"]) {
  if (!byName.has(name)) throw new Error(`ラベル ${name} がありません`)
}
const byCode = new Map<string, string[]>()
for (const name of PART_LABELS) {
  const code = byName.get(name)!.nameEn as string
  byCode.set(code, [...(byCode.get(code) ?? []), name])
}
const withAncestors = (name: string) => {
  const out = [name]
  for (let p = PARENT[name]; p; p = PARENT[p]) out.push(p)
  return out
}

const hin = byName.get("品番")!.id
const targets = nodes.filter((n) => n.status !== "merged" && (n.labelIds ?? []).includes(hin))

type Row = { node: Doc; partName: string; codes: string[]; add: string[] }
const assign: Row[] = [] // 先頭が ERLP- で、英語名が一つに決まるもの
const notHead: Row[] = [] // ERLP- が先頭以外にだけあるもの（SO-ERLP- など）
const multi: Row[] = [] // 一つの部品名に、違うラベルに当たる英字が複数あるもの
const ambiguous: Row[] = [] // 同じ英語名のラベルが複数あるもの（F）
const unknown: Row[] = [] // 英語名に当たるラベルがないもの
let noErlp = 0

for (const n of targets) {
  const partName = String(n.properties?.["部品名"] ?? "")
  const norm = partName.normalize("NFKC")
  const codes = [...norm.matchAll(/ERLP-([A-Za-z]*)/g)].map((m) => m[1])
  if (codes.length === 0) {
    noErlp++
    continue
  }
  const distinct = [...new Set(codes)]
  const row: Row = { node: n, partName, codes: distinct, add: [] }
  if (distinct.some((c) => !byCode.has(c))) {
    unknown.push(row)
    continue
  }
  const hits = distinct.map((c) => byCode.get(c)!)
  if (hits.some((h) => h.length > 1)) {
    ambiguous.push(row)
    continue
  }
  const names = [...new Set(hits.flat())]
  const add = [...new Set(names.flatMap(withAncestors))].filter((name) => !(n.labelIds ?? []).includes(byName.get(name)!.id))
  row.add = add
  if (names.length > 1) multi.push(row)
  else if (/^ERLP-/.test(norm.trimStart())) assign.push(row)
  else notHead.push(row)
}

const line = (r: Row) => `${r.node.name}\t${r.partName}\t[${r.codes.join(",")}]\t→ ${r.add.join(", ") || "(付け足しなし)"}`
const tally = (rows: Row[]) => {
  const m = new Map<string, number>()
  for (const r of rows) m.set(r.add.join(", "), (m.get(r.add.join(", ")) ?? 0) + 1)
  return [...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => `  ${v}件\t${k}`)
}
const out: string[] = []
out.push(`品番ノードへのラベル付与 下見（${new Date().toISOString()}）`)
out.push(`対象: ${PROJECT} の品番ノード ${targets.length}件`)
out.push(`  A. 先頭が ERLP- で付けるラベルが決まる: ${assign.length}件`)
out.push(`  B. ERLP- が先頭以外にだけある（SO-ERLP- など）: ${notHead.length}件`)
out.push(`  C. 一つの部品名に違う部品の英字が複数ある: ${multi.length}件`)
out.push(`  D. 英語名が F（側網押え金具／裏網押え金具のどちらか決まらない）: ${ambiguous.length}件`)
out.push(`  E. 英字に当たるラベルがない: ${unknown.length}件`)
out.push(`  部品名に ERLP- がない: ${noErlp}件（付けない）`)
out.push("", "■ A の内訳（付け足すラベルの組み合わせ）", ...tally(assign))
out.push("", "■ B の内訳", ...tally(notHead))
for (const [title, rows] of [["A", assign], ["B", notHead], ["C", multi], ["D", ambiguous], ["E", unknown]] as const) {
  out.push("", `■ ${title} の一覧（品番\t部品名\t英字\t付け足すラベル）`, ...rows.map(line))
}
writeFileSync(reportPath, out.join("\n"), "utf8")
console.log(out.slice(0, 9).join("\n"))
console.log(`下見を書き出しました: ${reportPath}`)

if (WRITE) {
  // 書き込む範囲は合意したものだけに絞る。上位ラベルは最上位まで、ERLP- が先頭以外にあるものも含める。
  // 一つの部品名に T と MT が併記されたものは両方付ける（2026-12-10）
  const rows = [...assign, ...notHead, ...multi]
  writeFileSync(backupPath!, JSON.stringify(rows.map((r) => ({ id: r.node.id, name: r.node.name, labelIds: r.node.labelIds })), null, 2), "utf8")
  const now = new Date().toISOString()
  let done = 0
  for (const r of rows) {
    if (r.add.length === 0) continue
    const next = { ...r.node, labelIds: [...r.node.labelIds, ...r.add.map((name) => byName.get(name)!.id)], updatedBy: ACTOR, updatedAt: now }
    await retry(() => db.container("nodes").item(next.id, next.id).replace(strip(next)))
    done++
  }
  console.log(`書き込みました: ${done}件`)
}
