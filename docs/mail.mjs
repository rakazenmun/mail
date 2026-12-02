import { clerkPublishableKey, mailApi } from "./config.mjs";

const byId = (id) => document.getElementById(id);
const folderButtons = [...document.querySelectorAll("[data-folder]")];
const editor = byId("editor");
const state = {
  clerk: null, address: "", folder: "inbox", messages: [], next: null, selected: null,
  current: null, listVersion: 0, detailVersion: 0, draft: null, sending: false,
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
      button.classList.toggle("unread", state.folder === "inbox" && !item.read_at);
      const who = state.folder === "sent" ? "To: " + item.recipients.join(", ") : displayName(item.from_address);
      const time = makeNode("time", shortTime(item.created_at));
      time.dateTime = item.created_at;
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

async function showMessage(id) {
  const version = ++state.detailVersion;
  state.selected = id;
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
    byId("reply").hidden = message.folder !== "inbox" || !message.reply_to;
    byId("reading-status").hidden = true;
    byId("message").hidden = false;
    byId("reader").scrollTop = 0;
    if (matchMedia("(max-width: 720px)").matches) byId("back").focus();

    if (message.folder === "inbox" && !message.read_at) {
      await get("/messages/" + id + "/read", { method: "POST" });
      const item = state.messages.find((entry) => entry.id === id);
      if (item) item.read_at = new Date().toISOString();
      document.querySelector('[data-message-id="' + CSS.escape(id) + '"]')?.classList.remove("unread");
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

function compose(reply = null) {
  const isReply = Boolean(reply);
  if (!state.draft || state.draft.replyId !== (reply?.id ?? null)) {
    const subject = reply?.subject ?? "";
    state.draft = {
      replyId: reply?.id ?? null, id: crypto.randomUUID(),
      to: reply?.reply_to ?? "", subject: isReply && !/^re:/i.test(subject) ? "Re: " + subject : subject,
      body: "",
    };
  }
  byId("editor-title").textContent = isReply ? "Reply" : "New message";
  byId("from").textContent = state.address;
  byId("to").value = state.draft.to;
  byId("draft-subject").value = state.draft.subject;
  byId("draft-body").value = state.draft.body;
  byId("send-error").textContent = "";
  editor.showModal();
  byId(isReply ? "draft-body" : "to").focus();
}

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
    await get("/send", { method: "POST", body: JSON.stringify({
      ...draft, to: draft.to.split(/[,;]/).map((entry) => entry.trim()).filter(Boolean),
    }) });
    state.draft = null;
    editor.close();
    notify("Message sent.");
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
byId("reply").addEventListener("click", () => compose(state.current));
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
      const { mailbox } = await get("/me");
      if (current !== sessionId || signingOut) return;
      state.address = mailbox;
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
