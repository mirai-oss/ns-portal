-- 2026-12-25 お店×媒体: 「載せていない」だけでなく「載せている」も人が決められるようにする（手がかりが無い媒体は、画面では「載せていない」として扱うため）
alter table public.crs_media_unused add column if not exists used boolean not null default false;
comment on column public.crs_media_unused.used is 'false=この看板は、この媒体に載せていない／true=載せている（どちらも人が決めた物。行が無ければ、つながり・ID・広告費の記録から自動で判定）';
