// バージョン表記（画面左上）。Vercel でビルドしたときだけ、コミット番号（先頭7文字）を入れる。
// 手元の開発サーバーでは空のまま（画面は「開発中」と出す）
const commit = (process.env.VERCEL_GIT_COMMIT_SHA ?? "").slice(0, 7)

/** @type {import('next').NextConfig} */
const nextConfig = {
  env: {
    NEXT_PUBLIC_APP_COMMIT: commit,
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  images: {
    unoptimized: true,
  },
}

export default nextConfig
