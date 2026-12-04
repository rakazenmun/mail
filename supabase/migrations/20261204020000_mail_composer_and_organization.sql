begin;
alter table wnbase_mail.messages
  add column if not exists cc text[] not null default '{}',
  add column if not exists bcc text[] not null default '{}',
  add column if not exists archived_at timestamptz;

create table if not exists wnbase_mail.drafts (
  mailbox text not null references wnbase_mail.mailboxes(address),
  id uuid not null,
  revision integer not null default 1,
  payload jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (mailbox, id)
);
create index if not exists wnbase_mail_drafts_updated on wnbase_mail.drafts (mailbox, updated_at desc, id desc);
alter table wnbase_mail.drafts enable row level security;

create table if not exists wnbase_mail.action_undo (
  mailbox text not null references wnbase_mail.mailboxes(address),
  id uuid not null default gen_random_uuid(),
  action text not null,
  changes jsonb not null,
  expires_at timestamptz not null default (now() + interval '5 minutes'),
  primary key (mailbox, id)
);
alter table wnbase_mail.action_undo enable row level security;
commit;
