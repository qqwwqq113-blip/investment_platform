create table if not exists public.market_observations (
  series_id text not null,
  observed_on date not null,
  value numeric not null,
  source text not null default 'FRED',
  cached_at timestamptz not null default now(),
  primary key (series_id, observed_on)
);

create table if not exists public.market_series_status (
  series_id text primary key,
  source text not null default 'FRED',
  last_success_at timestamptz,
  latest_observation_date date,
  last_error text,
  updated_at timestamptz not null default now()
);

create index if not exists market_observations_series_date_idx
  on public.market_observations (series_id, observed_on desc);

alter table public.market_observations enable row level security;
alter table public.market_series_status enable row level security;

comment on table public.market_observations is 'Service-role-only FRED observation cache for Market Intelligence.';
comment on table public.market_series_status is 'Service-role-only refresh health for Market Intelligence series.';
