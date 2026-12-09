// Multi-Hub manager and first-run setup UI (`list_hubs`, `add_hub`, `switch_hub`, `remove_hub`).
// Uses createElement + textContent exclusively (never innerHTML) and no inline scripts (CSP `script-src 'self'`).
const hubsSection = document.getElementById("hubs-section");
const hubList = document.getElementById("hub-list");
const form = document.getElementById("hub-form");
const labelInput = document.getElementById("label");
const urlInput = document.getElementById("hub");
const submitBtn = document.getElementById("submit-btn");
const errorEl = document.getElementById("error");

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);

function setError(message) {
  errorEl.textContent = message;
  errorEl.hidden = message.length === 0;
}

function setBusy(busy) {
  submitBtn.disabled = busy;
  for (const button of hubList.querySelectorAll("button")) {
    button.disabled = busy;
  }
}

function createHubCard(hub, activeHubId) {
  const item = document.createElement("li");
  item.className = "hub-card";

  const meta = document.createElement("div");
  meta.className = "hub-meta";

  const titleRow = document.createElement("div");
  titleRow.className = "hub-title-row";

  const title = document.createElement("span");
  title.className = "hub-label";
  title.textContent = hub.label;
  titleRow.appendChild(title);

  if (hub.id === activeHubId) {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = "Active";
    titleRow.appendChild(badge);
  }

  const origin = document.createElement("code");
  origin.className = "hub-url";
  origin.textContent = hub.url;

  meta.appendChild(titleRow);
  meta.appendChild(origin);

  const actions = document.createElement("div");
  actions.className = "hub-actions";

  const openBtn = document.createElement("button");
  openBtn.type = "button";
  openBtn.textContent = hub.id === activeHubId ? "Open" : "Switch";
  openBtn.addEventListener("click", async () => {
    setError("");
    setBusy(true);
    try {
      await invoke("switch_hub", { hubId: hub.id });
    } catch (reason) {
      setError(
        typeof reason === "string" ? reason : "The Hub couldn't be opened.",
      );
      setBusy(false);
    }
  });

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "danger";
  removeBtn.textContent = "Remove";
  removeBtn.addEventListener("click", async () => {
    setError("");
    setBusy(true);
    try {
      const updated = await invoke("remove_hub", { hubId: hub.id });
      renderHubs(updated);
    } catch (reason) {
      setError(
        typeof reason === "string" ? reason : "The Hub couldn't be removed.",
      );
    } finally {
      setBusy(false);
    }
  });

  actions.appendChild(openBtn);
  actions.appendChild(removeBtn);

  item.appendChild(meta);
  item.appendChild(actions);
  return item;
}

function renderHubs(settings) {
  const hubs = Array.isArray(settings?.hubs) ? settings.hubs : [];
  hubList.replaceChildren(
    ...hubs.map((hub) => createHubCard(hub, settings?.activeHubId ?? null)),
  );
  hubsSection.hidden = hubs.length === 0;
}

async function loadHubs() {
  try {
    const settings = await invoke("list_hubs");
    renderHubs(settings);
  } catch (reason) {
    setError(
      typeof reason === "string" ? reason : "Saved Hubs couldn't be loaded.",
    );
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  setError("");
  setBusy(true);
  try {
    const label = labelInput.value.trim();
    await invoke("add_hub", {
      url: urlInput.value,
      label: label.length > 0 ? label : null,
    });
  } catch (reason) {
    setError(
      typeof reason === "string" ? reason : "The Hub couldn't be opened.",
    );
    setBusy(false);
  }
});

void loadHubs();
