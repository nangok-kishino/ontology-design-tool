// 登録済みの「対象機種」「機種名」に、別の呼び方を「／」で併記する（2026-12-10 にご承諾をいただいたもの）
//   SO・オプションノードとリレーションシップの「対象機種」：ERL → ERL／RL
//   商品ノードの「機種名」：ERL → ERL／RL、ERC → ERC／RC、ERR → ERR／RR、ERE → ERE／RE
// 書き込む前に、元の値を JSON に書き出す。
// 使い方: npx tsx scripts/add-model-aliases.mts <.envファイル> [--write <書き出し先.json>]
import { readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
const require = createRequire(new URL("../package.json", import.meta.url))
const { CosmosClient } = require("@azure/cosmos")

const [envPath] = process.argv.slice(2)
const WRITE = process.argv.includes("--write")
const backupPath = WRITE ? process.argv[process.argv.indexOf("--write") + 1] : undefined
if (!envPath || (WRITE && !backupPath)) { console.error("使い方: npx tsx scripts/add-model-aliases.mts <.env> [--write <書き出し先.json>]"); process.exit(1) }
const env: Record<string, string> = {}
for (const l of readFileSync(envPath, "utf8").split(/\r?\n/)) { const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/); if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "") }
const db = new CosmosClient({ endpoint: env.COSMOS_ENDPOINT, key: env.COSMOS_KEY }).database(env.COSMOS_DATABASE_ID || "ontology-db")
const all = async (c: string) => (await db.container(c).items.query("SELECT * FROM c").fetchAll()).resources as any[]
const strip = (o: any) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_")))
async function retry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn() } catch (e: any) {
      if (e?.code === 429 && i < 10) { await new Promise((r) => setTimeout(r, e?.retryAfterInMs ?? 1000)); continue }
      throw e
    }
  }
}

const p = (await all("projects")).find((x) => x.name === "ITOKI_ナレッジ")
const labels = (await all("labels")).filter((l) => l.projectId === p.id)
const lid = (n: string) => labels.find((l) => l.name === n)!.id
const [SO, OPT, PROD] = ["SO", "オプション", "商品"].map(lid)
const nodes = (await all("nodes")).filter((n) => n.projectId === p.id)
const rels = (await all("relationships")).filter((r) => r.projectId === p.id)
const PRODUCT_MAP: Record<string, string> = { ERL: "ERL／RL", ERC: "ERC／RC", ERR: "ERR／RR", ERE: "ERE／RE" }

type Change = { container: string; doc: any; prop: string; from: string; to: string }
const changes: Change[] = []
for (const n of nodes) {
  const has = (id: string) => (n.labelIds ?? []).includes(id)
  if ((has(SO) || has(OPT)) && n.properties?.["対象機種"] === "ERL") changes.push({ container: "nodes", doc: n, prop: "対象機種", from: "ERL", to: "ERL／RL" })
  const m = n.properties?.["機種名"]
  if (has(PROD) && PRODUCT_MAP[m]) changes.push({ container: "nodes", doc: n, prop: "機種名", from: m, to: PRODUCT_MAP[m] })
}
for (const r of rels) if (r.properties?.["対象機種"] === "ERL") changes.push({ container: "relationships", doc: r, prop: "対象機種", from: "ERL", to: "ERL／RL" })

const tally: Record<string, number> = {}
for (const c of changes) { const k = `${c.container} ${c.prop} ${c.from}→${c.to}`; tally[k] = (tally[k] ?? 0) + 1 }
console.log(JSON.stringify(tally, null, 1), "計", changes.length)
if (!WRITE) process.exit(0)

writeFileSync(backupPath!, JSON.stringify(changes.map((c) => ({ container: c.container, id: c.doc.id, name: c.doc.name, prop: c.prop, before: c.from })), null, 1))
const now = new Date().toISOString()
let done = 0
for (let i = 0; i < changes.length; i += 20) {
  await Promise.all(changes.slice(i, i + 20).map(async (c) => {
    const next = { ...strip(c.doc), properties: { ...c.doc.properties, [c.prop]: c.to }, updatedBy: "add-model-aliases", updatedAt: now }
    await retry(() => db.container(c.container).items.upsert(next))
    done++
  }))
}
console.log("書き込みました", done)
