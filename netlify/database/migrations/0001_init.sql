-- Every shared record is one row. rev goes up with each change, so a station
-- PC only has to ask for what changed since the rev it already has.
create sequence rev_seq;
create table docs (
  col text not null,
  id text not null,
  data jsonb,
  rev bigint not null,
  deleted boolean not null default false,
  primary key (col, id)
);
create unique index docs_rev on docs (rev);
create index docs_live on docs (rev) where col = 'units' and not deleted and (data->>'open') = 'true';
create index docs_created on docs ((data->>'createdAt'), id) where col = 'units' and not deleted;
create index docs_enclosure on docs ((data->>'enclosure')) where col = 'units' and not deleted;

-- Saves already done, so a save repeated after a lost reply is not done twice.
create table applied (id text primary key, at timestamptz not null default now());
create index applied_at on applied (at);

create table logins (name text primary key, salt text not null, hash text not null);
create table sessions (token_hash text primary key, name text not null references logins(name), expires_at timestamptz not null);
create table login_fails (ip text not null, at timestamptz not null default now());
create index login_fails_ip on login_fails (ip, at);
