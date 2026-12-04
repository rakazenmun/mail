import { clerkPublishableKey, mailApi } from "./config.mjs";

const byId = (id) => document.getElementById(id);
const folderButtons = [...document.querySelectorAll("[data-folder]")];
const editor = byId("editor");
const settings = byId("settings");
const state = {
  clerk: null, address: "", folder: "inbox", messages: [], next: null, selected: null,
  current: null, photo: "", composerTools: false, marked: new Set(), mailboxActions: false, listVersion: 0, detailVersion: 0, draft: null, sending: false,
};
let searchTimer;
let noticeTimer;
let draftTimer;
let undoId;
let bulkBusy = false;
let attachmentReads = 0;
let signingOut = false;
let signInMounted = false;
const homeUrl = location.origin + location.pathname;
const signedOutUrl = homeUrl + "?signed-out=1";

function makeNode(tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}

function loadScript(src, key) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.crossOrigin = "anonymous";
    script.src = src;
    if (key) script.dataset.clerkPublishableKey = key;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Clerk sign-in could not load."));
    document.head.append(script);
  });
}

async function api(path, options = {}) {
  const token = await state.clerk.session?.getToken();
  if (!token) throw new Error("Please sign in again.");
  const headers = { Authorization: "Bearer " + token };
  if (options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(mailApi.replace(/\/$/, "") + path, {
    ...options, headers, cache: "no-store",
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || "Mail is temporarily unavailable.");
  }
  return response;
}

async function get(path, options = {}) {
  return await (await api(path, options)).json();
}

function notify(message, undo = null) {
  clearTimeout(noticeTimer);
  const output = byId("notice");
  byId("notice-text").textContent = message;
  undoId = undo;
  byId("undo").hidden = !undo;
  output.hidden = false;
  noticeTimer = setTimeout(() => { output.hidden = true; }, undo ? 15000 : 5500);
}

function displayName(address) {
  return address.match(/^(.+)\s+<[^<>]+>$/)?.[1].replace(/^"|"$/g, "") || address;
}

function shortTime(timestamp) {
  const date = new Date(timestamp);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(undefined, today
    ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric" });
}

function renderList(status) {
  const panel = byId("messages");
  if (status || !state.messages.length) {
    const empty = status || (byId("search").value.trim() ? "No matching messages." : "No messages yet.");
    panel.replaceChildren(makeNode("p", empty, "empty"));
  } else {
    panel.replaceChildren(...state.messages.map((item) => {
      const button = makeNode("button", "", "row");
      button.type = "button";
      button.dataset.messageId = item.id;
      button.setAttribute("aria-pressed", item.id === state.selected);
      button.classList.toggle("unread", ["inbox", "all"].includes(state.folder) && !(item.all_read ?? item.read_at));
      const who = state.folder === "drafts" ? "To: " + (item.draft_to || "(No recipients)") : (item.folder ?? state.folder) === "sent" ? "To: " + item.recipients.join(", ") : displayName(item.from_address);
      const time = makeNode("time", shortTime(item.created_at));
      time.dateTime = item.created_at;
      if (item.thread_count > 1) time.prepend(makeNode("span", item.thread_count, "thread-count"));
      button.append(makeNode("span", who, "row-person"), time,
        makeNode("span", item.subject || "(No subject)", "row-subject"), makeNode("span", item.preview, "preview"));
      if (!canBulk()) return button;
      const row = makeNode("div", "", "selectable-row");
      const check = makeNode("input", "");
      check.type = "checkbox";
      check.checked = state.marked.has(item.id);
      check.setAttribute("aria-label", "Select " + (item.subject || "conversation"));
      check.addEventListener("change", () => {
        if (check.checked && state.marked.size >= 40) {
          check.checked = false;
          notify("Select up to 40 conversations.");
        } else if (check.checked) state.marked.add(item.id);
        else state.marked.delete(item.id);
        syncBulk();
      });
      row.append(check, button);
      return row;
    }));
  }
  syncBulk();
  byId("more").hidden = Boolean(status) || !state.next;
}

function selectRow() {
  for (const row of byId("messages").querySelectorAll(".row")) {
    row.setAttribute("aria-pressed", row.dataset.messageId === state.selected);
  }
}

async function refresh(loadMore = false, background = false) {
  const version = ++state.listVersion;
  const params = new URLSearchParams({ folder: state.folder, q: byId("search").value.trim() });
  if (loadMore) params.set("before", state.next);
  byId("refresh").disabled = true;
  byId("more").disabled = true;
  if (!background && !loadMore && !state.messages.length) renderList("Loading messages…");
  try {
    const page = await get((state.folder === "drafts" ? "/drafts?" : "/messages?") + params);
    if (version !== state.listVersion) return;
    if (background && JSON.stringify(state.messages) === JSON.stringify(page.messages) &&
        state.next === page.next) return;
    state.messages = loadMore ? [...state.messages, ...page.messages] : page.messages;
    state.next = page.next;
    renderList();
  } catch (error) {
    if (version !== state.listVersion || background) return;
    if (loadMore) notify(error.message);
    else renderList(error.message);
  } finally {
    if (version === state.listVersion) {
      byId("refresh").disabled = false;
      byId("more").disabled = false;
    }
  }
}

function closeReader(restoreFocus = false) {
  const previous = state.selected;
  ++state.detailVersion;
  state.selected = null;
  state.current = null;
  byId("mail").classList.remove("reading");
  byId("message").hidden = true;
  byId("reading-status").hidden = false;
  byId("reading-status").textContent = "Select a message to read it.";
  selectRow();
  if (restoreFocus && previous) document.querySelector('[data-message-id="' + CSS.escape(previous) + '"]')?.focus();
}

function showConversation(message) {
  const entries = (message.thread ?? []).filter((item) => item.id !== message.id && typeof item.body === "string");
  entries.push(message);
  entries.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  byId("conversation-messages").replaceChildren(...entries.map((item) => {
    const card = makeNode("section", "", "conversation-card");
    const header = makeNode("div", "", "message-header");
    const address = makeNode("div", "", "message-addresses");
    const sender = item.folder === "sent" ? "You" : displayName(item.from_address);
    if (item.folder === "sent" && state.photo) {
      const avatar = makeNode("img", "", "mail-avatar");
      avatar.src = state.photo;
      avatar.alt = "";
      header.append(avatar);
    }
    address.append(makeNode("strong", sender),
      makeNode("div", "To: " + (item.recipients.join(", ") || state.address), "muted"));
    if (item.cc?.length) address.append(makeNode("div", "Cc: " + item.cc.join(", "), "muted"));
    if (item.folder === "sent" && item.bcc?.length) {
      address.append(makeNode("div", "Bcc: " + item.bcc.join(", "), "muted"));
    }
    const time = makeNode("time", new Date(item.created_at).toLocaleString(undefined, {
      dateStyle: "medium", timeStyle: "short",
    }), "muted");
    time.dateTime = item.created_at;
    header.append(address, time);
    card.append(header, makeNode("div", item.body, "body"));
    const files = makeNode("ul", "", "attachments");
    for (const attachment of item.attachments) {
      const entry = makeNode("li", "");
      const button = makeNode("button", attachment.name, "outline");
      button.addEventListener("click", () => download(item.id, attachment, button));
      entry.append(button);
      files.append(entry);
    }
    if (files.childElementCount) card.append(files);
    const actions = makeNode("div", "", "message-actions");
    const action = (label, handler) => {
      const button = makeNode("button", label, "outline");
      button.addEventListener("click", () => handler(button));
      actions.append(button);
    };
    if (!item.trashed_at && item.folder === "inbox" && item.reply_to) {
      action("Reply", () => compose(item, "reply"));
      if (state.composerTools && replyAllRecipients(item).length) {
        action("Reply All", () => compose(item, "reply-all"));
      }
    }
    if (state.mailboxActions) {
      if (!item.trashed_at) action("Forward", () => compose(item, "forward"));
      if (state.composerTools && !item.trashed_at && item.folder === "inbox") {
        action(item.archived_at ? "Move to Inbox" : "Archive",
          () => applyAction(item.archived_at ? "unarchive" : "archive", [item.id]));
        action("Mark unread", () => applyAction("unread", [item.id]));
      }
      action(item.trashed_at ? "Restore" : "Move to Trash", (button) => {
        if (state.composerTools && !item.trashed_at) return applyAction("trash", [item.id], true);
        return moveMessage(item, button);
      });
    }
    card.append(actions);
    return card;
  }));
}

async function showMessage(id, rowId = id, showLatest = false) {
  const version = ++state.detailVersion;
  state.selected = rowId;
  state.current = null;
  selectRow();
  byId("mail").classList.add("reading");
  byId("reading-status").hidden = false;
  byId("reading-status").textContent = "Opening message…";
  byId("message").hidden = true;
  try {
    const message = await get("/messages/" + id);
    if (version !== state.detailVersion) return;
    state.current = message;
    byId("subject").textContent = message.subject;
    showConversation(message);
    byId("reading-status").hidden = true;
    byId("message").hidden = false;
    const reader = byId("reader");
    reader.scrollTop = showLatest ? reader.scrollHeight : 0;
    if (matchMedia("(max-width: 720px)").matches) byId("back").focus();

    const unread = (message.folder === "inbox" && !message.read_at)
      || message.thread?.some((item) => item.folder === "inbox" && !item.read_at);
    if (!message.trashed_at && unread) {
      await get("/messages/" + id + "/read", { method: "POST" });
      const item = state.messages.find((entry) => entry.id === rowId);
      if (item) {
        item.read_at = new Date().toISOString();
        item.all_read = true;
      }
      document.querySelector('[data-message-id="' + CSS.escape(rowId) + '"]')?.classList.remove("unread");
    }
  } catch (error) {
    if (version !== state.detailVersion) return;
    if (state.current) notify(error.message);
    else byId("reading-status").textContent = error.message;
  }
}

async function download(id, attachment, button) {
  button.disabled = true;
  try {
    const response = await api("/messages/" + id + "/attachments/" + encodeURIComponent(attachment.id));
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = attachment.name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    notify(error.message);
  } finally {
    button.disabled = false;
  }
}

function canBulk() {
  return state.composerTools && ["inbox", "all", "sent"].includes(state.folder);
}

function syncBulk() {
  byId("bulk-toolbar").hidden = !canBulk();
  const total = state.marked.size;
  const available = state.messages.slice(0, 40);
  const select = byId("select-page");
  select.checked = available.length > 0 && available.every((item) => state.marked.has(item.id));
  select.indeterminate = total > 0 && !select.checked;
  select.disabled = bulkBusy || !available.length;
  for (const key of ["archive", "trash", "unread"]) {
    const button = byId("bulk-" + key);
    button.hidden = key !== "trash" && state.folder === "sent";
    button.disabled = bulkBusy || !total;
  }
}

async function applyAction(action, ids, messageOnly = false) {
  if (bulkBusy || !ids.length) return;
  bulkBusy = true;
  syncBulk();
  try {
    const { undo } = await get("/messages/actions", { method: "POST", body: JSON.stringify({ ids, action, messageOnly }) });
    state.marked.clear();
    closeReader();
    const messages = { archive: "Archived.", trash: "Moved to Trash.", unread: "Marked unread.", unarchive: "Moved to Inbox." };
    notify(undo ? messages[action] : "No messages changed.", undo);
    await refresh();
  } catch (error) {
    notify(error.message);
  } finally {
    bulkBusy = false;
    syncBulk();
  }
}

byId("select-page").addEventListener("change", (event) => {
  state.marked = new Set(event.target.checked ? state.messages.slice(0, 40).map((message) => message.id) : []);
  renderList();
});
for (const action of ["archive", "trash", "unread"]) {
  byId("bulk-" + action).addEventListener("click", () => applyAction(action, [...state.marked]));
}
byId("undo").addEventListener("click", async () => {
  const button = byId("undo");
  button.disabled = true;
  try {
    await get("/messages/undo", { method: "POST", body: JSON.stringify({ id: undoId }) });
    notify("Action undone.");
    await refresh();
  } catch (error) {
    notify(error.message);
  } finally {
    button.disabled = false;
  }
});

const draftFields = { to: "to", cc: "cc", bcc: "bcc", "draft-subject": "subject", "draft-body": "body" };
const recipients = (value) => value.split(/[,;]/).map((email) => email.trim()).filter(Boolean);
const emailOnly = (value) => (value.match(/<([^<>]+)>$/)?.[1] ?? value).trim().toLowerCase();

function replyAllRecipients(message) {
  const omit = new Set([emailOnly(state.address), emailOnly(message.reply_to)]);
  const addresses = [...message.recipients, ...(message.cc ?? [])].map(emailOnly).filter((email) => email.includes("@"));
  return [...new Set(addresses)].filter((email) => !omit.has(email));
}

function draftPayload(draft) {
  return { to: draft.to, cc: draft.cc, bcc: draft.bcc, subject: draft.subject, body: draft.body,
    files: draft.files, id: draft.id, replyId: draft.replyId, forwardId: draft.forwardId };
}

function saveDraft(draft = state.draft) {
  clearTimeout(draftTimer);
  if (!draft || !state.composerTools) return Promise.resolve();
  if (draft.saving) return draft.saving;
  if (!draft.dirty) return Promise.resolve();
  draft.saving = (async () => {
    while (draft.dirty && draft === state.draft) {
      draft.dirty = false;
      byId("draft-status").textContent = "Saving…";
      try {
        const saved = await get("/drafts/" + draft.draftId, { method: "POST",
          body: JSON.stringify({ revision: draft.revision, payload: draftPayload(draft) }) });
        draft.revision = saved.revision;
        if (draft === state.draft) byId("draft-status").textContent = "Saved to Drafts";
      } catch (error) {
        draft.dirty = true;
        if (draft === state.draft) byId("draft-status").textContent = "Draft not saved. " + error.message;
        throw error;
      }
    }
  })().finally(() => { draft.saving = null; });
  return draft.saving;
}

function draftChanged() {
  state.draft.id = crypto.randomUUID();
  state.draft.dirty = true;
  byId("draft-status").textContent = "Unsaved changes";
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => void saveDraft().catch(() => {}), 300);
}

function showDraftFiles() {
  byId("draft-files").replaceChildren(...state.draft.files.map((file, index) => {
    const row = makeNode("li", "");
    const size = new Intl.NumberFormat(undefined, { style: "unit", unit: "kilobyte", maximumFractionDigits: 1 });
    row.append(makeNode("span", file.name + " · " + size.format(file.size / 1000)));
    const remove = makeNode("button", "Remove", "outline");
    remove.type = "button";
    remove.setAttribute("aria-label", "Remove " + file.name);
    remove.addEventListener("click", () => {
      state.draft.files = state.draft.files.filter((_, i) => i !== index);
      draftChanged();
      showDraftFiles();
    });
    row.append(remove);
    return row;
  }));
}

function openDraft(draft, mode, fileCount = 0) {
  state.draft = draft;
  byId("editor-title").textContent = { reply: "Reply", "reply-all": "Reply All", forward: "Forward", new: "New message", draft: "Draft" }[mode];
  byId("from").textContent = state.address;
  const photo = byId("from-avatar");
  photo.hidden = !state.photo;
  if (state.photo) photo.src = state.photo;
  else photo.removeAttribute("src");
  for (const [element, key] of Object.entries(draftFields)) byId(element).value = draft[key];
  byId("forward-files").hidden = !draft.forwardId;
  byId("forward-files").textContent = fileCount ? "Includes original attachments (" + fileCount + ")" : "Includes any original attachments.";
  byId("draft-status").textContent = draft.revision ? "Saved to Drafts" : "";
  byId("send-error").textContent = "";
  showDraftFiles();
  editor.showModal();
  byId(draft.replyId ? "draft-body" : "to").focus();
}

function compose(message = null, mode = "new") {
  const replyId = mode.startsWith("reply") ? message.id : null;
  const forwardId = mode === "forward" ? message.id : null;
  let subject = message?.subject ?? "";
  let body = "";
  if (replyId && !/^re:/i.test(subject)) subject = "Re: " + subject;
  if (forwardId) {
    if (!/^fwd:/i.test(subject)) subject = "Fwd: " + subject;
    body = "\n\n---------- Forwarded message ----------\n" +
      "From: " + message.from_address + "\n" +
      "Date: " + new Date(message.created_at).toLocaleString() + "\n" +
      "Subject: " + message.subject + "\n" +
      "To: " + message.recipients.join(", ") + "\n\n" + message.body;
  }
  openDraft({
    replyId, forwardId, id: crypto.randomUUID(), draftId: crypto.randomUUID(), revision: 0,
    to: replyId ? message.reply_to : "", cc: mode === "reply-all" ? replyAllRecipients(message).join(", ") : "",
    bcc: "", subject: subject.slice(0, 260), body: body.slice(0, 100_000), files: [],
  }, mode, message?.attachments.length);
}

let draftOpenVersion = 0;
async function resumeDraft(id) {
  const version = ++draftOpenVersion;
  const owner = state.address;
  try {
    const { payload, revision } = await get("/drafts/" + id);
    if (version === draftOpenVersion && state.address === owner && state.folder === "drafts" && !editor.open) {
      openDraft({ ...payload, draftId: id, revision }, "draft");
    }
  } catch (error) {
    notify(error.message);
  }
}

async function closeDraft(discard = false) {
  const draft = state.draft;
  if (state.sending || attachmentReads || !editor.open) return;
  clearTimeout(draftTimer);
  try {
    await draft?.saving;
    if (discard) {
      if (draft?.revision) await get("/drafts/" + draft.draftId + "/discard", { method: "POST",
        body: JSON.stringify({ revision: draft.revision }) });
    } else await saveDraft(draft);
    state.draft = null;
    editor.close();
    if (state.folder === "drafts") await refresh();
  } catch (error) {
    byId("send-error").textContent = error.message;
  }
}

window.addEventListener("beforeunload", (event) => {
  if (!state.composerTools || !(state.draft?.dirty || state.draft?.saving || attachmentReads)) return;
  event.preventDefault();
  event.returnValue = "";
});

async function addDraftFiles(selected) {
  const draft = state.draft;
  if (!draft || state.sending || attachmentReads || !selected.length) return;
  const files = [...selected];
  const size = [...files, ...draft.files].reduce((sum, file) => sum + file.size, 0);
  if (files.length + draft.files.length > 8 || size > 4 * 1024 * 1024 || files.some((file) => !file.size)) {
    byId("send-error").textContent = "Attach up to 8 nonempty files totaling 4 MiB.";
    return;
  }
  attachmentReads++;
  byId("send").disabled = true;
  try {
    const incoming = await Promise.all(files.map((file) => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name, size: file.size, content: reader.result.split(",")[1] });
      reader.onerror = () => reject(new Error("Could not read " + file.name));
      reader.readAsDataURL(file);
    })));
    if (state.draft !== draft) return;
    draft.files = [...draft.files, ...incoming];
    byId("send-error").textContent = "";
    showDraftFiles();
    draftChanged();
  } catch (error) {
    byId("send-error").textContent = error.message;
  } finally {
    attachmentReads--;
    byId("send").disabled = false;
  }
}

byId("attach-files").addEventListener("change", (event) => {
  void addDraftFiles(event.target.files);
  event.target.value = "";
});
editor.addEventListener("dragover", (event) => {
  if (state.composerTools && event.dataTransfer.types.includes("Files")) event.preventDefault();
});
editor.addEventListener("drop", (event) => {
  if (!state.composerTools || !event.dataTransfer.files.length) return;
  event.preventDefault();
  void addDraftFiles(event.dataTransfer.files);
});

async function moveMessage(message, button) {
  const { id, trashed_at: trashed } = message;
  const currentId = state.current?.id;
  const selected = state.selected;
  const action = trashed ? "restore" : "trash";
  button.disabled = true;
  try {
    const result = await get("/messages/" + id + "/" + action, { method: "POST" });
    if (state.current?.id === currentId) {
      if (currentId === id) closeReader();
      else await showMessage(currentId, selected);
    }
    notify(trashed ? "Restored to " + (result.folder === "sent" ? "Sent." : "Inbox.") : "Moved to Trash.");
    await refresh();
  } catch (error) {
    notify(error.message);
  } finally {
    button.disabled = false;
  }
}

function showForwarding({ forward_to: destination, pending }) {
  byId("forwarding-current").textContent = destination ? "Forwarding to " + destination : "Forwarding is off.";
  byId("forwarding-request").hidden = false;
  byId("forwarding-verify").hidden = !pending;
  byId("forwarding-destination").textContent = pending ? "Verification code sent to " + pending : "Verification code";
  byId("forwarding-address").value = pending || destination || "";
  byId("forwarding-code").value = "";
  byId("disable-forwarding").hidden = !destination;
}

async function updateForwarding(path, input) {
  const owner = state.address;
  const controls = [...settings.querySelectorAll("form button, form input, #disable-forwarding")];
  controls.forEach((control) => { control.disabled = true; });
  byId("forwarding-error").textContent = "";
  try {
    const result = await get("/forwarding" + path, path ? { method: "POST", body: JSON.stringify(input) } : {});
    if (settings.open && owner === state.address) showForwarding(result);
  } catch (error) {
    if (settings.open && owner === state.address) byId("forwarding-error").textContent = error.message;
  } finally {
    controls.forEach((control) => { control.disabled = false; });
  }
}

byId("open-settings").addEventListener("click", () => {
  byId("forwarding-current").textContent = "Loading forwarding settings…";
  byId("forwarding-request").hidden = true;
  byId("forwarding-verify").hidden = true;
  byId("disable-forwarding").hidden = true;
  settings.showModal();
  void updateForwarding("");
});
byId("close-settings").addEventListener("click", () => settings.close());
byId("forwarding-request").addEventListener("submit", (event) => {
  event.preventDefault();
  void updateForwarding("/request", { address: byId("forwarding-address").value });
});
byId("forwarding-verify").addEventListener("submit", (event) => {
  event.preventDefault();
  void updateForwarding("/verify", { code: byId("forwarding-code").value });
});
byId("disable-forwarding").addEventListener("click", () => updateForwarding("/disable", {}));

for (const [element, key] of Object.entries(draftFields)) {
  byId(element).addEventListener("input", (event) => {
    state.draft[key] = event.target.value;
    if (state.composerTools) draftChanged();
    else state.draft.id = crypto.randomUUID();
  });
}

byId("write").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.sending || attachmentReads) return;
  state.sending = true;
  const fields = [...editor.querySelectorAll("button,input,textarea")];
  fields.forEach((field) => { field.disabled = true; });
  byId("send-error").textContent = "";
  byId("send").textContent = "Sending…";
  try {
    const draft = state.draft;
    await saveDraft(draft);
    if (draft !== state.draft) return;
    const sent = await get("/send", { method: "POST", body: JSON.stringify({
      ...draftPayload(draft), draftId: draft.draftId, revision: draft.revision,
      to: recipients(draft.to), cc: recipients(draft.cc), bcc: recipients(draft.bcc),
    }) });
    clearTimeout(draftTimer);
    state.draft = null;
    editor.close();
    notify("Message sent.");
    if (draft.replyId && (draft.replyId === state.current?.id ||
        state.current?.thread?.some((item) => item.id === draft.replyId))) {
      await showMessage(sent.id, state.selected, true);
    }
    if (["sent", "all", "drafts"].includes(state.folder)) await refresh();
  } catch (error) {
    byId("send-error").textContent = error.message;
  } finally {
    fields.forEach((field) => { field.disabled = false; });
    state.sending = false;
    byId("send").textContent = "Send";
  }
});

for (const button of folderButtons) {
  button.addEventListener("click", () => {
    clearTimeout(searchTimer);
    state.folder = button.dataset.folder;
    state.marked.clear();
    ++draftOpenVersion;
    for (const item of folderButtons) item.removeAttribute("aria-current");
    button.setAttribute("aria-current", "page");
    byId("folder-heading").textContent = button.textContent;
    byId("search").value = "";
    state.messages = [];
    state.next = null;
    closeReader();
    void refresh();
  });
}
byId("messages").addEventListener("click", (event) => {
  const row = event.target.closest("[data-message-id]");
  if (row) void (state.folder === "drafts" ? resumeDraft(row.dataset.messageId) : showMessage(row.dataset.messageId));
});
byId("search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  state.marked.clear();
  searchTimer = setTimeout(() => { void refresh(); }, 240);
});
byId("back").addEventListener("click", () => closeReader(true));
byId("refresh").addEventListener("click", () => refresh());
byId("more").addEventListener("click", () => refresh(true));
byId("compose").addEventListener("click", () => compose());
byId("close-editor").addEventListener("click", () => closeDraft());
byId("discard-draft").addEventListener("click", () => closeDraft(true));
editor.addEventListener("cancel", (event) => {
  event.preventDefault();
  void closeDraft();
});
function showSignIn() {
  if (signInMounted) return;
  signInMounted = true;
  byId("continue-sign-in").hidden = true;
  byId("auth-status").hidden = true;
  state.clerk.mountSignIn(byId("sign-in"), {
    routing: "hash", forceRedirectUrl: homeUrl,
  });
}

byId("continue-sign-in").addEventListener("click", () => location.replace(homeUrl));
for (const id of ["sign-out", "auth-sign-out"]) {
  byId(id).addEventListener("click", async () => {
    if (signingOut) return;
    signingOut = true;
    byId("mail").inert = true;
    byId(id).disabled = true;
    try {
      await state.clerk.signOut({ redirectUrl: signedOutUrl });
      location.replace(signedOutUrl);
    } catch {
      const error = "Couldn’t sign out. Please try again.";
      if (byId("mail").hidden) byId("auth-status").textContent = error;
      else notify(error);
      signingOut = false;
      byId("mail").inert = false;
      byId(id).disabled = false;
    }
  });
}

function refreshInbox() {
  if (document.hidden || signingOut || byId("mail").hidden || state.folder !== "inbox" ||
      byId("refresh").disabled || byId("search").value.trim() || state.messages.length > 40) return;
  void refresh(false, true);
}

document.addEventListener("visibilitychange", refreshInbox);
window.addEventListener("focus", refreshInbox);
setInterval(refreshInbox, 30_000);

async function start() {
  if (!clerkPublishableKey || !mailApi) throw new Error("Mailbox setup is incomplete.");
  const frontendHost = atob(clerkPublishableKey.replace(/^pk_(test|live)_/, "")).replace(/\$$/, "");
  if (!/^[a-z0-9.-]+$/i.test(frontendHost)) throw new Error("Clerk configuration is invalid.");
  const cdn = "https://" + frontendHost + "/npm/@clerk/";
  await loadScript(cdn + "ui@1/dist/ui.browser.js");
  await loadScript(cdn + "clerk-js@6/dist/clerk.browser.js", clerkPublishableKey);
  state.clerk = window.Clerk;
  await state.clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
  let sessionId;
  const signedOut = new URLSearchParams(location.search).has("signed-out");
  if (signedOut) {
    byId("auth-status").textContent = "You’re signed out.";
    byId("continue-sign-in").hidden = false;
    return;
  }
  const syncSession = async () => {
    if (signingOut) return;
    const current = state.clerk.session?.id ?? null;
    if (current === sessionId) return;
    const wasSignedIn = Boolean(sessionId);
    sessionId = current;
    if (wasSignedIn) {
      byId("mail").hidden = true;
      byId("auth").hidden = false;
      ++state.listVersion;
      state.messages = [];
      state.next = null;
      state.draft = null;
      state.marked.clear();
      closeReader();
      editor.close();
      settings.close();
      state.address = "";
    }
    if (!current) {
      byId("auth-sign-out").hidden = true;
      showSignIn();
      return;
    }
    if (signInMounted) {
      state.clerk.unmountSignIn(byId("sign-in"));
      signInMounted = false;
    }
    byId("auth-status").hidden = false;
    byId("auth-status").textContent = "Opening your mailbox…";
    try {
      const { mailbox, features } = await get("/me");
      if (current !== sessionId || signingOut) return;
      state.address = mailbox;
      state.mailboxActions = Boolean(features?.mailboxActions);
      state.composerTools = Boolean(features?.composerTools);
      for (const id of ["cc-row", "bcc-row", "compose-attachments", "discard-draft"]) byId(id).hidden = !state.composerTools;
      for (const folder of ["drafts", "all"]) document.querySelector('[data-folder="' + folder + '"]').hidden = !state.composerTools;
      byId("search").placeholder = state.composerTools ? "Search mail · from:, to:, is:unread, has:attachment" : "Search mail";
      byId("open-settings").hidden = !state.mailboxActions;
      document.querySelector('[data-folder="trash"]').hidden = !state.mailboxActions;
      const user = state.clerk.user;
      byId("account-name").textContent = user?.fullName || user?.username || mailbox.split("@")[0];
      const avatar = byId("account-avatar");
      state.photo = user?.imageUrl || "";
      avatar.hidden = !state.photo;
      if (user?.imageUrl) avatar.src = user.imageUrl;
      else avatar.removeAttribute("src");
      byId("mailbox").textContent = mailbox;
      byId("auth").hidden = true;
      byId("mail").hidden = false;
      await refresh();
    } catch (error) {
      if (current !== sessionId || signingOut) return;
      byId("auth-status").textContent = error.message;
      byId("auth-sign-out").hidden = false;
    }
  };
  state.clerk.addListener(() => { void syncSession(); });
  await syncSession();
}

start().catch((error) => { byId("auth-status").textContent = error.message; });
