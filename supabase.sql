-- Bereits per Konnektor im Supabase-Projekt plexia-server angewendet. Nur nötig, wenn du ein eigenes Projekt nutzt.
-- Im Supabase SQL Editor ausführen.
create table if not exists public.w_favorites (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  video_path text not null,
  created_at timestamptz default now(),
  primary key (user_id, video_path)
);

create table if not exists public.w_progress (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  video_path text not null,
  seconds real not null default 0,
  duration real not null default 0,
  updated_at timestamptz default now(),
  primary key (user_id, video_path)
);

alter table public.w_favorites enable row level security;
alter table public.w_progress enable row level security;

create policy "w own favorites" on public.w_favorites
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "w own progress" on public.w_progress
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
