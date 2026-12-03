// U-20 first run: hand the Hub's address to the shell, which validates it, saves it and opens
// the Hub's page (`set_hub` in src-tauri/src/lib.rs). Validation lives there; this only shows
// its answer. No inline script: the page's CSP is `script-src 'self'`.
const form = document.getElementById("hub-form");
const error = document.getElementById("error");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  error.textContent = "";
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    await window.__TAURI__.core.invoke("set_hub", { url: form.hub.value });
  } catch (reason) {
    error.textContent =
      typeof reason === "string" ? reason : "The Hub couldn't be opened.";
    button.disabled = false;
  }
});
