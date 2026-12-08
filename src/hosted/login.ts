const MESSAGES: Readonly<Record<string, string>> = {
  state: "That sign-in link expired or was reused. Start again from this page.",
  github: "GitHub could not complete sign-in. Try again.",
  cancelled: "GitHub sign-in was cancelled.",
  not_allowed: "This GitHub account does not have access to the workspace.",
  configuration: "GitHub sign-in is unavailable on this deployment. Check its OAuth and hosted database settings.",
  preview_auth: "GitHub sign-in is unavailable on this preview. You can still explore the public workspace.",
  callback_origin: "Open the workspace at the hostname registered for GitHub sign-in.",
  account: "GitHub verified your identity, but OverView could not open your account. Try again.",
};

try {
  document.documentElement.dataset.theme = localStorage.getItem("overview-workspace-theme") ??
    (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
} catch {
  // The default theme is usable without browser storage.
}

const error = document.getElementById("error");
const signIn = document.getElementById("sign-in");
const previewLink = document.getElementById("open-preview");
const note = document.getElementById("entry-note");
const reason = new URLSearchParams(location.search).get("error");

function showMessage(key: string): void {
  const content = Object.hasOwn(MESSAGES, key) ? MESSAGES[key] : undefined;
  if (content && error) {
    error.textContent = content;
    error.hidden = false;
  }
}

if (reason) showMessage(reason);

void (async () => {
  try {
    const response = await fetch("/api/auth/status");
    if (!response.ok) return;
    const status = await response.json() as { preview: boolean; signInAvailable: boolean; reason: string | null };
    if (previewLink) previewLink.hidden = !status.preview;
    if (signIn) signIn.hidden = !status.signInAvailable;
    if (status.signInAvailable) return;
    if (status.preview) {
      previewLink?.classList.add("primary");
      if (note) note.textContent = "The preview uses a read-only snapshot of public OverView repository activity.";
    }
    if (!reason && status.reason) showMessage(status.reason);
  } catch {
    // Preserve the server-handled sign-in link if the status request is unavailable.
  }
})();
