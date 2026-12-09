// Confirmation UI for OS-modifying desktop actions (`get_pending_action`, `confirm_desktop_action`,
// `cancel_desktop_action`). Uses textContent exclusively and no inline scripts.
const titleEl = document.getElementById("title");
const summaryEl = document.getElementById("summary");
const hubLabelEl = document.getElementById("hub-label");
const hubOriginEl = document.getElementById("hub-origin");
const confirmBtn = document.getElementById("confirm-btn");
const cancelBtn = document.getElementById("cancel-btn");
const errorEl = document.getElementById("error");

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);

let currentNonce = null;

function setError(message) {
  errorEl.textContent = message;
  errorEl.hidden = message.length === 0;
}

function setBusy(busy) {
  confirmBtn.disabled = busy || currentNonce === null;
  cancelBtn.disabled = busy;
}

async function loadPending() {
  try {
    const pending = await invoke("get_pending_action");
    if (!pending) {
      currentNonce = null;
      titleEl.textContent = "No pending action";
      summaryEl.textContent =
        "There is no desktop action awaiting confirmation.";
      hubLabelEl.textContent = "—";
      hubOriginEl.textContent = "—";
      confirmBtn.disabled = true;
      return;
    }
    currentNonce = pending.nonce;
    titleEl.textContent = pending.title;
    summaryEl.textContent = pending.summary;
    hubLabelEl.textContent = pending.hubLabel;
    hubOriginEl.textContent = pending.hubOrigin;
    confirmBtn.disabled = false;
  } catch (reason) {
    setError(
      typeof reason === "string"
        ? reason
        : "Could not load the pending desktop action.",
    );
    confirmBtn.disabled = true;
  }
}

confirmBtn.addEventListener("click", async () => {
  if (!currentNonce) return;
  setError("");
  setBusy(true);
  try {
    await invoke("confirm_desktop_action", { nonce: currentNonce });
  } catch (reason) {
    setError(
      typeof reason === "string" ? reason : "Could not confirm the action.",
    );
    setBusy(false);
  }
});

cancelBtn.addEventListener("click", async () => {
  setError("");
  setBusy(true);
  try {
    await invoke("cancel_desktop_action", { nonce: currentNonce });
  } catch (reason) {
    setError(
      typeof reason === "string" ? reason : "Could not cancel the action.",
    );
    setBusy(false);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !cancelBtn.disabled) {
    cancelBtn.click();
  }
});

void loadPending();
