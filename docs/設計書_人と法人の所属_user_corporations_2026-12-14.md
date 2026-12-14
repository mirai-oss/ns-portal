# 設計書: 「人と法人の所属」表（user_corporations）と、法人の見える範囲の共通関数

作成: 2026-12-14（担当A） ／ 状態: **設計のみ（SQL・画面は未作成・未適用）** ／ 親: `設計書_法人ごとの分離_サブスク化_2026-12-14.md` §4
公開側に置くため、件数と構造だけ（個人名・ID値・金額なし）。

## 1. なぜ必要か
- `users` に法人IDが無く、人→法人は「所属店舗の法人」か「スマレジ契約の法人」でしか辿れない。
- サブスク化では「ログインした人が見てよい法人」を全表のRLSで判定する必要があり、その鍵になる表が無い。
- 兼務・移籍・退職が実際にあるため、期間つきで持つ（店舗の法人履歴 `store_corporation_periods` と同じ考え方）。

## 2. 現状の事実（2026-12-14 読み取り）
| 項目 | 結果 |
|---|---|
| 在職の人数 | 144 |
| 所属店舗の法人から辿れる | 141 |
| スマレジ契約の法人から辿れる（有効な紐付け） | 140 |
| どちらかで辿れる | 143 |
| どちらでも辿れない | 1（手で決める） |
| 2つ以上の法人にまたがる人 | 41（兼務が普通に多い） |
| users.concurrent_role の使用 | 0件（実質未使用） |
| 法人（corporations・有効） | 4 |
| 店舗で法人未設定の有効店舗 | 0 |
| 法人一覧の重複 | hq_corps（4行）。corporations と同じIDで、FK参照ゼロ、読むのは tasks.html のみ |

## 3. 設計
### 3-1. 表 user_corporations（足すだけ）
| 列 | 型 | 内容 |
|---|---|---|
| id | uuid | 主キー |
| user_id | uuid → users | 人 |
| corporation_id | uuid → corporations | 法人 |
| corp_role | text | その法人での役割（初期値は users.role をコピー。将来、法人ごとに変えられる） |
| is_primary | boolean | 主たる所属（1人1つまで） |
| valid_from / valid_to | date / date | 有効期間（移籍・退職は終了日を入れる。削除しない） |
| source | text | auto_store / auto_contract / manual |
| created_at / created_by | | 作成の記録 |
- 一意: (user_id, corporation_id, valid_from)。主たる所属は部分一意インデックスで1人1つ。
- RLS有効。一般の人は自分の行だけ読める。書き込みは本部・マスターの関数のみ。anon権限なし。

### 3-2. 共通関数（RLSはこれを呼ぶだけにする）
- my_corp_ids()：ログイン中の人が、今日有効な法人IDの一覧（security definer・stable）。
- can_see_corp(corp uuid)：その法人を見てよいか。
- can_see_store(store uuid)：店舗→その日の法人（store_corporation_periods）→ can_see_corp。
- is_corp_admin(corp uuid)：その法人の管理者（本部・マスター相当）か。
- 段階1では、これらを**作るだけ**。既存の表のRLSは変えない。

### 3-3. 初期データの作り方（バックフィル）
1. 所属店舗の法人（user_stores → stores.corporation_id）から作る（source=auto_store）。
2. スマレジ契約（employee_smaregi_links → smaregi_contracts.corporation_id、終了していない紐付け）から足す（source=auto_contract）。重複はまとめる。
3. 主たる所属：user_stores の is_primary の店舗の法人。なければ最も新しい契約の法人。
4. 辿れない1人は、社長が法人を決める（manual）。
5. 実行前に、人数と法人ごとの内訳（件数のみ）をドライランで見せ、**社長の承認後に適用**。

### 3-4. 同期（ずれ防止）
- 段階1では自動連動（トリガー）は付けない。代わりに、毎朝1回、「所属店舗/契約から見て有るべき所属」と user_corporations を比べ、差があれば既存の整合チェック（employee_sync_mismatches）に出す。
- 手動の行（source=manual）は自動で上書き・削除しない。
- 退職は valid_to を入れる（行は消さない）。

### 3-5. 法人一覧の一本化（hq_corps）
- hq_corps は corporations と同じ4行・同じID。FK参照なし。読む画面は tasks.html のみ。
- 手順: ①hq_corps を hq_corps_old_20261214 に名前変更 ②同名の**ビュー**を corporations から作る（列 id/name/is_active/sort_order/created_at。name は display_name 優先）③tasks.html は変更不要で動くことを確認 ④1か月後に旧表を削除。
- 戻し方: ビューを消して名前を戻すだけ。

## 4. 決めたいこと（社長に確認）
1. **見える範囲の単位は「法人」でよいか。** 販売先が複数法人を持つ会社の場合に備え、あとで「顧客（テナント）」の層を足せるようにしておく（corporations に tenant_id を足すだけ。段階3）。今回の段階1は法人単位。
2. **グループの本部（社長・本部の人）は、4法人すべてを見られるようにしてよいか。** 案: 4法人すべての行を持たせる（特別扱いなし）。
3. **兼務の人の役割は法人ごとに変えられるようにするか。** 案: 列だけ用意し、当面は全法人で同じ役割。

## 5. 影響範囲
- 段階1は**足すだけ**: 新しい表1つ・関数4つ・hq_corps のビュー化。既存の画面・RLS・日報・ダッシュボードは変わらない。
- 画面: 段階1ではなし（本部の確認用に、所属の一覧を見る画面は段階2で検討）。

## 6. 進め方・承認ポイント
1. 設計書の確認（本書）→ 社長の回答（§4）
2. SQL作成（足すだけ）＋ロールバックSQL＋テスト（取引内・全部取り消し）
3. ドライラン結果（件数のみ）を見せる → **適用の承認**
4. 適用 → 毎朝の差分チェックを開始 → 結果確認
5. 段階2（RLSを関数に切り替え）は、表ごとに別の承認

## 7. ロールバック
- user_corporations と関数を drop、hq_corps は名前を戻す。既存データは変更していないので、戻しても影響なし。
