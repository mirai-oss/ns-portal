// 集客: Instagram連携の戻りと、Metaからの通知（2026-12-24）
// Instagramがブラウザごと戻す・Metaのサーバーが呼ぶため Authorization が付かない → verify_jwt=false。
// 代わりに、戻り（GET）は state（本人に結び付いた使い捨て・10分）と権限・許可範囲、通知（POST）は signed_request の署名を確かめる。
// デプロイ: npx supabase functions deploy ig-oauth-callback --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
import { svc } from "../_shared/gbp.ts";
import { callback } from "./core.ts";

Deno.serve((req: Request) => callback(svc(), req));
