# 研究タイマー

研究時間を記録・可視化するWebアプリです。Supabaseによるクラウド同期に対応しており、複数デバイスから同じ記録にアクセスできます。

**公開URL: https://research-timer.vercel.app**（表示名「研究タイマーα版」）
このローカルの `~/research-timer` が**本採用**です。`~/research-timer-edit` は過去の試作で、
本採用より 3 コミット遅れており、独自の変更は持っていません（2026-11-07 確認）。

## 機能

### 計測
- **自由計測**: 開始・一時停止・終了で自由に研究時間を記録
- **ポモドーロ**: 作業 + 休憩のサイクルで集中管理。**作業・休憩の分数は「設定」からUI上で変更できる**（既定は25分 + 5分）
- **セッション復元**: 計測中にページを閉じても、再訪時に前回のセッションを復元して再開・終了できる
- **手動の追加と削除**: 「設定」から、日付と分数を指定してセッションを足したり、記録を消したりできる

### 通知と音
- **Web通知**: ポモドーロの作業終了・休憩終了時にブラウザ通知を送る（初回に許可を求める）
- **効果音**: 作業終了 `pomodoro-end.mp3`、休憩終了 `break-end.mp3`
- **作業用BGM**: off / ice / fire をボタンで切り替え。休憩中はピアノ `piano.mp3` に切り替わる
  （iOSのスタンバイ復帰時の重複再生・停止漏れの対策が入っている）

### 記録の可視化
- **今日の合計**: 当日の研究時間をリアルタイム表示
- **日別グラフ**: 過去7日間の研究時間を棒グラフで可視化（Recharts）
- **ログ画面**: セッションの一覧と、ポイント・レベルの履歴
- **マイルストーン**: 1日 25 / 50 / 100 分の到達でポイントが入る。到達日には絵文字が記録される

### アカウントとコミュニティ
- **クラウド同期**: Supabase Authによるログイン＋クロスデバイス同期
- **表示名**: 初回ログイン時に設定する
- **コミュニティ**: 参加するコミュニティを選ぶ（合言葉つきのものもある）
- **管理画面**: 管理者（`VITE_ADMIN_EMAIL` と一致するアカウント）にだけ「管理」タブが出る
- **ローカル移行**: 既存のlocalStorageデータをSupabaseへワンクリック移行

### 外部から読む
`~/academic-scheduler/research_timer_data.py` が `sessions` テーブルを直接読み、
`daily_plan.py`（朝の予定表）が当日・前日・週の合計を表示する。認証情報は
`~/academic-scheduler/.env.research`（このリポジトリの環境変数とは別管理）。

---

## 全体構成

```
[ 開発者 ]
    │
    │ git push
    ▼
[ GitHub ]  ──── 自動デプロイ ────▶  [ Vercel ]
                                          │
                                          │ 公開URL配信
                                          ▼
                                     [ ブラウザ ]
                                    (React アプリ)
                                          │
                          ┌───────────────┴───────────────┐
                          │ ログイン/認証                   │ セッション保存・取得
                          ▼                               ▼
                  [ Supabase Auth ]            [ Supabase Database ]
                  メール+パスワード              sessions / profiles /
                  ユーザー管理                  communities / daily_points /
                                              posts の5テーブル
                                              Row Level Security
                                              （自分のデータのみ読み書き可）
```

### テーブル

| テーブル | 役割 | 主な列 |
|---|---|---|
| `sessions` | 計測1件ずつの記録 | `user_id` `date` `started_at` `duration`（秒） `mode`（free/pomodoro/manual） |
| `profiles` | 表示名と所属 | `id` `display_name` `community_id` `role` |
| `communities` | コミュニティ | `name` `join_password` `requires_password` |
| `daily_points` | 日ごとのポイント | `user_id` `date` `base_points` `bonus_points` `bonus_emoji` `level` |
| `posts` | 投稿 | （2026-11-07 時点で0件） |

### データの流れ

1. コードを `git push` → Vercelが自動でビルド・デプロイ
2. ユーザーがVercelのURLにアクセス → Reactアプリが読み込まれる
3. Supabase Authでログイン → ユーザーIDが発行される
4. タイマーを終了すると → Supabaseのsessionsテーブルに保存
5. 別デバイスから同じアカウントでログイン → 同じ記録が取得できる

---

## ローカル起動方法

### 1. 依存パッケージのインストール

```bash
npm install
```

### 2. 環境変数の設定

`.env.example` をコピーして `.env` を作成し、Supabaseの値を入力します：

```bash
cp .env.example .env
```

```env
VITE_SUPABASE_URL=https://xxxxxxxxxxxxxxxxxxx.supabase.co
VITE_SUPABASE_ANON_KEY=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
```

### 3. 開発サーバー起動

```bash
npm run dev
```

ブラウザで http://localhost:5173 を開いてください。

### その他のコマンド

```bash
npm run build    # 本番ビルド（dist/ に出力）
npm run preview  # ビルド済みファイルをローカルでプレビュー
```

---

## Supabase設定手順

### 1. プロジェクト作成

[https://supabase.com](https://supabase.com) でアカウントを作成し、新しいプロジェクトを作成します。

### 2. sessionsテーブルの作成

Supabaseダッシュボードの **SQL Editor** で以下を実行します：

```sql
create table sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade not null,
  date text not null,
  started_at timestamptz not null,
  duration integer not null,
  mode text not null,
  created_at timestamptz default now()
);

alter table sessions enable row level security;

create policy "Users can read own sessions"
  on sessions for select
  using (auth.uid() = user_id);

create policy "Users can insert own sessions"
  on sessions for insert
  with check (auth.uid() = user_id);

create policy "Users can delete own sessions"
  on sessions for delete
  using (auth.uid() = user_id);
```

### 3. APIキーの取得

ダッシュボードの **Settings → API** から以下を取得します：
- **Project URL** → `VITE_SUPABASE_URL`
- **anon (public) key** → `VITE_SUPABASE_ANON_KEY`

---

## GitHubへのpush方法

```bash
cd ~/research-timer
git add .
git commit -m "Add Supabase auth and cloud sync"
git push
```

---

## Vercelでの公開手順

### 1. 初回デプロイ

1. [vercel.com](https://vercel.com) にGitHubアカウントでログイン
2. **Add New Project** → GitHubの `research-timer` リポジトリを選択
3. **Environment Variables** に以下を追加：
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_ANON_KEY`
4. **Deploy** をクリック

### 2. 既存プロジェクトへの環境変数追加

Vercelダッシュボード → プロジェクト → **Settings → Environment Variables** で追加します。

> 環境変数を追加・変更した後は **Redeploy** が必要です。

以降は `git push` するたびに自動デプロイされます。
