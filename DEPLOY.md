# Prism 公開・Galaxy S26 導入ガイド

Prism はビルド不要の静的 PWA のため、**GitHub Pages（HTTPS）** に配置するだけで完全無料で運用できます。GPS 位置情報 API と Service Worker（オフライン対応・ホーム画面アプリ化）は HTTPS 環境で有効になります。

---

## 1. GitHub リポジトリ作成と初回プッシュ

`C:\antigravity\apps\prism` を GitHub のリポジトリ（例：`prism`）へプッシュします。

```powershell
cd C:\antigravity\apps\prism
git init
git add .
git commit -m "Initial commit: Prism PWA"
git branch -M main
git remote add origin https://github.com/<あなたのGitHubID>/prism.git
git push -u origin main
```

---

## 2. GitHub Pages（HTTPS）を有効化

1. GitHub のリポジトリ画面で **Settings → Pages** を開く
2. **Source** を `Deploy from a branch` に設定
3. **Branch** を `main` / `/ (root)` に指定して **Save**
4. 1〜2 分待つと `https://<あなたのGitHubID>.github.io/prism/` が発行されます

---

## 3. GitHub Actions 毎日自動更新の確認

- `.github/workflows/update-campaigns.yml` により、**毎日朝 6:00 JST**（`cron: '0 21 * * *'`）に `scripts/fetch_campaigns.py` が自動実行されます（AI/LLM API 不要）。
- `data/campaigns.json` に差分があるときだけ自動コミット＆プッシュされ、GitHub Pages にもそのまま反映されます。
- リポジトリの **Settings → Actions → General → Workflow permissions** が `Read and write permissions` になっていることを確認してください。
- 初回テストは **Actions → Update Prism Campaigns → Run workflow** から手動実行できます。

---

## 4. Galaxy S26（Android Chrome）へアプリとして導入

1. Galaxy S26 の **Chrome** で `https://<あなたのGitHubID>.github.io/prism/` を開く
2. 右上メニュー **「︙」→「ホーム画面に追加」→「インストール」** をタップ
3. ホーム画面の **Prism** アイコン（黒背景・白プリズム線画）から起動
4. 初回だけ右上の「現在地」ピルをタップし、**位置情報の利用を許可**（「アプリの使用中のみ」推奨）
5. 下部ドック（Wallet / PayPay / 楽天ペイ / dポイント / Vポイント / Ponta）および「Vpassで開く」等のボタンが Android Intent 経由で実機アプリへ直接ジャンプします

---

## 5. ローカルでの手動データ更新

```powershell
cd C:\antigravity\apps\prism
pip install -r requirements.txt
python -m playwright install chromium
python scripts/fetch_campaigns.py
```

強制的に `updated_at` も更新したい場合は `--force` を付けて実行します。
