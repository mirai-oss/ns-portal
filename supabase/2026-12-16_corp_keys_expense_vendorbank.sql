-- 24番 F② 組1【下書き・未適用】: 経費申請（expense_requests）と取引先の口座（vendor_bank_accounts）に「法人の制限つきの鍵」を足す（読むときだけ・足すだけ）。
-- 設計書 段階2 §3 と同じ形（担当Aの tenant_gate_kd_* と同じ: restrictive・select・authenticated）。既存の鍵は1本も変えない。
-- 見える範囲: 会社が空の行は今と同じに見せる（12/16 司令塔の決定）／自分の申請・自分が承認者の申請は、会社に関係なく今までどおり見える／それ以外は、その人が扱う会社（my_corp_ids）の行だけ。
-- 書く（insert/update/delete）側は変えない（経費の提出・承認は、会社つきの窓口 *_c の中で確認する）。
begin;
create policy tenant_gate_expense_requests on public.expense_requests as restrictive for select to authenticated
  using (corporation_id is null or corporation_id in (select public.my_corp_ids()) or applicant_id = auth.uid() or approver_id = auth.uid());
create policy tenant_gate_vendor_bank_accounts on public.vendor_bank_accounts as restrictive for select to authenticated
  using (corporation_id is null or corporation_id in (select public.my_corp_ids()));
update public.tenant_scope_registry set scope = 'corp', status = 'gate_applied', updated_at = now(),
  note = '波1。会社が空の行・自分の申請/承認は今まで通り見える（12/16）' where table_name in ('expense_requests', 'vendor_bank_accounts');
commit;
