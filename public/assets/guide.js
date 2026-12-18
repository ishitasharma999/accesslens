// The "Try it" panel on the home page. Plain browser JavaScript, no build step.
// Everything from the server is put on the page with textContent, never innerHTML,
// so data from GitHub or the model cannot inject markup.

let token = null;

const RULE_LABELS = {
  ORPHANED_ACCOUNT: "Orphaned account",
  UNMAPPED_ACCOUNT: "Unmapped account",
  PRIVILEGE_CREEP: "Privilege creep",
  STALE_ADMIN: "Stale admin",
};

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) node.append(child);
  return node;
}

function show(container, ...nodes) {
  container.replaceChildren(...nodes);
}

function errorNode(message) {
  return el("p", { class: "error", text: message });
}

async function graphql(query, variables = {}) {
  const res = await fetch("/graphql", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json();
  if (body.errors && body.errors.length > 0) throw new Error(body.errors[0].message);
  return body.data;
}

// Render the model's answer: paragraphs separated by blank lines, **bold** and `code` kept.
function renderExplanation(text) {
  const box = el("div", { class: "explanation-box" });
  for (const block of text.split(/\n\s*\n/)) {
    const p = el("p");
    block.split(/(\*\*[^*]+\*\*|`[^`]+`)/).forEach((part) => {
      if (part.startsWith("**") && part.endsWith("**")) p.append(el("strong", { text: part.slice(2, -2) }));
      else if (part.startsWith("`") && part.endsWith("`") && part.length > 1) p.append(el("code", { text: part.slice(1, -1) }));
      else p.append(part);
    });
    box.append(p);
  }
  return box;
}

async function startDemo() {
  const status = document.getElementById("session-status");
  const button = document.getElementById("start-demo");
  button.disabled = true;
  status.className = "status";
  status.textContent = "Starting... (the server may need a moment to wake up)";
  try {
    const res = await fetch("/demo/session", { method: "POST" });
    if (!res.ok) throw new Error(res.status === 404 ? "The demo is not enabled on this server." : "Could not start the demo. Try again in a minute.");
    const body = await res.json();
    token = body.token;
    status.textContent = `Signed in as ${body.user.name} (${body.user.role.toLowerCase()}, read-only). Continue with step 2.`;
    button.textContent = "Demo started";
    document.querySelectorAll("[data-needs-session]").forEach((s) => s.classList.remove("locked"));
    document.getElementById("load-findings").disabled = false;
    document.getElementById("verify-audit").disabled = false;
  } catch (err) {
    status.className = "status error";
    status.textContent = err.message;
    button.disabled = false;
  }
}

async function loadFindings() {
  const out = document.getElementById("findings");
  show(out, el("p", { class: "muted", text: "Loading..." }));
  try {
    const data = await graphql(`{ findings(status: OPEN) { id rule login resource severity firstSeenAt } }`);
    if (data.findings.length === 0) {
      show(out, el("p", { text: "No open findings right now: GitHub matches the roster and the policy." }));
      return;
    }
    const rows = data.findings.map((f) => {
      const explain = el("button", { type: "button", class: "btn small", text: "Explain" });
      explain.addEventListener("click", () => explainFinding(f, explain));
      return el("tr", {}, [
        el("td", {}, [el("span", { class: `chip ${f.severity.toLowerCase()}`, text: RULE_LABELS[f.rule] ?? f.rule })]),
        el("td", { text: f.login }),
        el("td", { text: f.resource }),
        el("td", { text: f.severity.toLowerCase() }),
        el("td", { text: new Date(f.firstSeenAt).toLocaleDateString() }),
        el("td", {}, [explain]),
      ]);
    });
    const head = el("tr", {}, ["Problem", "Account", "Where", "Severity", "First seen", ""].map((h) => el("th", { scope: "col", text: h })));
    show(
      out,
      el("p", { class: "meta", text: `${data.findings.length} open finding(s). "Where" is "org" for the whole organization, or a repository or team name.` }),
      el("div", { class: "table-scroll" }, [el("table", {}, [el("thead", {}, [head]), el("tbody", {}, rows)])]),
    );
  } catch (err) {
    show(out, errorNode(err.message));
  }
}

async function explainFinding(finding, button) {
  const out = document.getElementById("explanation");
  button.disabled = true;
  show(out, el("p", { class: "muted", text: `Asking the model about ${finding.login}... this takes a few seconds.` }));
  out.scrollIntoView({ behavior: "smooth", block: "nearest" });
  try {
    const data = await graphql(
      `mutation ($id: ID!) { explainFindingRisk(findingId: $id) { explanation toolCalls model } }`,
      { id: finding.id },
    );
    const r = data.explainFindingRisk;
    const tools = r.toolCalls.length > 0 ? r.toolCalls.join(", ") : "none";
    show(out, renderExplanation(r.explanation), el("p", { class: "meta", text: `Model: ${r.model}. Tools it used: ${tools}.` }));
  } catch (err) {
    show(out, errorNode(err.message));
  } finally {
    button.disabled = false;
  }
}

async function verifyAudit() {
  const out = document.getElementById("audit");
  show(out, el("p", { class: "muted", text: "Checking..." }));
  try {
    const res = await fetch("/audit/verify", { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error("Could not check the audit log.");
    const r = await res.json();
    if (r.valid) {
      show(out, el("p", {}, [el("span", { class: "chip ok", text: "Intact" }), ` All ${r.checked} entries check out. Latest fingerprint: ${r.headHash.slice(0, 16)}...`]));
    } else {
      show(out, el("p", {}, [el("span", { class: "chip critical", text: "Broken" }), ` The chain breaks at entry ${r.firstBrokenId}: ${r.reason}`]));
    }
  } catch (err) {
    show(out, errorNode(err.message));
  }
}

// Highlight the menu link of the section currently on screen.
function trackCurrentSection() {
  const links = [...document.querySelectorAll(".topnav ul a")];
  const targets = links.map((a) => document.getElementById(a.getAttribute("href").slice(1))).filter(Boolean);
  const update = () => {
    // The last section whose heading has scrolled past the top third of the window.
    let current = null;
    for (const t of targets) if (t.getBoundingClientRect().top < window.innerHeight / 3) current = t;
    for (const a of links) {
      if (current && a.getAttribute("href") === `#${current.id}`) a.setAttribute("aria-current", "true");
      else a.removeAttribute("aria-current");
    }
  };
  window.addEventListener("scroll", update, { passive: true });
  update();
}

document.addEventListener("DOMContentLoaded", async () => {
  trackCurrentSection();
  document.querySelectorAll("[data-needs-session]").forEach((s) => s.classList.add("locked"));
  document.getElementById("start-demo").addEventListener("click", startDemo);
  document.getElementById("load-findings").addEventListener("click", loadFindings);
  document.getElementById("verify-audit").addEventListener("click", verifyAudit);

  // Hide the demo button if the server has no demo account configured.
  try {
    const res = await fetch("/demo");
    const body = await res.json();
    if (!body.enabled) {
      document.getElementById("start-demo").disabled = true;
      document.getElementById("session-status").textContent =
        "The demo is not enabled on this server. Use the GraphQL playground with your own account instead.";
    }
  } catch {
    // Server still waking up: leave the button enabled, clicking will retry.
  }
});
