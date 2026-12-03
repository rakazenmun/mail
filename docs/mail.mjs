import { clerkPublishableKey, mailApi } from "./config.mjs";

const byId = (id) => document.getElementById(id);
const folderButtons = [...document.querySelectorAll("[data-folder]")];
const editor = byId("editor");
const settings = byId("settings");
const state = {
  clerk: null, address: "", folder: "inbox", messages: [], next: null, selected: null,
  current: null, mailboxActions: false, listVersion: 0, detailVersion: 0, draft: null, sending: false,
};
let searchTimer;
let noticeTimer;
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

function notify(message) {
  clearTimeout(noticeTimer);
  const output = byId("notice");
  output.textContent = message;
  output.hidden = false;
  noticeTimer = setTimeout(() => { output.hidden = true; }, 5500);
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
      button.classList.toggle("unread", state.folder === "inbox" && !(item.all_read ?? item.read_at));
      const who = (item.folder ?? state.folder) === "sent" ? "To: " + item.recipients.join(", ") : displayName(item.from_address);
      const time = makeNode("time", shortTime(item.created_at));
      time.dateTime = item.created_at;
      if (item.thread_count > 1) time.prepend(makeNode("span", item.thread_count, "thread-count"));
      button.append(makeNode("span", who, "row-person"), time,
        makeNode("span", item.subject, "row-subject"), makeNode("span", item.preview, "preview"));
      return button;
    }));
  }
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
    const page = await get("/messages?" + params);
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

function showConversation(message, rowId) {
  const thread = message.thread ?? [];
  const details = byId("conversation");
  details.hidden = thread.length < 2;
  byId("conversation-title").textContent = "Conversation · " + thread.length + " messages";
  byId("conversation-messages").replaceChildren(...thread.map((item) => {
    const who = item.folder === "sent" ? "You → " + item.recipients.join(", ") : displayName(item.from_address);
    const button = makeNode("button", "", "conversation-message");
    button.type = "button";
    button.setAttribute("aria-current", item.id === message.id ? "true" : "false");
    button.append(makeNode("span", who), makeNode("time", shortTime(item.created_at)));
    if (item.id !== message.id) button.addEventListener("click", () => showMessage(item.id, rowId));
    return button;
  }));
}

async function showMessage(id, rowId = id) {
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
    showConversation(message, rowId);
    const sender = byId("sender");
    const name = displayName(message.from_address);
    sender.replaceChildren(makeNode("strong", name));
    if (name !== message.from_address) {
      sender.append(document.createTextNode("<" + (message.from_address.match(/<([^<>]+)>$/)?.[1] ?? "") + ">"));
    }
    byId("recipients").textContent = "To: " + (message.recipients.join(", ") || state.address);
    const time = byId("time");
    time.dateTime = message.created_at;
    time.textContent = new Date(message.created_at).toLocaleString(undefined, {
      dateStyle: "medium", timeStyle: "short",
    });
    byId("body").textContent = message.body;
    byId("attachments").replaceChildren(...message.attachments.map((attachment) => {
      const item = document.createElement("li");
      const button = makeNode("button", attachment.name, "outline");
      button.addEventListener("click", () => download(message.id, attachment, button));
      item.append(button);
      return item;
    }));
    const trashed = Boolean(message.trashed_at);
    byId("reply").hidden = trashed || message.folder !== "inbox" || !message.reply_to;
    byId("forward").hidden = trashed || !state.mailboxActions;
    byId("move-message").hidden = !state.mailboxActions;
    byId("move-message").textContent = trashed ? "Restore" : "Move to Trash";
    byId("reading-status").hidden = true;
    byId("message").hidden = false;
    byId("reader").scrollTop = 0;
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

function compose(message = null, mode = "new") {
  const replyId = mode === "reply" ? message.id : null;
  const forwardId = mode === "forward" ? message.id : null;
  if (!state.draft || state.draft.replyId !== replyId || state.draft.forwardId !== forwardId) {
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
    state.draft = {
      replyId, forwardId, id: crypto.randomUUID(),
      to: replyId ? message.reply_to : "", subject: subject.slice(0, 260), body,
    };
  }
  byId("editor-title").textContent = replyId ? "Reply" : forwardId ? "Forward" : "New message";
  byId("from").textContent = state.address;
  byId("to").value = state.draft.to;
  byId("draft-subject").value = state.draft.subject;
  byId("draft-body").value = state.draft.body;
  const fileCount = forwardId ? message.attachments.length : 0;
  byId("forward-files").hidden = !fileCount;
  byId("forward-files").textContent = fileCount === 1 ? "Includes 1 attachment" : "Includes " + fileCount + " attachments";
  byId("send-error").textContent = "";
  editor.showModal();
  byId(replyId ? "draft-body" : "to").focus();
}

async function moveCurrentMessage() {
  const { id, trashed_at: trashed } = state.current;
  const action = trashed ? "restore" : "trash";
  const button = byId("move-message");
  button.disabled = true;
  try {
    const result = await get("/messages/" + id + "/" + action, { method: "POST" });
    if (state.current?.id === id) closeReader();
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

for (const [element, key] of [["to", "to"], ["draft-subject", "subject"], ["draft-body", "body"]]) {
  byId(element).addEventListener("input", (event) => {
    state.draft[key] = event.target.value;
    state.draft.id = crypto.randomUUID();
  });
}

byId("write").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.sending) return;
  state.sending = true;
  const fields = ["send", "close-editor", "to", "draft-subject", "draft-body"];
  fields.forEach((id) => { byId(id).disabled = true; });
  byId("send-error").textContent = "";
  byId("send").textContent = "Sending…";
  try {
    const draft = state.draft;
    const sent = await get("/send", { method: "POST", body: JSON.stringify({
      ...draft, to: draft.to.split(/[,;]/).map((entry) => entry.trim()).filter(Boolean),
    }) });
    state.draft = null;
    editor.close();
    notify("Message sent.");
    if (draft.replyId === state.current?.id) {
      byId("conversation").open = true;
      await showMessage(sent.id, state.selected);
    }
    if (state.folder === "sent") await refresh();
  } catch (error) {
    byId("send-error").textContent = error.message;
  } finally {
    fields.forEach((id) => { byId(id).disabled = false; });
    state.sending = false;
    byId("send").textContent = "Send";
  }
});

for (const button of folderButtons) {
  button.addEventListener("click", () => {
    clearTimeout(searchTimer);
    state.folder = button.dataset.folder;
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
  if (row) void showMessage(row.dataset.messageId);
});
byId("search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { void refresh(); }, 240);
});
byId("back").addEventListener("click", () => closeReader(true));
byId("refresh").addEventListener("click", () => refresh());
byId("more").addEventListener("click", () => refresh(true));
byId("compose").addEventListener("click", () => compose());
byId("reply").addEventListener("click", () => compose(state.current, "reply"));
byId("forward").addEventListener("click", () => compose(state.current, "forward"));
byId("move-message").addEventListener("click", moveCurrentMessage);
byId("close-editor").addEventListener("click", () => editor.close());
editor.addEventListener("cancel", (event) => { if (state.sending) event.preventDefault(); });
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
      byId("open-settings").hidden = !state.mailboxActions;
      document.querySelector('[data-folder="trash"]').hidden = !state.mailboxActions;
      const user = state.clerk.user;
      byId("account-name").textContent = user?.fullName || user?.username || mailbox.split("@")[0];
      const avatar = byId("account-avatar");
      avatar.hidden = !user?.imageUrl;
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
