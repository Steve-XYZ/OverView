export async function showApprovals(container: HTMLElement) {
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const actions = document.createElement("div");
  actions.className = "approval-actions";
  container.replaceChildren(status, actions);
  status.textContent = "Checking connections…";
  try {
    const response = await fetch("/api/connections");
    if (!response.ok) throw new Error();
    const data = await response.json();
    const active = data.github && data.linear;
    if (!data.configured) {
      status.textContent = "Hosted collection needs administrator setup. Local collection is available in Account.";
    } else if (data.running) {
      status.textContent = "Collecting your activity…";
      setTimeout(() => location.reload(), 8000);
    } else if (active && data.failed) {
      status.textContent = "Collection failed. Overview will retry tomorrow. If access expired, disconnect and approve again.";
    } else if (active) {
      status.textContent = "Daily collection is on.";
    } else {
      status.textContent = "Approve both services to collect the last 90 days now and refresh daily. Overview stores encrypted access tokens and activity metadata, including repository names and issue IDs.";
    }
    if (data.last_success) status.textContent += " Last collected " + new Date(data.last_success).toLocaleString() + ".";
    if (location.search.includes("approval=failed")) status.textContent += " Approval did not finish. Please try again.";
    if (active && data.failed && !data.running && data.configured) {
      const retry = document.createElement("button");
      retry.textContent = "Retry collection";
      retry.onclick = async () => {
        retry.disabled = true;
        status.textContent = "Collecting your activity…";
        try {
          const result = await fetch("/api/connections?retry=1", { method: "POST" });
          if (!result.ok) throw new Error();
          if ((await result.json()).status === "synced") location.assign("/");
          else await showApprovals(container);
        } catch {
          status.textContent = "Could not retry. Check your connections and try again.";
          retry.disabled = false;
        }
      };
      actions.append(retry);
    }
    for (const [provider, label] of [["github", "GitHub"], ["linear", "Linear"]] as const) {
      const connected = data[provider];
      if (!data.configured && !connected) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = connected ? "secondary" : "";
      button.textContent = connected ? label + " approved · Disconnect" : "Approve " + label;
      button.disabled = Boolean(data.running);
      button.onclick = async () => {
        for (const item of actions.querySelectorAll("button")) item.disabled = true;
        try {
          const result = await fetch("/api/connections?provider=" + provider, { method: connected ? "DELETE" : "POST" });
          if (!result.ok) throw new Error();
          if (connected) await showApprovals(container);
          else location.assign((await result.json()).url);
        } catch {
          status.textContent = "Could not update " + label + ". Please try again.";
          for (const item of actions.querySelectorAll("button")) item.disabled = false;
        }
      };
      actions.append(button);
    }
  } catch {
    status.textContent = "Could not load connections. Refresh to try again.";
  }
}
