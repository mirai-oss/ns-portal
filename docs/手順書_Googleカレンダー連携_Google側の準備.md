# 手順書: Googleカレンダー連携 — Google側の準備（社長の作業）

所要時間の目安: 15〜20分。**秘密の文字列（クライアントシークレット）は、チャットや作業記録に貼らないでください。** Supabaseの画面に直接入れます。

## 作業前に（確認）
会社のメール（社長が普段使っている会社のアドレス）が **Google Workspace** のものか確認: https://admin.google.com を開いて、会社の管理者アカウントで入れればWorkspaceです。入れない/個人Gmailのみの場合は、手順4で「外部」を選ぶことになります（私に相談してください）。

## 手順1. プロジェクトを作る
1. https://console.cloud.google.com を開く（会社のGoogleアカウントでログイン）。
2. 左上のプロジェクト名 → 「新しいプロジェクト」。
3. 名前: `NStyle-Portal` → 作成。作成後、左上でそのプロジェクトが選ばれていることを確認。

## 手順2. カレンダーAPIを有効にする
1. https://console.cloud.google.com/apis/library/calendar-json.googleapis.com を開く。
2. 「有効にする」を押す。

## 手順3. 同意画面（Google Auth Platform）
1. https://console.cloud.google.com/auth/overview を開き「始める」。
2. アプリ名: `N-Styleポータル`／ユーザーサポートメール: 社長のメール。
3. 対象: **「内部」**（Workspaceの場合）を選ぶ。「内部」が選べない場合は「外部」を選び、私に連絡。
4. 連絡先メール: 社長のメール → 同意して作成。

## 手順4. 許可範囲（スコープ）を追加（カレンダー4つ＋確認用2つ）
1. https://console.cloud.google.com/auth/scopes を開く。
2. 「スコープを追加または削除」→ 検索欄に `calendar` と入れて、次の **カレンダー関連の4つ＋確認用の2つ** にチェック（「すべてのカレンダー…完全な削除」の `.../auth/calendar` は選ばない）:
   - `.../auth/calendar.events.owned`（自分が所有するカレンダーの予定の表示・作成・変更・削除）
   - `.../auth/calendar.app.created`（副カレンダーの作成と、その上の予定の操作）
   - `.../auth/calendar.acls`（自分が所有するカレンダーの共有設定の表示・変更）
   - `.../auth/calendar.events.readonly`（すべてのカレンダーの予定の表示。他の人の共有された予定を見るため。読み取りのみ）
   - 「接続の確認用」に、次の2つも選びます（カレンダーの中身は読みません）: `openid`（「個人情報とGoogleを関連付ける」）と `.../auth/userinfo.email`（「プライマリ Google アカウントのメールアドレスの表示」）
3. 更新 → 保存。この画面で3つの横に「機微」などの表示が出るか見て、あれば教えてください。

## 手順5. OAuthクライアントを作る
1. https://console.cloud.google.com/auth/clients を開く →「クライアントを作成」。
2. アプリケーションの種類: **ウェブ アプリケーション**／名前: `portal-calendar`。
3. 「承認済みのリダイレクトURI」に、次の1行を追加（コピーして貼る）:
```text
https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/google-calendar-oauth-callback
```
4. 作成。表示される **クライアントID** と **クライアントシークレット** は、このあと手順6で使います（画面を閉じても、クライアントの詳細画面からまた見られます）。

## 手順6. Supabaseに登録（秘密はここだけ）
1. 先に、暗号化用の鍵を作ります。ターミナルに次の1行を貼って実行すると、鍵が自動でコピーされます（画面には出ません）:
```bash
openssl rand -base64 32 | pbcopy
```
2. https://supabase.com/dashboard/project/uuvsxzhpxtghojoubjcc/functions/secrets を開く。
3. 「Add new secret」で、次の4つを追加:
   - 名前 `GOOGLE_CALENDAR_TOKEN_KEY` ／ 値: 上でコピーした鍵（貼り付け）
   - 名前 `GOOGLE_CALENDAR_CLIENT_ID` ／ 値: クライアントID
   - 名前 `GOOGLE_CALENDAR_CLIENT_SECRET` ／ 値: クライアントシークレット
   - 名前 `GOOGLE_CALENDAR_ALLOWED_DOMAINS` ／ 値: 会社のドメイン（社長の会社メールアドレスの「@」より後ろの部分。例: メールが「abc@example.com」なら「example.com」。複数ならカンマ区切り）
4. 保存。**鍵は後から見えません。失くすと全員が接続し直しになるので、他に控えは不要ですが、勝手に作り直さないでください。**

## 手順7. 私に伝えること
「手順6まで完了」とだけ伝えてください（IDやシークレットの値は書かないでください）。
受け取ったら、私は接続の仕組み（段階1）の作成に入ります。本番への反映は、その都度社長OKを取ります。

## つまずいたら
- 手順3で「内部」が選べない → Workspaceではない可能性。画面の写真を送ってください。
- 手順5のリダイレクトURIを間違えると、接続時に「redirect_uri_mismatch」と出ます。上の1行をそのままコピーして貼り直してください。
