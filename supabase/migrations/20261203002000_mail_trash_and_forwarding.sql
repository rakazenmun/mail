alter table wnbase_mail.messages
  add column trashed_at timestamptz;

create index wnbase_mail_trash_list
  on wnbase_mail.messages (mailbox, created_at desc, id desc)
  where trashed_at is not null;

create table wnbase_mail.forwarding_verifications (
  mailbox text primary key references wnbase_mail.mailboxes(address),
  destination text not null,
  code_hash text not null,
  requested_at timestamptz not null default now(),
  attempts integer not null default 0
);

alter table wnbase_mail.forwarding_verifications enable row level security;
