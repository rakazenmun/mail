create schema if not exists wnbase_mail;
revoke all on schema wnbase_mail from public, anon, authenticated;

create table wnbase_mail.mailboxes (
  clerk_user_id text primary key,
  address text unique not null check (address ~ '^[a-z0-9_][a-z0-9_.+-]*@wnbase\.com$'),
  enabled boolean not null default true,
  forward_to text check (forward_to ~* '^[^@[:space:]]+@gmail\.com$')
);

create table wnbase_mail.messages (
  id uuid primary key default gen_random_uuid(),
  mailbox text not null references wnbase_mail.mailboxes(address),
  folder text not null check (folder in ('inbox', 'sent')),
  delivery_key text not null,
  from_address text not null,
  recipients text[] not null,
  subject text not null,
  body text not null,
  reply_to text,
  message_id text,
  refs text,
  attachments jsonb not null default '[]',
  forward_to text,
  forwarded_at timestamptz,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  unique (mailbox, folder, delivery_key)
);

create index wnbase_mail_message_list on wnbase_mail.messages (mailbox, folder, created_at desc, id desc);

alter table wnbase_mail.mailboxes enable row level security;
alter table wnbase_mail.messages enable row level security;

insert into storage.buckets (id, name, public)
values ('wnbase-mail-private', 'wnbase-mail-private', false)
on conflict (id) do nothing;
