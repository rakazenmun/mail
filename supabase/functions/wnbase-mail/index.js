import { Buffer } from "node:buffer";
import { randomInt, randomUUID } from "node:crypto";
import postgres from "npm:postgres@3.4.7";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@6.1.3";
import { Webhook } from "npm:standardwebhooks@1.0.0";
import { convert } from "npm:html-to-text@9.0.5";

const env = (name) => Deno.env.get(name);
const origin = env("MAIL_ORIGIN");
const issuer = env("CLERK_ISSUER");
const jwks = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
const sql = postgres(env("MAIL_DATABASE_URL") || env("SUPABASE_DB_URL"), {
  prepare: false, max: 1, idle_timeout: 20, connect_timeout: 10,
});
const storage = env("SUPABASE_URL") + "/storage/v1/object";
const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
const cors = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Vary": "Origin",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (data, status = 200) => Response.json(data, { status, headers: cors });
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const address = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const messageId = /^<[^<>\s\x00-\x1f]+>$/;
const bareAddress = (value) => {
  const clean = String(value ?? "").trim();
  const candidate = (clean.match(/<([^<>]+)>$/)?.[1] ?? clean).trim().toLowerCase();
  return address.test(candidate) ? candidate : null;
};
const getHeader = (headers, name) =>
  Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];

async function resend(path, body, key) {
  const headers = { Authorization: "Bearer " + env("RESEND_API_KEY") };
  if (body) headers["Content-Type"] = "application/json";
  if (key) headers["Idempotency-Key"] = key;
  const response = await fetch("https://api.resend.com" + path, {
    method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    console.error("Resend request failed", response.status);
    throw new HttpError(response.status === 429 ? 429 : 502, "Resend could not process the request.");
  }
  return await response.json();
}

async function findMailbox(userId) {
  const [mailbox] = await sql`select address, enabled from wnbase_mail.mailboxes
    where clerk_user_id = ${userId}`;
  return mailbox;
}

async function claimMailbox(userId, mailboxAddress) {
  const [created] = await sql`insert into wnbase_mail.mailboxes (clerk_user_id, address)
    values (${userId}, ${mailboxAddress}) on conflict do nothing returning address, enabled`;
  return created ?? await findMailbox(userId);
}

async function provisionMailbox(claims) {
  if (!Object.hasOwn(claims, "wnbase_username")) {
    throw new HttpError(503, "Mailbox setup is waiting for your Clerk session to refresh. Try signing in again.");
  }
  const username = String(claims.wnbase_username ?? "").toLowerCase();
  if (/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(username) &&
      /^[a-z0-9_]/.test(username) && username.length <= 64) {
    const mailbox = await claimMailbox(claims.sub, username + "@wnbase.com");
    if (mailbox) return mailbox;
  }

  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(claims.sub));
  const suffix = Buffer.from(hash).toString("hex").slice(0, 24);
  const mailbox = await claimMailbox(claims.sub, "member+" + suffix + "@wnbase.com");
  if (!mailbox) throw new HttpError(409, "Could not assign a mailbox address.");
  return mailbox;
}

async function mailboxFor(request, provision) {
  const token = request.headers.get("Authorization")?.match(/^Bearer (\S+)$/)?.[1];
  let claims;
  try {
    if (!token) throw new Error("Missing token");
    ({ payload: claims } = await jwtVerify(token, jwks, {
      issuer, algorithms: ["RS256"], requiredClaims: ["exp", "sub", "sid", "nbf", "azp"],
    }));
    if (claims.azp !== origin || (claims.sts && claims.sts !== "active")) throw new Error("Session");
  } catch {
    throw new HttpError(401, "Please sign in again.");
  }
  const existing = await findMailbox(claims.sub);
  const mailbox = existing ?? (provision ? await provisionMailbox(claims) : null);
  if (!mailbox?.enabled) throw new HttpError(403, "Your account has no active mailbox.");
  return mailbox.address;
}

async function readMessage(mailbox, id) {
  if (!uuid.test(id ?? "")) throw new HttpError(404, "Message unavailable.");
  const [message] = await sql`select id, folder, from_address, recipients, subject, body, reply_to,
    message_id, refs, attachments, created_at, read_at, trashed_at from wnbase_mail.messages
    where id = ${id} and mailbox = ${mailbox}`;
  if (!message) throw new HttpError(404, "Message unavailable.");
  return message;
}

function attachmentObject(key) {
  return "wnbase-mail-private/" + key;
}

async function storageRequest(path, options = {}) {
  const response = await fetch(storage + "/" + path, {
    ...options,
    headers: { Authorization: "Bearer " + serviceKey, ...options.headers },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new HttpError(502, "Attachment storage is unavailable.");
  return response;
}

async function attachmentDownload(mailbox, id, attachmentId) {
  const message = await readMessage(mailbox, id);
  const attachment = message.attachments.find((item) => item.id === attachmentId);
  if (!attachment) throw new HttpError(404, "Attachment unavailable.");
  const response = await storageRequest("authenticated/" + attachmentObject(attachment.path));
  return new Response(response.body, { headers: {
    ...cors, "Content-Type": "application/octet-stream", "Content-Disposition": "attachment",
  } });
}

async function moveMessage(mailbox, id, trash) {
  if (!uuid.test(id ?? "")) throw new HttpError(404, "Message unavailable.");
  const [message] = await sql`update wnbase_mail.messages
    set trashed_at = case when ${trash} then coalesce(trashed_at, now()) else null end
    where id = ${id} and mailbox = ${mailbox}
    returning folder, trashed_at`;
  if (!message) throw new HttpError(404, "Message unavailable.");
  return message;
}

async function listMessages(mailbox, params) {
  const requested = params.get("folder");
  const folder = requested === "sent" || requested === "trash" ? requested : "inbox";
  const folderFilter = folder === "trash" ? sql`trashed_at is not null`
    : sql`folder = ${folder} and trashed_at is null`;
  const term = (params.get("q") ?? "").slice(0, 160).trim();
  const cursor = params.get("before");
  if (cursor && !uuid.test(cursor)) throw new HttpError(400, "Invalid page cursor.");
  const search = term ? sql`and (
    strpos(lower(from_address || ' ' || array_to_string(recipients, ' ') || ' ' || subject), lower(${term})) > 0
    or strpos(lower(body), lower(${term})) > 0)` : sql``;
  const page = cursor ? sql`and (created_at, id) < (
    select created_at, id from wnbase_mail.messages
    where id = ${cursor} and mailbox = ${mailbox})` : sql``;
  const rows = await sql`select id, folder, from_address, recipients, subject, left(body, 180) as preview,
    read_at, created_at from wnbase_mail.messages where mailbox = ${mailbox} and ${folderFilter}
    ${search} ${page} order by created_at desc, id desc limit 41`;
  const messages = rows.slice(0, 40);
  return { folder, messages, next: rows.length > 40 ? messages.at(-1).id : null };
}

async function sendMessage(mailbox, input) {
  const { id, replyId, forwardId } = input;
  const subject = String(input.subject ?? "").trim();
  const body = String(input.body ?? "");
  const to = Array.isArray(input.to) ? [...new Set(input.to.map(bareAddress))] : [];
  if (!uuid.test(id ?? "") || !to.length || to.length > 10 || to.includes(null) ||
      (replyId && forwardId) || !subject || subject.length > 260 || /[\r\n]/.test(subject) || !body.trim() || body.length > 100_000) {
    throw new HttpError(400, "Enter a valid recipient, subject, and message.");
  }
  const [existing] = await sql`select id from wnbase_mail.messages where
    mailbox = ${mailbox} and folder = 'sent' and delivery_key = ${id}`;
  if (existing) return existing;

  const headers = {};
  if (replyId) {
    const original = await readMessage(mailbox, replyId);
    if (original.folder === "inbox" && messageId.test(original.message_id ?? "")) {
      headers["In-Reply-To"] = original.message_id;
      headers.References = [...new Set([
        ...(original.refs ?? "").split(/\s+/).filter((part) => messageId.test(part)).slice(-15),
        original.message_id,
      ])].join(" ");
    }
  }
  const source = forwardId ? await readMessage(mailbox, forwardId) : null;
  const files = await forwardAttachments(source?.attachments ?? []);
  await resend("/emails", {
    from: mailbox, reply_to: mailbox, to, subject, text: body, headers,
    ...(files.length ? { attachments: files } : {}),
  }, "send/" + mailbox + "/" + id);
  const [sent] = await sql`insert into wnbase_mail.messages
    (mailbox, folder, delivery_key, from_address, recipients, subject, body, attachments, read_at)
    values (${mailbox}, 'sent', ${id}, ${mailbox}, ${to}, ${subject}, ${body},
      ${sql.json(source?.attachments ?? [])}, now())
    on conflict (mailbox, folder, delivery_key) do update set delivery_key = excluded.delivery_key
    returning id`;
  return sent;
}

async function attachmentList(emailId) {
  const all = [];
  let next = "";
  do {
    const page = await resend("/emails/receiving/" + emailId + "/attachments?limit=100" + next);
    all.push(...page.data);
    next = page.has_more ? "&after=" + encodeURIComponent(page.data.at(-1).id) : "";
  } while (next);
  return all;
}

async function storeAttachments(emailId, items) {
  const saved = [];
  for (const item of items) {
    const path = emailId + "/" + encodeURIComponent(item.id);
    const file = await fetch(item.download_url, { signal: AbortSignal.timeout(30_000) });
    if (!file.ok) throw new HttpError(502, "Resend attachment unavailable.");
    await storageRequest(attachmentObject(path), {
      method: "POST",
      body: file.body,
      duplex: "half",
      headers: { "Content-Type": "application/octet-stream", "x-upsert": "true" },
    });
    saved.push({ id: item.id, name: item.filename || "attachment", size: item.size, path });
  }
  return saved;
}

async function forwardAttachments(attachments) {
  const files = [];
  for (const attachment of attachments) {
    const file = await storageRequest("authenticated/" + attachmentObject(attachment.path));
    files.push({
      filename: attachment.name,
      content: Buffer.from(await file.arrayBuffer()).toString("base64"),
    });
  }
  return files;
}

async function forwardingSettings(mailbox) {
  const [settings] = await sql`select m.forward_to, v.destination as pending
    from wnbase_mail.mailboxes m left join wnbase_mail.forwarding_verifications v
      on v.mailbox = m.address and v.requested_at > now() - interval '15 minutes' and v.attempts < 5
    where m.address = ${mailbox}`;
  return settings;
}

async function forwardingCodeHash(mailbox, code) {
  const bytes = new TextEncoder().encode(mailbox + ":" + code);
  return Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
}

async function requestForwarding(mailbox, input) {
  const destination = bareAddress(input.address);
  if (!destination?.endsWith("@gmail.com")) throw new HttpError(400, "Enter a Gmail address.");
  const code = String(randomInt(10000000, 100000000));
  const hash = await forwardingCodeHash(mailbox, code);
  const [challenge] = await sql`insert into wnbase_mail.forwarding_verifications (mailbox, destination, code_hash)
    values (${mailbox}, ${destination}, ${hash})
    on conflict (mailbox) do update set destination = excluded.destination, code_hash = excluded.code_hash,
      requested_at = now(), attempts = 0
      where wnbase_mail.forwarding_verifications.requested_at <= now() - interval '60 seconds'
    returning mailbox`;
  if (!challenge) throw new HttpError(429, "Wait one minute before requesting another code.");

  try {
    await resend("/emails", {
      from: mailbox, to: [destination], subject: "WNBase Mail forwarding verification",
      text: "Your WNBase Mail forwarding code is " + code + ". It expires in 15 minutes.",
    }, "verify-forwarding/" + randomUUID());
  } catch (error) {
    await sql`delete from wnbase_mail.forwarding_verifications where mailbox = ${mailbox} and code_hash = ${hash}`;
    throw error;
  }
  return await forwardingSettings(mailbox);
}

async function verifyForwarding(mailbox, input) {
  const code = String(input.code ?? "").trim();
  if (!/^\d{8}$/.test(code)) throw new HttpError(400, "Enter the eight-digit code.");
  const hash = await forwardingCodeHash(mailbox, code);
  const verified = await sql.begin(async (tx) => {
    const [challenge] = await tx`update wnbase_mail.forwarding_verifications set attempts = attempts + 1
      where mailbox = ${mailbox} and attempts < 5 and requested_at > now() - interval '15 minutes'
      returning destination, code_hash`;
    if (challenge?.code_hash !== hash) return false;
    await tx`update wnbase_mail.mailboxes set forward_to = ${challenge.destination} where address = ${mailbox}`;
    await tx`delete from wnbase_mail.forwarding_verifications where mailbox = ${mailbox}`;
    return true;
  });
  if (!verified) throw new HttpError(400, "The code is incorrect or expired.");
  return await forwardingSettings(mailbox);
}

async function disableForwarding(mailbox) {
  await sql.begin(async (tx) => {
    await tx`delete from wnbase_mail.forwarding_verifications where mailbox = ${mailbox}`;
    await tx`update wnbase_mail.mailboxes set forward_to = null where address = ${mailbox}`;
  });
  return await forwardingSettings(mailbox);
}

async function receive(request) {
  const secret = env("RESEND_WEBHOOK_SECRET");
  if (!secret) throw new HttpError(503, "The receiving webhook is not configured.");
  const headers = Object.fromEntries(["id", "timestamp", "signature"].map((name) => [
    "webhook-" + name,
    request.headers.get("webhook-" + name) ?? request.headers.get("svix-" + name) ?? "",
  ]));
  const raw = await request.text();
  let event;
  try {
    event = new Webhook(secret.replace(/^whsec_/, "")).verify(raw, headers);
  } catch {
    throw new HttpError(401, "Invalid webhook signature.");
  }
  if (event.type !== "email.received") return json({ ok: true });
  const emailId = event.data.email_id;
  if (!uuid.test(emailId)) throw new HttpError(400, "Invalid email ID.");
  const email = await resend("/emails/receiving/" + emailId);
  if (getHeader(email.headers, "x-wnbase-forwarded") === "1") return json({ ok: true });

  const deliveredTo = [...new Set((event.data.to ?? []).map(bareAddress).filter(Boolean))];
  const testDomain = env("MAIL_TEST_DOMAIN");
  const domain = "wnbase.com";
  const targets = deliveredTo.map((recipient) => {
    const [name, host] = recipient.split("@");
    return host === testDomain ? name + "@" + domain : recipient;
  });
  if (!targets.length) return json({ ok: true });
  const mailboxes = await sql`select address, forward_to from wnbase_mail.mailboxes
    where enabled and address = any(${targets})`;
  if (!mailboxes.length) return json({ ok: true });

  const body = email.text || (email.html ? convert(email.html, {
    wordwrap: false, selectors: [{ selector: "img", format: "skip" }],
  }) : "");
  const subject = email.subject || "(No subject)";
  const sender = getHeader(email.headers, "from") || email.from;
  const replyTo = bareAddress(email.reply_to?.[0]) ?? bareAddress(email.from);
  const [cached] = await sql`select attachments from wnbase_mail.messages
    where folder = 'inbox' and delivery_key = ${emailId} limit 1`;
  const attachments = cached?.attachments ?? await storeAttachments(
    emailId, email.attachments?.length ? await attachmentList(emailId) : [],
  );
  let forwardedFiles;
  let forwardFailed = false;

  for (const mailbox of mailboxes) {
    const [entry] = await sql`insert into wnbase_mail.messages
      (mailbox, folder, delivery_key, from_address, recipients, subject, body, reply_to,
       message_id, refs, attachments, forward_to)
      values (${mailbox.address}, 'inbox', ${emailId}, ${sender}, ${email.to ?? []},
        ${subject}, ${body}, ${replyTo}, ${email.message_id ?? null},
        ${getHeader(email.headers, "references") ?? null}, ${sql.json(attachments)}, ${mailbox.forward_to})
      on conflict (mailbox, folder, delivery_key) do update set delivery_key = excluded.delivery_key
      returning id, forward_to, forwarded_at`;
    if (!entry.forward_to || entry.forwarded_at || entry.forward_to !== mailbox.forward_to) continue;

    try {
      forwardedFiles ??= await forwardAttachments(attachments);
      const payload = {
        from: mailbox.address, to: [entry.forward_to],
        subject: ("Fwd: " + subject.replace(/[\r\n]/g, " ")).slice(0, 260),
        text: "From: " + sender + "\nTo: " + (email.to ?? []).join(", ") + "\n\n" + body,
        headers: { "X-WNBase-Forwarded": "1", "Auto-Submitted": "auto-generated" },
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(forwardedFiles.length ? { attachments: forwardedFiles } : {}),
      };
      await resend("/emails", payload, "forward/" + entry.id);
      await sql`update wnbase_mail.messages set forwarded_at = now() where id = ${entry.id}`;
    } catch (error) {
      console.error("Forwarding failed", entry.id, error.name);
      forwardFailed = true;
    }
  }
  return forwardFailed ? json({ error: "Delivery saved. Forwarding will retry." }, 503) : json({ ok: true });
}

Deno.serve(async (request) => {
  try {
    const { pathname, searchParams } = new URL(request.url);
    const path = pathname.replace(/^\/(?:functions\/v1\/)?wnbase-mail(?=\/|$)/, "");
    const method = request.method;
    if (path === "/webhook" && method === "POST") return await receive(request);
    if (request.headers.get("Origin") !== origin) throw new HttpError(403, "Origin denied.");
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const openingMailbox = path === "/me" && method === "GET";
    const mailbox = await mailboxFor(request, openingMailbox);
    if (openingMailbox) return json({ mailbox, features: { mailboxActions: true } });
    if (path === "/messages" && method === "GET") return json(await listMessages(mailbox, searchParams));
    if (path === "/send" && method === "POST") return json(await sendMessage(mailbox, await request.json()));
    if (path === "/forwarding" && method === "GET") return json(await forwardingSettings(mailbox));
    if (path === "/forwarding/request" && method === "POST") return json(await requestForwarding(mailbox, await request.json()));
    if (path === "/forwarding/verify" && method === "POST") return json(await verifyForwarding(mailbox, await request.json()));
    if (path === "/forwarding/disable" && method === "POST") return json(await disableForwarding(mailbox));
    const parts = path.split("/");
    if (parts[1] === "messages" && parts[2]) {
      if (parts.length === 3 && method === "GET") return json(await readMessage(mailbox, parts[2]));
      if (parts.length === 4 && method === "POST" && ["trash", "restore"].includes(parts[3])) {
        return json(await moveMessage(mailbox, parts[2], parts[3] === "trash"));
      }
      if (parts[3] === "attachments" && parts.length === 5 && method === "GET") {
        return await attachmentDownload(mailbox, parts[2], parts[4]);
      }
      if (parts[3] === "read" && parts.length === 4 && method === "POST" && uuid.test(parts[2])) {
        await sql`update wnbase_mail.messages set read_at = coalesce(read_at, now())
          where id = ${parts[2]} and mailbox = ${mailbox} and folder = 'inbox'`;
        return json({ ok: true });
      }
    }
    return json({ error: "Route unavailable." }, 404);
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    if (error instanceof SyntaxError) return json({ error: "Malformed request." }, 400);
    console.error("Mail request failed", error.name, error.code ?? "");
    return json({ error: "Mail is temporarily unavailable." }, 500);
  }
});
