"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { cn } from "@/lib/utils"
import {
  Boxes, ChevronsUpDown, FileInput, FolderOpen, BookOpen, Search, LogOut, Lock, Settings, Tag, Waypoints,
} from "lucide-react"
import { useProject } from "@/app/project-context"
import { ProjectSettingsDialog } from "@/components/project-settings-dialog"

export type ScreenId = "llm-analysis" | "extraction-eval" | "labels" | "rel-types" | "label-synonyms" | "schema-view" | "nodes" | "relationships" | "table-import" | "graph-view" | "export" | "knowledge-scope" | "ontology-info"

type NavItem = { id: ScreenId; label: string; ai?: boolean }
type NavGroup = { label: string; icon: React.ElementType; items: NavItem[] }

const navGroups: NavGroup[] = [
  // ラベル付きプロパティグラフの画面。データモデルの経緯は docs/graph-model.md を参照。
  {
    label: "データ取り込み",
    icon: FileInput,
    items: [
      { id: "llm-analysis", label: "LLMによる解析", ai: true },
      { id: "table-import", label: "SO部品摘要表の取り込み" },
      // 一時的な画面。抽出の精度検証が済んだら外す
      { id: "extraction-eval", label: "抽出の精度検証（一時）", ai: true },
    ],
  },
  {
    label: "スキーマ設計",
    icon: Tag,
    items: [
      { id: "labels", label: "ラベル" },
      { id: "rel-types", label: "リレーションシップタイプ" },
      { id: "label-synonyms", label: "ラベル同義語" },
      { id: "schema-view", label: "スキーマ確認" },
    ],
  },
  {
    label: "グラフデータ作成",
    icon: Waypoints,
    items: [
      { id: "nodes", label: "ノード" },
      { id: "relationships", label: "リレーションシップ" },
      { id: "graph-view", label: "グラフデータ確認" },
      { id: "export", label: "エクスポート" },
    ],
  },
]

export function Sidebar({
  active,
  onNavigate,
}: {
  active: ScreenId
  onNavigate: (id: ScreenId) => void
}) {
  const { currentProject, clearCurrentProject, loading } = useProject()
  const router = useRouter()
  const [email, setEmail] = useState<string | null>(null)
  const [showProjectSettings, setShowProjectSettings] = useState(false)

  useEffect(() => {
    fetch("/api/auth/me")
      .then((res) => res.json())
      .then((data: { email: string }) => setEmail(data.email || null))
      .catch(() => setEmail(null))
  }, [])

  const handleLogout = async () => {
    await fetch("/api/auth/logout", { method: "POST" })
    router.push("/login")
    router.refresh()
  }

  return (
    <aside className="flex h-screen w-60 flex-col border-r border-white/[0.06] bg-zinc-950 text-neutral-100">
      {/* アプリタイトル */}
      <div className="flex items-center gap-2.5 px-4 py-4">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-500">
          <Boxes className="h-4 w-4 text-white" />
        </div>
        <div className="leading-tight">
          <p className="text-sm font-semibold tracking-tight text-white">Graph Navi</p>
          <p className="text-[11px] text-zinc-400">ナレッジグラフ構築支援ツール</p>
          <p className="text-[11px] text-zinc-500">
            バージョン {process.env.NEXT_PUBLIC_APP_COMMIT || "開発中"}
          </p>
        </div>
      </div>

      {/* プロジェクト表示 */}
      <div className="px-3 pb-3">
        <p className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-widest text-zinc-400">
          プロジェクト
        </p>
        {currentProject ? (
          // 行全体が切り替えボタン。押すとプロジェクト一覧に戻る
          <button
            onClick={clearCurrentProject}
            title="クリックしてプロジェクトを切り替え"
            className="flex w-full items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.04] px-2 py-2 text-left transition-colors hover:border-white/20 hover:bg-white/[0.08]"
          >
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-zinc-300" />
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-zinc-100">{currentProject.name}</span>
            {currentProject.allowedDomains && currentProject.allowedDomains.length > 0 && (
              <Lock className="h-3 w-3 shrink-0 text-zinc-400" aria-label="限定公開プロジェクト" />
            )}
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden />
          </button>
        ) : loading ? (
          // プロジェクト一覧の読み込み中は「未選択」を出さない
          <div className="h-9" />
        ) : (
          <button
            onClick={() => onNavigate("llm-analysis")}
            className="flex w-full items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.04] px-2 py-2 text-left transition-colors hover:border-white/20 hover:bg-white/[0.08]"
          >
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
            <span className="flex-1 text-sm text-zinc-500">未選択</span>
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" aria-hidden />
          </button>
        )}
      </div>

      {/* ナビゲーション（プロジェクト選択時のみ） */}
      {currentProject && (
        <>
          <div className="mx-3 border-t border-white/[0.06]" />
          <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
            {navGroups.map((group) => {
              const GroupIcon = group.icon
              return (
                <div key={group.label} className="space-y-0.5">
                  <div className="flex items-center gap-2 px-2 pb-1.5">
                    <GroupIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                    <p className="text-[11px] font-semibold uppercase tracking-widest text-zinc-400">
                      {group.label}
                    </p>
                  </div>
                  {group.items.map((item) => {
                    const isActive = active === item.id
                    return (
                      <button
                        key={item.id}
                        onClick={() => onNavigate(item.id)}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-md py-2 pl-8 pr-2.5 text-sm transition-colors",
                          isActive
                            ? "bg-white/10 font-medium text-white"
                            : "text-zinc-300 hover:bg-white/5 hover:text-white",
                        )}
                      >
                        <span className="flex-1 text-left">{item.label}</span>
                        {item.ai && (
                          <span
                            className="shrink-0 rounded-[3px] bg-gradient-to-br from-fuchsia-500 to-indigo-600 px-1 py-0.5 text-[9px] font-bold leading-none tracking-wider text-white shadow-sm"
                            aria-label="AIを使用する機能"
                          >
                            AI
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              )
            })}
          </nav>
        </>
      )}

      {/* プロジェクト設定（選択時のみ）・知見の検索について・オントロジーについて（下部固定） */}
      <div className={cn("mx-3 border-t border-white/[0.06]", !currentProject && "mt-auto")} />
      <div className="space-y-0.5 px-3 py-3">
        {currentProject && (
          <button
            onClick={() => setShowProjectSettings(true)}
            className={cn(
              "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors",
              showProjectSettings
                ? "bg-white/10 font-medium text-white"
                : "text-zinc-300 hover:bg-white/5 hover:text-white",
            )}
          >
            <Settings
              className={cn(
                "h-4 w-4 shrink-0",
                showProjectSettings ? "text-indigo-400" : "text-zinc-400",
              )}
            />
            <span>プロジェクト設定</span>
          </button>
        )}
        <button
          onClick={() => onNavigate("knowledge-scope")}
          className={cn(
            "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors",
            active === "knowledge-scope"
              ? "bg-white/10 font-medium text-white"
              : "text-zinc-300 hover:bg-white/5 hover:text-white",
          )}
        >
          <Search
            className={cn(
              "h-4 w-4 shrink-0",
              active === "knowledge-scope" ? "text-indigo-400" : "text-zinc-400",
            )}
          />
          <span>知見の検索について</span>
        </button>
        <button
          onClick={() => onNavigate("ontology-info")}
          className={cn(
            "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors",
            active === "ontology-info"
              ? "bg-white/10 font-medium text-white"
              : "text-zinc-300 hover:bg-white/5 hover:text-white",
          )}
        >
          <BookOpen
            className={cn(
              "h-4 w-4 shrink-0",
              active === "ontology-info" ? "text-indigo-400" : "text-zinc-400",
            )}
          />
          <span>オントロジーについて</span>
        </button>
      </div>

      {/* ログイン情報・ログアウト（常時表示・最下部） */}
      <div className="mx-3 border-t border-white/[0.06]" />
      <div className="px-3 py-3">
        <button
          onClick={handleLogout}
          title="クリックしてログアウト"
          className="flex w-full items-center justify-between gap-2 rounded-md bg-white px-2.5 py-2 text-sm font-medium text-zinc-900 shadow-sm transition-colors hover:bg-zinc-100"
        >
          <span className="truncate" title={email ?? undefined}>{email ?? "ログアウト"}</span>
          <LogOut className="h-4 w-4 shrink-0 text-zinc-500" />
        </button>
      </div>

      <ProjectSettingsDialog open={showProjectSettings} onOpenChange={setShowProjectSettings} />
    </aside>
  )
}
