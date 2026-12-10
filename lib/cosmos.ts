import { CosmosClient, type Container } from "@azure/cosmos"

const DB_ID = process.env.COSMOS_DATABASE_ID || "ontology-db"

// HMRでモジュールが再読み込みされても接続・確認済みコンテナ一覧を使い回す
const g = global as typeof global & {
  _cosmosClient?: CosmosClient
  _cosmosVerifiedContainers?: Map<string, Container>
}

function getClient(): CosmosClient {
  if (!g._cosmosClient) {
    const endpoint = process.env.COSMOS_ENDPOINT
    const key = process.env.COSMOS_KEY
    if (!endpoint || !key) {
      throw new Error("環境変数 COSMOS_ENDPOINT と COSMOS_KEY を設定してください")
    }
    g._cosmosClient = new CosmosClient({ endpoint, key })
  }
  return g._cosmosClient
}

export async function getContainer(containerId: string): Promise<Container> {
  if (!g._cosmosVerifiedContainers) {
    g._cosmosVerifiedContainers = new Map()
  }
  const cached = g._cosmosVerifiedContainers.get(containerId)
  if (cached) return cached

  const client = getClient()
  const { database } = await client.databases.createIfNotExists({ id: DB_ID })
  const { container } = await database.containers.createIfNotExists({
    id: containerId,
    partitionKey: { paths: ["/id"] },
  })
  g._cosmosVerifiedContainers.set(containerId, container)
  return container
}

// データベースが内部で使う項目（_rid・_self・_etag・_attachments・_ts）を外す。画面に返す一覧を軽くするため
export function withoutSystemFields<T extends object>(item: T): T {
  const { _rid, _self, _etag, _attachments, _ts, ...rest } = item as Record<string, unknown>
  void _rid; void _self; void _etag; void _attachments; void _ts
  return rest as T
}
