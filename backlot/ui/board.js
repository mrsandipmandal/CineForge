// Backlot project board — renders BoardState and stays live via SSE.

import {
  STAGE_ICONS, el, fmtAgo, fmtClock, fmtDuration, fmtMoney,
  getJSON, mediaURL, subscribe, thumbURL, waveBars,
} from "/ui/lib.js";

const rawProjectPath = location.pathname.split("/p/")[1] || "";
const projectId = decodeURIComponent(rawProjectPath);
const encodedProjectId = encodeURIComponent(projectId);
const app = document.getElementById("app");
const modal = document.getElementById("modal");
const player = document.getElementById("player");

const THEME_KEY = "backlot.theme";
let currentTheme = localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
let state = null;
let selectedStage = null;   // stage drawer open for this stage name
let activeRender = 0;
let compareMode = false;
let replay = null;          // {t0, t1, t, playing} — replay mode when non-null
let firstPaint = true;

function applyTheme(theme) {
  currentTheme = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = currentTheme;
  localStorage.setItem(THEME_KEY, currentTheme);
}

function renderThemeToggle() {
  const next = currentTheme === "light" ? "dark" : "light";
  return el("button", {
    class: "theme-toggle",
    type: "button",
    title: `Switch to ${next} theme`,
    "aria-label": `Switch to ${next} theme`,
    "aria-pressed": currentTheme === "light" ? "true" : "false",
    onclick: () => {
      applyTheme(next);
      render();
    },
  }, el("span", { class: "theme-toggle-icon", "aria-hidden": "true" }, currentTheme === "light" ? "☾" : "☀"));
}

applyTheme(currentTheme);

// ---------------------------------------------------------------------------
// header slate
// ---------------------------------------------------------------------------

function renderSlate(s) {
  const board = s.storyboard;
  const chips = [
    el("span", { class: "chip" }, `${s.pipeline.pipeline_type} pipeline`),
    board && board.total_duration_seconds
      ? el("span", { class: "chip" }, `${board.scenes.length} scenes · ${fmtDuration(board.total_duration_seconds)}`)
      : null,
    s.style_playbook ? el("span", { class: "chip" }, s.style_playbook) : null,
  ];

  const awaiting = s.stages.find((x) => x.status === "awaiting_human");
  const inProgress = s.stages.find((x) => x.status === "in_progress");
  const stalled = s.stages.find((x) => x.stalled);
  let liveEl;
  if (awaiting) {
    liveEl = el("span", { class: "live" }, el("span", { class: "dot" }), "◈ AWAITING YOU");
  } else if (stalled) {
    liveEl = el("span", { class: "live", style: "color:var(--red)" },
      el("span", { class: "dot", style: "background:var(--red);animation:none" }), "⚠ STALLED?");
  } else if (s.live || inProgress) {
    liveEl = el("span", { class: "live" }, el("span", { class: "dot" }), "LIVE");
  } else {
    liveEl = el("span", { class: "live idle" }, el("span", { class: "dot" }),
      `IDLE${s.last_activity ? " · " + fmtAgo(s.last_activity).toUpperCase() : ""}`);
  }

  const cost = el("div", { class: "cost" });
  if (s.cost) {
    const spent = s.cost.total_spent_usd ?? 0;
    const budget = spent + (s.cost.budget_remaining_usd ?? 0);
    const hasBudget = s.cost.budget_remaining_usd != null;
    const pct = hasBudget && budget > 0 ? Math.min(100, (spent / budget) * 100) : 0;
    cost.append(el("div", { class: "nums" }, el("b", {}, fmtMoney(spent)),
      hasBudget ? el("span", {}, ` / ${fmtMoney(budget)}`) : ""));
    if (hasBudget) {
      cost.append(el("div", { class: "bar" }, el("i", {
        class: pct > 90 ? "crit" : pct > 75 ? "warn" : "", style: `width:${pct}%`,
      })));
    }
    cost.append(el("div", { class: "label" }, "generation spend"));
  }

  return el("header", { class: "slate" },
    el("div", { class: "clapper" }),
    el("div", {},
      el("a", { class: "wordmark", href: "/", style: "text-decoration:none" }, "Backlot"),
      el("h1", {}, s.title),
    ),
    ...chips,
    el("div", { class: "spacer" }),
    renderThemeToggle(),
    liveEl,
    cost,
  );
}

// ---------------------------------------------------------------------------
// stage rail
// ---------------------------------------------------------------------------

function stageSub(st) {
  if (st.status === "awaiting_human") return "awaiting your approval\nreply in chat to continue";
  if (st.status === "in_progress" && st.stalled) {
    return `stalled? no activity for ${st.stalled_minutes}m\nask the agent for status`;
  }
  if (st.status === "in_progress" && st.partial_progress) {
    const done = st.partial_progress.completed_scene_ids;
    if (Array.isArray(done)) return `${done.length} scene${done.length === 1 ? "" : "s"} done`;
    return "in progress";
  }
  if (st.status === "in_progress") return "in progress";
  if (st.status === "failed") return st.error ? String(st.error).slice(0, 60) : "failed";
  if (st.timestamp) {
    const approved = st.gated && st.human_approved ? " · approved" : "";
    return fmtClock(st.timestamp) + approved;
  }
  return "";
}

function renderRail(s) {
  const rail = el("nav", { class: "rail" });
  let pendingIndex = 1;
  for (const st of s.stages) {
    const cls = st.status === "completed" ? "done"
      : st.status === "in_progress" ? (st.stalled ? "active stalled" : "active")
      : st.status === "awaiting_human" ? "await"
      : st.status === "failed" ? "failed" : "";
    const icon = STAGE_ICONS[st.status] || String(pendingIndex);
    if (!STAGE_ICONS[st.status]) pendingIndex += 1;
    const node = el("div", {
      class: `stage ${cls}${selectedStage === st.name ? " selected" : ""}${st.undeclared ? " undeclared" : ""}`,
      title: st.undeclared ? `"${st.name}" ran but isn't declared by this pipeline's manifest` : null,
      onclick: () => toggleDrawer(st.name),
    },
      el("span", { class: "line" }),
      el("span", { class: "node" }, icon),
      el("span", { class: "name" }, st.name),
      el("span", { class: "sub", style: "white-space:pre-line" },
        st.undeclared ? `${stageSub(st)}\nunlisted`.trim() : stageSub(st)),
    );
    rail.append(node);
  }
  return rail;
}

function toggleDrawer(stageName) {
  selectedStage = selectedStage === stageName ? null : stageName;
  render();
}

const STAGE_ARTIFACTS = {
  research: ["research_brief"],
  proposal: ["proposal_packet"],
  idea: ["brief"],
  script: ["script"],
  scene_plan: ["scene_plan"],
  assets: ["asset_manifest"],
  edit: ["edit_decisions"],
  compose: ["render_report", "final_review"],
  enhancement: ["enhancement_report"],
  publish: ["publish_log"],
};

function artifactNamesForStage(st) {
  const declared = Array.isArray(st.produces) ? st.produces : [];
  const fallback = STAGE_ARTIFACTS[st.name] || [];
  return [...new Set([...declared, ...fallback].filter(Boolean))];
}

function reviewMetrics(review) {
  const nested = review && review.summary && typeof review.summary === "object"
    ? review.summary : {};
  return {
    critical: Number((review && review.critical) ?? nested.critical ?? 0),
    suggestions: Number((review && review.suggestions) ?? nested.suggestions ?? 0),
    nitpicks: Number((review && review.nitpicks) ?? nested.nitpicks ?? 0),
  };
}

function reviewSummaryText(review) {
  if (!review) return "";
  if (typeof review.summary === "string") return review.summary;
  const nested = review.summary && typeof review.summary === "object" ? review.summary : {};
  const counts = reviewMetrics(review);
  return [
    review.decision,
    `${counts.critical} critical`,
    `${counts.suggestions} suggestion${counts.suggestions === 1 ? "" : "s"}`,
    nested.review_focus_met ? `review focus ${nested.review_focus_met}` : null,
    nested.schema_validation,
  ].filter(Boolean).join(" · ");
}

function renderDrawer(s) {
  if (!selectedStage) return null;
  const st = s.stages.find((x) => x.name === selectedStage);
  if (!st) return null;

  const body = el("div", { class: "drawer-body" });

  if (st.review) {
    const metrics = reviewMetrics(st.review);
    const summary = reviewSummaryText(st.review);
    body.append(el("div", { class: "findings", style: "margin-bottom:12px" },
      el("span", { class: `f ${metrics.critical ? "crit" : ""}` }, `${metrics.critical} critical`),
      el("span", { class: `f ${metrics.suggestions ? "sugg" : ""}` }, `${metrics.suggestions} suggestions`),
      el("span", { class: "f" }, `${metrics.nitpicks} nitpicks`),
      summary ? el("span", { style: "font-size:calc(11.5px * var(--fs-scale));color:var(--text-2);margin-left:8px" }, summary) : null,
    ));
  }

  const names = artifactNamesForStage(st);
  let shown = false;
  for (const name of names) {
    const artifact = s.artifacts[name];
    if (!artifact) continue;
    shown = true;
    body.append(
      el("div", { class: "d-cat", style: "font-family:var(--mono);font-size:calc(9.5px * var(--fs-scale));color:var(--text-3);letter-spacing:.1em;text-transform:uppercase;margin:6px 0 4px" }, name),
      el("pre", {}, JSON.stringify(artifact, null, 2)),
    );
  }
  if (!shown) {
    body.append(el("div", { class: "hint" },
      st.status === "pending" ? "This stage hasn't run yet." : "No canonical artifact found on disk for this stage."));
  }

  return el("div", { class: "drawer" },
    el("div", { class: "drawer-head" },
      el("h3", {}, `${st.name} — ${st.status}`),
      st.gate_skipped ? el("span", { class: "gate-chip" }, "⚑ GATE SKIPPED") : null,
      st.versions > 1 ? el("span", { class: "ver-chip" }, `v${st.versions}`) : null,
      st.timestamp ? el("span", { class: "meta", style: "font-family:var(--mono);font-size:calc(10.5px * var(--fs-scale));color:var(--text-3)" }, st.timestamp) : null,
      el("span", { class: "close", onclick: () => toggleDrawer(st.name) }, "CLOSE ✕"),
    ),
    body,
  );
}

// ---------------------------------------------------------------------------
// script card
// ---------------------------------------------------------------------------

function scriptSections(script, limit) {
  const sections = script.sections || [];
  const shown = limit ? sections.slice(0, limit) : sections;
  const nodes = [];
  for (const sec of shown) {
    nodes.push(el("div", { class: "sp-slug" },
      `${(sec.id || "").toUpperCase()} — ${sec.label || "Section"} `,
      el("span", { class: "tc" }, `${fmtDuration(sec.start_seconds)} – ${fmtDuration(sec.end_seconds)}`)));
    if (sec.text) nodes.push(el("div", { class: "sp-action" }, sec.text));
    if (sec.speaker_directions) nodes.push(el("div", { class: "sp-paren" }, `(${sec.speaker_directions})`));
    const cues = sec.enhancement_cues || [];
    if (cues.length) {
      nodes.push(el("div", { style: "margin-left:42px" },
        cues.map((c) => el("span", { class: "sp-cue" }, `▸ ${c.type} · ${String(c.description || "").slice(0, 60)}`))));
    }
  }
  if (limit && sections.length > limit) {
    nodes.push(el("div", { class: "sp-fade" }, `… ${sections.length - limit} more sections`));
  }
  return nodes;
}

function renderScriptCard(s) {
  const script = s.artifacts.script;
  if (!script) return null;
  const scriptStage = s.stages.find((x) => x.name === "script");
  const status = scriptStage ? scriptStage.status : "unknown";
  const stamp = status === "completed"
    ? el("span", { class: "script-status script-approved" }, "APPROVED")
    : status === "awaiting_human"
      ? el("span", { class: "script-status script-pending" }, "PENDING APPROVAL")
      : status === "in_progress"
        ? el("span", { class: "script-status script-draft" }, "DRAFTING")
        : null;

  const card = el("div", { class: "script-card script-preview", title: "Click to expand full script", onclick: openScriptModal },
    stamp,
    el("div", { class: "sp-title" }, script.title || s.title),
    el("div", { class: "sp-meta" },
      `script · ${fmtDuration(script.total_duration_seconds)} · ${(script.sections || []).length} sections`),
    ...scriptSections(script, 4),
    el("span", { class: "sp-expand" }, "⤢ EXPAND SCRIPT"),
  );
  return card;
}

function humanize(value) {
  return String(value || "artifact").replaceAll("_", " ");
}

function shortText(value, limit = 180) {
  const text = String(value || "").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function reviewFact(label, value) {
  if (value == null || value === "") return null;
  return el("div", { class: "approval-fact" },
    el("span", {}, label),
    el("b", {}, value),
  );
}

function reviewFacts(items) {
  const facts = items.filter(Boolean);
  return facts.length ? el("div", { class: "approval-facts" }, facts) : null;
}

function titledItems(items, selectedId = null) {
  const rows = (items || []).slice(0, 4).map((item, index) => {
    if (item == null) return null;
    if (typeof item !== "object") {
      return el("li", {}, shortText(item));
    }
    const id = item.id || item.concept_id || item.option_id;
    const title = item.title || item.name || item.display_name || item.label || id || item.path || item.platform || item.description || `Item ${index + 1}`;
    const detail = item.hook || item.why_this_works || item.summary || item.description || item.silhouette_notes;
    return el("li", { class: id && id === selectedId ? "selected" : "" },
      el("div", { class: "approval-item-title" }, shortText(title, 100),
        id && id === selectedId ? el("span", { class: "approval-selected" }, "SELECTED") : null),
      detail && detail !== title ? el("p", {}, shortText(detail)) : null,
    );
  }).filter(Boolean);
  return rows.length ? el("ul", { class: "approval-items" }, rows) : null;
}

function genericArtifactSummary(artifact) {
  const facts = [];
  const items = [];
  for (const [key, value] of Object.entries(artifact || {})) {
    if (["version", "decision_log_ref"].includes(key)) continue;
    if (["string", "number", "boolean"].includes(typeof value)) {
      facts.push(reviewFact(humanize(key), shortText(value, 90)));
    } else if (Array.isArray(value)) {
      facts.push(reviewFact(humanize(key), `${value.length} item${value.length === 1 ? "" : "s"}`));
      if (!items.length && value.length) items.push(titledItems(value));
    }
    if (facts.length >= 6) break;
  }
  return [reviewFacts(facts), ...items].filter(Boolean);
}

function artifactReviewContent(name, artifact) {
  if (name === "brief") {
    return [
      artifact.hook ? el("p", { class: "approval-lead" }, artifact.hook) : null,
      reviewFacts([
        reviewFact("platform", artifact.target_platform),
        reviewFact("duration", artifact.target_duration_seconds != null ? fmtDuration(artifact.target_duration_seconds) : null),
        reviewFact("tone", artifact.tone),
        reviewFact("style", artifact.style),
      ]),
      titledItems(artifact.key_points),
    ].filter(Boolean);
  }
  if (name === "proposal_packet") {
    const selected = (artifact.selected_concept || {}).concept_id;
    const plan = artifact.production_plan || {};
    const cost = artifact.cost_estimate || {};
    return [
      reviewFacts([
        reviewFact("runtime", plan.render_runtime),
        reviewFact("pipeline", plan.pipeline),
        reviewFact("estimated cost", cost.total_estimated_usd != null ? fmtMoney(cost.total_estimated_usd) : null),
        reviewFact("concepts", Array.isArray(artifact.concept_options) ? artifact.concept_options.length : null),
      ]),
      titledItems(artifact.concept_options, selected),
      (artifact.selected_concept || {}).rationale
        ? el("p", { class: "approval-rationale" },
          el("b", {}, "WHY THIS CONCEPT  "), shortText(artifact.selected_concept.rationale))
        : null,
    ].filter(Boolean);
  }
  if (name === "research_brief") {
    return [
      artifact.topic ? el("p", { class: "approval-lead" }, artifact.topic) : null,
      reviewFacts([
        reviewFact("sources", Array.isArray(artifact.sources) ? artifact.sources.length : null),
        reviewFact("data points", Array.isArray(artifact.data_points) ? artifact.data_points.length : null),
        reviewFact("angles", Array.isArray(artifact.angles_discovered) ? artifact.angles_discovered.length : null),
      ]),
      titledItems(artifact.angles_discovered),
    ].filter(Boolean);
  }
  if (name === "script") {
    const first = (artifact.sections || [])[0];
    return [
      reviewFacts([
        reviewFact("duration", fmtDuration(artifact.total_duration_seconds)),
        reviewFact("sections", (artifact.sections || []).length),
      ]),
      first && first.text ? el("p", { class: "approval-lead" }, shortText(first.text, 220)) : null,
      el("p", { class: "approval-guidance" }, "The complete script preview is shown directly below."),
    ].filter(Boolean);
  }
  if (name === "scene_plan") {
    const scenes = artifact.scenes || [];
    const end = scenes.reduce((max, scene) => Math.max(max, Number(scene.end_seconds) || 0), 0);
    return [
      reviewFacts([
        reviewFact("scenes", scenes.length),
        reviewFact("duration", end ? fmtDuration(end) : null),
      ]),
      titledItems(scenes),
      el("p", { class: "approval-guidance" }, "Review timing and shot coverage in the storyboard below."),
    ].filter(Boolean);
  }
  if (name === "asset_manifest") {
    const assets = artifact.assets || [];
    const types = [...new Set(assets.map((asset) => asset.type).filter(Boolean))];
    return [
      reviewFacts([
        reviewFact("assets", assets.length),
        reviewFact("types", types.join(", ")),
        reviewFact("generation cost", artifact.total_cost_usd != null ? fmtMoney(artifact.total_cost_usd) : null),
      ]),
      titledItems(assets),
      el("p", { class: "approval-guidance" }, "Inspect every generated take in the filmstrip below before approving compose."),
    ].filter(Boolean);
  }
  if (name === "edit_decisions") {
    return [
      reviewFacts([
        reviewFact("cuts", Array.isArray(artifact.cuts) ? artifact.cuts.length : null),
        reviewFact("runtime", artifact.render_runtime || (artifact.metadata || {}).render_runtime),
      ]),
      titledItems(artifact.cuts),
    ].filter(Boolean);
  }
  if (name === "render_report") {
    return [
      reviewFacts([
        reviewFact("outputs", Array.isArray(artifact.outputs) ? artifact.outputs.length : null),
        reviewFact("duration", artifact.duration_seconds != null ? fmtDuration(artifact.duration_seconds) : null),
      ]),
      titledItems(artifact.outputs),
    ].filter(Boolean);
  }
  if (name === "enhancement_report") {
    const vq = (artifact.enhancers || {}).video_quality || {};
    const aiHuman = (artifact.enhancers || {}).ai_human || {};
    return [
      reviewFacts([
        reviewFact("status", artifact.status),
        reviewFact("VQ profile", vq.profile || (vq.enabled ? "enabled" : "disabled")),
        reviewFact("AI Human", aiHuman.profile || (aiHuman.enabled ? "enabled" : (aiHuman.selection_mode || "disabled"))),
        reviewFact("audio sync", (artifact.qa_results || {}).audio_sync_ok ? "verified" : null),
      ]),
      titledItems([
        {
          title: "Input vs Enhanced Media",
          description: `${(artifact.input_media || {}).path || "source"} → ${(artifact.output_media || {}).path || "enhanced"}`,
        },
        vq.decision_reason ? { title: "Video Quality Rationale", description: vq.decision_reason } : null,
        aiHuman.decision_reason ? { title: "AI Human Rationale", description: aiHuman.decision_reason } : null,
      ].filter(Boolean)),
    ].filter(Boolean);
  }
  if (name === "publish_log") {
    return [
      reviewFacts([reviewFact("destinations", Array.isArray(artifact.entries) ? artifact.entries.length : null)]),
      titledItems((artifact.entries || []).map((entry) => ({
        title: entry.platform || entry.destination || "Publish destination",
        description: [entry.status, entry.url].filter(Boolean).join(" · "),
      }))),
    ].filter(Boolean);
  }
  return genericArtifactSummary(artifact);
}

function artifactReviewTitle(name, artifact, s) {
  if (name === "proposal_packet") {
    const selected = (artifact.selected_concept || {}).concept_id;
    const concept = (artifact.concept_options || []).find((item) => item.id === selected);
    return (concept && concept.title) || "Production proposal";
  }
  if (name === "research_brief") return artifact.topic || "Research brief";
  if (name === "scene_plan") return "Scene plan";
  if (name === "asset_manifest") return "Generated assets";
  if (name === "edit_decisions") return "Edit decisions";
  if (name === "render_report") return "Render report";
  if (name === "enhancement_report") return "Enhancement report";
  if (name === "publish_log") return "Publish plan";
  return artifact.title || artifact.name || s.title;
}

function renderApprovalReview(s) {
  const awaiting = s.stages.find((item) => item.status === "awaiting_human");
  if (!awaiting) return null;

  const names = artifactNamesForStage(awaiting);
  const entries = names
    .filter((name) => name !== "decision_log")
    .map((name) => [name, s.artifacts[name]])
    .filter(([, artifact]) => artifact && typeof artifact === "object");
  const stageIndex = s.stages.findIndex((item) => item.name === awaiting.name);
  const nextStage = stageIndex >= 0 ? s.stages[stageIndex + 1] : null;
  const review = awaiting.review || {};
  const reviewSummary = reviewSummaryText(review);

  const artifacts = entries.map(([name, artifact]) => el("article", {
    class: "approval-artifact",
    "data-artifact": name,
  },
    el("div", { class: "approval-artifact-kicker" }, humanize(name)),
    el("h2", {}, artifactReviewTitle(name, artifact, s)),
    ...artifactReviewContent(name, artifact),
  ));

  if (!artifacts.length) {
    artifacts.push(el("div", { class: "approval-missing", role: "alert" },
      el("b", {}, "Nothing reviewable was found. "),
      names.length
        ? `The ${awaiting.name} checkpoint declares ${names.map(humanize).join(", ")}, but Backlot could not load it.`
        : `The ${awaiting.name} checkpoint does not declare an artifact.`,
    ));
  }

  return el("section", { class: "approval-review", "data-stage": awaiting.name },
    el("div", { class: "approval-review-head" },
      el("div", {},
        el("div", { class: "approval-eyebrow" }, "REVIEW GATE"),
        el("h2", {}, `${humanize(awaiting.name)} is ready for your review`),
        el("p", {}, "Review the artifact here, then reply in chat to approve it or request changes."),
      ),
      el("span", { class: "approval-status" }, "PENDING APPROVAL"),
    ),
    reviewSummary ? el("div", { class: "approval-review-note" },
      el("b", {}, "SELF-REVIEW  "), shortText(reviewSummary, 260)) : null,
    el("div", { class: "approval-artifacts" }, artifacts),
    el("div", { class: "approval-review-foot" },
      el("span", {}, nextStage
        ? `Approval unlocks ${humanize(nextStage.name)}.`
        : "This is the final approval gate."),
      el("button", { type: "button", onclick: () => toggleDrawer(awaiting.name) }, "OPEN FULL ARTIFACT"),
    ),
  );
}

function openScriptModal() {
  const script = state && state.artifacts.script;
  if (!script) return;
  modal.innerHTML = "";
  modal.append(
    el("span", { class: "modal-close", onclick: closeModal }, "ESC · CLOSE"),
    el("div", { class: "modal-page" },
      el("div", { class: "script-card", style: "cursor:default" },
        el("div", { class: "sp-title" }, script.title || state.title),
        el("div", { class: "sp-meta" },
          `script · ${fmtDuration(script.total_duration_seconds)} · ${(script.sections || []).length} sections`),
        ...scriptSections(script, 0),
        el("div", { class: "sp-fade" }, "END"),
      )),
  );
  modal.classList.add("open");
}

function openNarrModal(card) {
  modal.innerHTML = "";
  const meta = [sceneLabel(card.id), card.section_label, fmtDuration(card.duration_seconds)]
    .filter(Boolean).join(" · ");
  modal.append(
    el("span", { class: "modal-close", onclick: closeModal }, "ESC · CLOSE"),
    el("div", { class: "modal-page" },
      el("div", { class: "script-card", style: "cursor:default" },
        el("div", { class: "sp-meta" }, meta),
        card.narration ? el("div", { class: "sp-action", style: "margin-left:0" }, card.narration) : null,
        card.shot_intent ? el("div", { class: "sp-paren", style: "margin-left:0" }, `Intent — ${card.shot_intent}`) : null,
        card.description ? el("div", { class: "sp-paren", style: "margin-left:0" }, card.description) : null,
      )),
  );
  modal.classList.add("open");
}

function closeModal() { modal.classList.remove("open"); }
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });
modal.addEventListener("click", (e) => { if (e.target === modal) closeModal(); });

// ---------------------------------------------------------------------------
// right rail: decisions, activity
// ---------------------------------------------------------------------------

function renderDecisions(s) {
  const log = s.artifacts.decision_log;
  const decisions = (log && log.decisions) || [];
  if (!decisions.length) return null;
  const body = el("div", { class: "panel-body" });
  // Collapse by category+subject: a decision that changed mid-run (e.g. voice
  // openai_onyx → chirp3) is superseded by the later entry — show the CURRENT
  // choice, not the first one recorded, and mark that it was revised.
  const current = new Map();
  decisions.forEach((d, i) => {
    const key = `${d.category || "decision"}::${d.subject || ""}`;
    const prev = current.get(key);
    current.set(key, { d, order: i, revised: prev ? prev.revised + 1 : 0 });
  });
  const shown = [...current.values()].sort((a, b) => b.order - a.order).slice(0, 8);
  for (const { d, revised } of shown) {
    const selLabel = (() => {
      // Prefer the human label of the selected option over its bare id.
      const opt = (d.options_considered || []).find((o) => (o.option_id ?? o.label) === d.selected);
      return (opt && opt.label) || d.selected || "";
    })();
    const alts = (d.options_considered || [])
      .filter((o) => (o.option_id ?? o.label) !== d.selected && (o.option_id || o.label));
    body.append(el("div", { class: "decision" },
      el("div", { class: "d-cat" }, `${d.category || "decision"}${d.confidence ? ` · ${d.confidence}` : ""}`,
        revised ? el("span", { class: "d-revised" }, " · revised") : null),
      el("div", { class: "d-pick" }, `${d.subject || ""} `, el("span", { class: "arrow" }, "→"), ` ${selLabel}`),
      d.reason ? el("div", { class: "d-why" }, d.reason) : null,
      alts.length ? el("div", { class: "d-alt" }, "also considered: ",
        alts.slice(0, 3).map((o, i) => [i ? " · " : "", el("s", {}, o.label || o.option_id)]).flat()) : null,
    ));
  }
  return el("div", { class: "panel" },
    el("div", { class: "panel-head" }, el("h2", {}, "Decisions"), el("span", { class: "meta" }, "decision_log.json")),
    body);
}

function renderActivity(s) {
  const events = s.events || [];
  if (!events.length) return null;
  const body = el("div", { class: "panel-body" });
  // A start is "running" only until a later finish/error for the same
  // tool+scene closes it — closed starts are dropped (the finish row tells
  // the story), unmatched starts render as live. Counted (not keyed-single)
  // so parallel runs of the same tool on the same scene stay visible.
  const open = new Map(); // key -> {count, ev}
  const rows = [];
  for (const ev of events) {
    const key = `${ev.tool}:${ev.scene_id || ""}`;
    if (ev.event === "start") {
      const slot = open.get(key) || { count: 0, ev };
      slot.count += 1;
      slot.ev = ev;
      open.set(key, slot);
    } else {
      const slot = open.get(key);
      if (slot) {
        slot.count -= 1;
        if (slot.count <= 0) open.delete(key);
      }
      rows.push(ev);
    }
  }
  for (const slot of open.values()) rows.push(slot.ev);
  rows.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  for (const ev of rows.slice(-10).reverse()) {
    let statusEl;
    if (ev.event === "finish") {
      statusEl = el("span", { class: `status ${ev.success === false ? "err" : "ok"}` },
        `${ev.success === false ? "✕" : "✓"}${ev.duration_s != null ? ` ${ev.duration_s.toFixed ? ev.duration_s.toFixed(1) : ev.duration_s}s` : ""}${ev.cost_usd ? ` ${fmtMoney(ev.cost_usd)}` : ""}`);
    } else if (ev.event === "error") {
      statusEl = el("span", { class: "status err" }, "✕");
    } else {
      statusEl = el("span", { class: "status run" }, "● running");
    }
    body.append(el("div", { class: "act-row" },
      el("span", { class: "t" }, fmtClock(ev.ts)),
      el("span", { class: "tool" }, ev.tool || ""),
      el("span", { class: "target" }, ev.scene_id || ""),
      statusEl,
    ));
  }
  return el("div", { class: "panel" },
    el("div", { class: "panel-head" }, el("h2", {}, "Activity"), el("span", { class: "meta" }, "events.jsonl")),
    body);
}

// ---------------------------------------------------------------------------
// storyboard filmstrip
// ---------------------------------------------------------------------------

function sceneLabel(id) {
  // "sc4" → "SC 04", "scene-11" → "SC 11", anything else → uppercased id
  const m = String(id).match(/(\d+)\s*$/);
  if (m) return `SC ${m[1].padStart(2, "0")}`;
  return String(id).toUpperCase().slice(0, 10);
}

function sceneCard(s, card) {
  const dur = card.duration_seconds;
  const width = Math.max(132, Math.min(300, 70 + (dur || 3) * 26));
  const wrap = el("div", { class: "scene-card", style: `width:${width}px` });

  const slate = el("div", { class: "sc-slate" },
    el("span", { class: "num" }, sceneLabel(card.id)),
    card.takes.length > 1 ? el("span", { class: "take" }, `T${card.takes.length}`) : null,
    card.hero_moment ? el("span", { class: "hero" }, "★ HERO") : null,
    el("span", { class: "dur" }, fmtDuration(dur)),
  );
  wrap.append(slate);

  // visual slot
  let thumb;
  if (card.generating) {
    thumb = el("div", { class: "thumb generating" },
      el("div", { class: "shimmer" }),
      el("div", { class: "gen-label" },
        el("span", {}, "◉ GENERATING"),
        el("span", { class: "sub" }, card.generating_tool || "")));
  } else if (card.visual && card.visual.exists) {
    const v = card.visual;
    const badge = [v.model || v.source_tool, v.cost_usd != null ? fmtMoney(v.cost_usd) : null,
      v.quality_score != null ? `q ${v.quality_score}` : null].filter(Boolean).join(" · ");
    if (v.type === "video") {
      thumb = el("div", { class: "thumb approved" },
        el("video", { src: mediaURL(s.project_id, v.path), muted: "", preload: "metadata", playsinline: "" }),
        el("span", { class: "play" }, "▶"),
        badge ? el("span", { class: "badge" }, badge) : null);
      thumb.onclick = () => {
        const vid = thumb.querySelector("video");
        if (vid.paused) vid.play(); else vid.pause();
      };
    } else {
      const img = el("img", { src: thumbURL(s.project_id, v.path, 640), loading: "lazy", alt: "" });
      // A thumbnail that fails to load must never show a broken-image icon —
      // fall back to the shot spec in place (F: broken links).
      img.onerror = () => {
        const t = img.closest(".thumb");
        if (!t) return;
        t.className = "thumb spec";
        t.innerHTML = "";
        t.append(el("div", { class: "spec-in" },
          el("div", { class: "spec-desc" }, card.description || "asset unavailable"),
          el("div", { class: "spec-shot" }, [card.framing, card.movement].filter(Boolean).join(" · ").slice(0, 70))));
      };
      thumb = el("div", { class: "thumb approved" }, img,
        v.snapshot ? el("span", { class: "badge" }, "snapshot") : (badge ? el("span", { class: "badge" }, badge) : null));
    }
  } else if (card.type === "animation") {
    // Bespoke/atelier scene with no snapshot yet — name it as such rather
    // than "no asset yet" (the composition IS the asset).
    thumb = el("div", { class: "thumb spec bespoke" },
      el("div", { class: "spec-in" },
        el("span", { class: "bespoke-tag" }, "◆ BESPOKE"),
        el("div", { class: "spec-desc" }, card.description || ""),
        el("div", { class: "spec-shot" }, "hand-authored composition")));
  } else if (card.visual && !card.visual.exists) {
    thumb = el("div", { class: "thumb missing" },
      el("div", { class: "spec-in" },
        el("span", { class: "warn-ic" }, "⚑"),
        el("div", { class: "spec-desc" }, "asset in manifest, file missing"),
        el("div", { class: "spec-shot" }, card.visual.path || "")));
  } else if (card.type === "text_card") {
    thumb = el("div", { class: "thumb textcard" },
      el("div", { class: "tc-copy" }, (card.narration || card.description || "").slice(0, 48)));
  } else if (card.required_assets.length) {
    thumb = el("div", { class: "thumb missing" },
      el("div", { class: "spec-in" },
        el("span", { class: "warn-ic" }, "⚑"),
        el("div", { class: "spec-desc" }, "no asset yet"),
        el("div", { class: "spec-shot" }, (card.required_assets[0].description || "").slice(0, 60))));
  } else {
    thumb = el("div", { class: "thumb spec" },
      el("div", { class: "spec-in" },
        el("div", { class: "spec-desc" }, card.description || ""),
        el("div", { class: "spec-shot" }, [card.framing, card.movement].filter(Boolean).join(" · ").slice(0, 70))));
  }
  wrap.append(thumb);

  // shot language chips
  const sl = card.shot_language;
  if (sl) {
    wrap.append(el("div", { class: "shotchips", style: "display:flex;flex-wrap:wrap;gap:4px;padding:7px 2px 0" },
      [sl.shot_size, sl.camera_movement, sl.lens_mm ? `${sl.lens_mm}mm` : null, sl.lighting_key]
        .filter(Boolean)
        .map((t) => el("span", { style: "font-family:var(--mono);font-size:calc(8.5px * var(--fs-scale));letter-spacing:.04em;color:#62626c;border:1px solid #212129;border-radius:3px;padding:1px 5px" }, String(t).replaceAll("_", " ")))));
  }

  // takes drawer
  if (card.takes.length > 1) {
    const takes = el("div", { class: "takes" });
    card.takes.forEach((t, i) => {
      const isActive = card.visual && (
        t === card.visual
        || (t.path && t.path === card.visual.path)
        || (t.id && t.id === card.visual.id)
      );
      const tk = el("span", { class: `tk${isActive ? " active" : ""}`, title: `take ${i + 1}` });
      if (t.exists && t.type === "image") tk.append(el("img", { src: thumbURL(s.project_id, t.path, 320), loading: "lazy", alt: "" }));
      takes.append(tk);
    });
    takes.append(el("span", { class: "tk-label" }, `${card.takes.length} TAKES`));
    wrap.append(takes);
  }

  // narration + audio — clickable to read in full (F: narration text cut off)
  if (card.narration) {
    const long = card.narration.length > 90;
    wrap.append(el("div", {
      class: `narr${long ? " clip" : ""}`,
      title: "Click to read the full narration",
      onclick: () => openNarrModal(card),
    }, card.narration, long ? el("span", { class: "narr-more" }, "⤢") : null));
  } else if (card.shot_intent || card.description) {
    wrap.append(el("div", { class: "narr tc-note" }, (card.shot_intent || card.description || "").slice(0, 110)));
  }
  const narrAudio = card.audio.find((a) => a.exists && (a.type === "narration" || a.type === "audio"));
  if (narrAudio) {
    const wave = el("div", { class: "wave", style: "cursor:pointer", title: "Play narration" });
    waveBars(wave, card.id + narrAudio.path);
    wave.append(el("span", { class: "wv-time" }, narrAudio.duration_seconds ? fmtDuration(narrAudio.duration_seconds) : "♪"));
    wave.onclick = () => {
      player.src = mediaURL(s.project_id, narrAudio.path);
      player.play();
    };
    wrap.append(wave);
  }
  return wrap;
}

function renderStoryboard(s) {
  const board = s.storyboard;
  if (!board) return null;
  const strip = el("div", { class: "filmstrip" });
  for (const card of board.scenes) strip.append(sceneCard(s, card));
  return el("div", {},
    el("div", { class: "section-title" }, "Storyboard",
      el("span", { class: "meta" },
        `${board.scenes.length} scenes${board.total_duration_seconds ? ` · ${fmtDuration(board.total_duration_seconds)}` : ""} · card width ∝ duration`)),
    el("div", { class: "strip-outer" }, strip));
}

// ---------------------------------------------------------------------------
// renders + degraded media
// ---------------------------------------------------------------------------

function renderRenders(s) {
  const renders = s.media.renders;
  if (!renders.length) return null;
  if (activeRender >= renders.length) activeRender = 0;
  const current = renders[activeRender];

  const compareBtn = renders.length >= 2 ? el("button", {
    class: `ver-chip${compareMode ? " active" : ""}`,
    style: "cursor:pointer; margin-left:8px;",
    onclick: () => { compareMode = !compareMode; render(); }
  }, compareMode ? "✕ Exit Comparison" : "⇄ Compare Before / After") : null;

  if (compareMode && renders.length >= 2) {
    const beforeRender = renders[0];
    const afterRender = renders[activeRender === 0 ? 1 : activeRender];
    const splitView = el("div", { style: "display:grid; grid-template-columns: 1fr 1fr; gap:12px; margin-bottom:8px;" },
      el("div", {},
        el("div", { class: "meta", style: "font-weight:bold; margin-bottom:4px;" }, `Before: ${beforeRender.path.split("/").pop()}`),
        el("div", { class: "render-hero" }, el("video", {
          src: mediaURL(s.project_id, beforeRender.path),
          poster: thumbURL(s.project_id, beforeRender.path, 1280),
          controls: "",
          preload: "metadata",
        }))
      ),
      el("div", {},
        el("div", { class: "meta", style: "font-weight:bold; margin-bottom:4px;" }, `After: ${afterRender.path.split("/").pop()}`),
        el("div", { class: "render-hero" }, el("video", {
          src: mediaURL(s.project_id, afterRender.path),
          poster: thumbURL(s.project_id, afterRender.path, 1280),
          controls: "",
          preload: "metadata",
        }))
      )
    );

    const versions = el("div", { class: "render-meta" },
      renders.map((r, i) => el("span", {
        class: `v${i === activeRender ? " active" : ""}`,
        onclick: () => { activeRender = i; render(); },
      }, `${r.path.split("/").pop()}${r.at_root ? " · root" : ""}`)),
      el("span", { style: "margin-left:auto" }, `${(current.size / 1048576).toFixed(1)} MB`),
    );

    return el("div", {},
      el("div", { class: "section-title" }, "Renders",
        el("span", { class: "meta" }, `${renders.length} version${renders.length === 1 ? "" : "s"}`),
        compareBtn),
      splitView,
      versions);
  }

  // Full re-renders (every SSE refresh) must not reset an in-progress
  // watch: carry playback position/state over to the recreated element.
  const prev = document.querySelector(".render-hero video");
  const src = mediaURL(s.project_id, current.path);
  const poster = thumbURL(s.project_id, current.path, 1280);
  const video = el("video", { src, poster, controls: "", preload: "metadata" });
  video.addEventListener("click", () => { if (video.paused) video.play().catch(() => {}); });
  if (prev && prev.getAttribute("src") === src && (prev.currentTime > 0 || !prev.paused)) {
    const t = prev.currentTime;
    const wasPlaying = !prev.paused && !prev.ended;
    video.addEventListener("loadedmetadata", () => { video.currentTime = t; }, { once: true });
    video.setAttribute("preload", "metadata");
    if (wasPlaying) video.autoplay = true;
  }
  const versions = el("div", { class: "render-meta" },
    renders.map((r, i) => el("span", {
      class: `v${i === activeRender ? " active" : ""}`,
      onclick: () => { activeRender = i; render(); },
    }, `${r.path.split("/").pop()}${r.at_root ? " · root" : ""}`)),
    el("span", { style: "margin-left:auto" }, `${(current.size / 1048576).toFixed(1)} MB`),
  );
  return el("div", {},
    el("div", { class: "section-title" }, "Renders",
      el("span", { class: "meta" }, `${renders.length} version${renders.length === 1 ? "" : "s"}`),
      compareBtn),
    el("div", { class: "render-hero" }, video),
    versions);
}

function renderFoundMedia(s) {
  // Degraded view: show discovered snapshots when there's no storyboard.
  if (s.storyboard || !s.media.snapshots.length) return null;
  const grid = el("div", { class: "found-grid" });
  for (const snap of s.media.snapshots.slice(0, 12)) {
    grid.append(el("div", { class: "thumb" },
      el("img", { src: thumbURL(s.project_id, snap.path, 640), loading: "lazy", alt: "" })));
  }
  return el("div", {},
    el("div", { class: "section-title" }, "What the watcher found",
      el("span", { class: "meta" }, "snapshots / verification frames")),
    grid);
}

function renderNoState(s) {
  if (s.has_pipeline_state) return null;
  return el("div", { class: "notice", style: "border-color:#2b2b33;background:var(--surface-2);color:var(--text-3)" },
    el("span", { style: "font-size:calc(15px * var(--fs-scale))" }, "◌"),
    el("span", {},
      el("b", { style: "color:var(--text-2)" }, "No pipeline state. "),
      "This project has no checkpoints — Backlot is showing what it found on disk. ",
      "Runs that follow the checkpoint protocol get the full board."));
}

function renderAwaitingNotice(s) {
  const awaiting = s.stages.find((x) => x.status === "awaiting_human");
  if (!awaiting) return null;
  return el("div", { class: "notice" },
    el("span", { style: "font-size:calc(16px * var(--fs-scale))" }, "◈"),
    el("span", {},
      el("b", {}, `The ${awaiting.name} stage is waiting for your review. `),
      "The agent is paused at this gate — reply ", el("b", {}, "in chat"), " to approve or request changes."));
}

// ---------------------------------------------------------------------------
// replay — scrub a completed run from its timestamps
// ---------------------------------------------------------------------------

// Python writers emit tz-aware UTC isoformat, but treat tz-naive strings as
// UTC too — mixing local-parsed and UTC-parsed timestamps would skew replay
// ordering by the user's UTC offset.
const ts = (iso) => {
  if (!iso) return null;
  let s = String(iso);
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(s)) s += "Z";
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
};

function replayBounds(s) {
  const moments = [];
  for (const st of s.stages) {
    for (const h of st.history_entries || []) {
      const t = ts(h.timestamp);
      if (t) moments.push(t);
    }
  }
  for (const ev of s.events || []) {
    const t = ts(ev.ts);
    if (t) moments.push(t);
  }
  if (moments.length < 2) return null;
  return { t0: Math.min(...moments), t1: Math.max(...moments) };
}

function stateAt(s, T) {
  const view = structuredClone(s);
  for (const st of view.stages) {
    const past = (st.history_entries || []).filter((h) => ts(h.timestamp) != null && ts(h.timestamp) <= T);
    if (!past.length) {
      st.status = "pending"; st.review = null; st.timestamp = null;
      st.gate_skipped = false; st.partial_progress = null;
    } else {
      const cur = past[past.length - 1];
      st.status = cur.status || "pending";
      st.timestamp = cur.timestamp;
    }
  }
  view.events = (view.events || []).filter((ev) => ts(ev.ts) != null && ts(ev.ts) <= T);

  // Storyboard: visuals appear as their scene finishes (events) or when the
  // assets stage has completed as of T (legacy runs without events).
  if (view.storyboard) {
    const assetsStage = view.stages.find((x) => x.name === "assets");
    const assetsDone = assetsStage && assetsStage.status === "completed";
    const finished = new Set();
    const startedNow = new Map();
    for (const ev of view.events) {
      if (!ev.scene_id) continue;
      if (ev.event === "finish") { finished.add(ev.scene_id); startedNow.delete(ev.scene_id); }
      else if (ev.event === "start") startedNow.set(ev.scene_id, ev);
      else if (ev.event === "error") startedNow.delete(ev.scene_id);
    }
    const scenePlanStage = view.stages.find((x) => x.name === "scene_plan");
    const scenePlanDone = scenePlanStage && ["completed", "awaiting_human"].includes(scenePlanStage.status);
    if (!scenePlanDone) {
      view.storyboard = null;
    } else {
      for (const card of view.storyboard.scenes) {
        const visible = assetsDone || finished.has(card.id);
        if (!visible) { card.visual = null; card.takes = []; card.audio = []; }
        card.generating = startedNow.has(card.id);
        card.generating_tool = (startedNow.get(card.id) || {}).tool;
      }
    }
  }
  // Final artifacts hide until their stage happened — for every project
  // shape, storyboard or not (a degraded run must not show the finished
  // movie before its stages ran).
  const scriptStage = view.stages.find((x) => x.name === "script");
  if (!(scriptStage && ["completed", "awaiting_human"].includes(scriptStage.status))) {
    delete view.artifacts.script;
  }
  const composeStage = view.stages.find((x) => x.name === "compose");
  if (!(composeStage && composeStage.status === "completed")) {
    view.media.renders = [];
  }
  return view;
}

function renderReplayBar(s) {
  const bounds = replayBounds(s);
  if (!bounds) return null;
  if (!replay) {
    // collapsed: just the entry button
    return el("div", { class: "replay-bar", style: "justify-content:flex-end" },
      el("span", { class: "rp-time" }, "scrub the whole run"),
      el("span", { class: "rp-btn", onclick: startReplay }, "▶ REPLAY RUN"));
  }
  const pos = (replay.t - replay.t0) / Math.max(1, replay.t1 - replay.t0);
  const timeLabel = el("span", { class: "rp-time" },
    new Date(replay.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  const setT = (value) => {
    replay.t = replay.t0 + (Number(value) / 1000) * (replay.t1 - replay.t0);
    timeLabel.textContent = new Date(replay.t)
      .toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  };
  return el("div", { class: "replay-bar" },
    el("span", { class: "rp-btn", onclick: toggleReplayPlay }, replay.playing ? "❚❚" : "▶"),
    el("input", {
      type: "range", min: "0", max: "1000", value: String(Math.round(pos * 1000)),
      // A full render() would destroy this slider mid-drag: while dragging,
      // only pause + track the time label; re-render the board on release.
      onpointerdown: () => { replay.playing = false; },
      oninput: (e) => setT(e.target.value),
      onchange: (e) => { setT(e.target.value); render(); },
    }),
    timeLabel,
    el("span", { class: "rp-btn", onclick: stopReplay }, "✕ LIVE"),
  );
}

let replayTimer = null;

function startReplay() {
  const bounds = replayBounds(state);
  if (!bounds) return;
  replay = { ...bounds, t: bounds.t0, playing: true };
  document.body.classList.add("replaying");
  scheduleTick();
  render();
}

function stopReplay() {
  replay = null;
  clearTimeout(replayTimer);
  document.body.classList.remove("replaying");
  render();
}

function toggleReplayPlay() {
  if (!replay) return;
  replay.playing = !replay.playing;
  if (replay.playing) scheduleTick();
  render();
}

function scheduleTick() {
  // Single pending tick, ever — rapid pause/play must not stack chains.
  clearTimeout(replayTimer);
  replayTimer = setTimeout(tickReplay, 100);
}

function tickReplay() {
  if (!replay || !replay.playing) return;
  // A full run replays in ~20 seconds regardless of real duration
  // (10 renders/second — full re-render per tick, keep it modest).
  const step = (replay.t1 - replay.t0) / 200;
  replay.t = Math.min(replay.t1, replay.t + step);
  if (replay.t >= replay.t1) replay.playing = false;
  render();
  if (replay.playing) scheduleTick();
}

// ---------------------------------------------------------------------------
// CineForge Matrix — Studio Views & Terminal Extensions
// ---------------------------------------------------------------------------

let currentView = "control_room";
let cachedVoices = null;
let cachedFaces = null;
let cachedCharacters = null;
let cachedProviders = null;

function initMatrixRain() {
  const canvas = document.getElementById("matrix-rain");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    canvas.style.display = "none";
    return;
  }

  let width = (canvas.width = window.innerWidth);
  let height = (canvas.height = window.innerHeight);

  window.addEventListener("resize", () => {
    width = canvas.width = window.innerWidth;
    height = canvas.height = window.innerHeight;
  });

  const chars = "0123456789ABCDEFｦｱｳｴｵｶｷｹｺｻｼｽｾｿﾀﾂﾃﾅﾆﾇﾈﾊﾋﾎﾏﾐﾑﾒﾓﾔﾕﾗﾘﾜ".split("");
  const fontSize = 13;
  const columns = Math.floor(width / fontSize);
  const drops = Array(columns).fill(1);

  let lastTime = 0;
  const fpsInterval = 1000 / 22;

  function draw(time) {
    if (document.hidden) {
      requestAnimationFrame(draw);
      return;
    }
    const delta = time - lastTime;
    if (delta > fpsInterval) {
      lastTime = time - (delta % fpsInterval);

      ctx.fillStyle = "rgba(5, 8, 5, 0.08)";
      ctx.fillRect(0, 0, width, height);

      ctx.font = `${fontSize}px 'JetBrains Mono', monospace`;

      for (let i = 0; i < drops.length; i++) {
        const char = chars[Math.floor(Math.random() * chars.length)];
        ctx.fillStyle = i % 4 === 0 ? "#42FF9A" : "#00FF66";
        ctx.fillText(char, i * fontSize, drops[i] * fontSize);

        if (drops[i] * fontSize > height && Math.random() > 0.975) {
          drops[i] = 0;
        }
        drops[i]++;
      }
    }
    requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
}

// Start matrix digital rain on boot
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initMatrixRain);
} else {
  initMatrixRain();
}

function renderMatrixNav() {
  const nav = el("div", { class: "matrix-nav" });
  const tabs = [
    { id: "control_room", label: "CONTROL ROOM" },
    { id: "storyboard", label: "STORYBOARD" },
    { id: "voice_lab", label: "VOICE LAB" },
    { id: "face_lab", label: "FACE LAB" },
    { id: "tts_priority", label: "TTS PRIORITY" },
    { id: "image_priority", label: "IMAGE PRIORITY" },
    { id: "assets", label: "ASSETS" },
    { id: "decisions", label: "DECISIONS" },
    { id: "providers", label: "PROVIDERS" },
  ];

  for (const t of tabs) {
    const btn = el("button", {
      class: `matrix-tab${currentView === t.id ? " active" : ""}`,
      type: "button",
      onclick: () => {
        currentView = t.id;
        render();
      },
    }, `[${t.label}]`);
    nav.append(btn);
  }
  return nav;
}

// Voice Lab View
function renderVoiceLab(s) {
  const container = el("div", { class: "lab-container" });
  const head = el("div", { class: "lab-head" },
    el("h2", {}, "VOICE IDENTITY STUDIO"),
    el("div", { style: "display:flex;gap:8px;align-items:center;" },
      el("span", { class: "lang-badge" }, "bn-IN (বাংলা)"),
      el("span", { class: "lang-badge" }, "hi-IN (हिंदी)"),
      el("span", { class: "lang-badge" }, "en-US (English)"),
    ),
  );
  container.append(head);

  const grid = el("div", { class: "lab-grid", id: "voice-lab-grid" },
    el("div", { class: "identity-card", style: "color:var(--matrix-muted)" }, "Loading voice identities from sample-files/voices/...")
  );
  container.append(grid);

  // Async load voice profiles
  getJSON("/api/identity/voices").then((voices) => {
    cachedVoices = voices;
    grid.innerHTML = "";
    if (!voices || voices.length === 0) {
      grid.append(el("div", { class: "identity-card" }, "No voice profiles found in sample-files/voices/."));
      return;
    }
    for (const v of voices) {
      const card = el("div", { class: "identity-card" });
      const cardHead = el("div", { class: "identity-card-head" },
        el("div", {},
          el("h3", {}, v.name || v.profile_id),
          el("span", { class: "lang-badge" }, v.primary_language || "en-US"),
        ),
        el("span", { class: `consent-badge ${v.consent_verified ? "verified" : "unverified"}` },
          v.consent_verified ? "CONSENT VERIFIED ✓" : "CONSENT PENDING ⚠"
        )
      );
      card.append(cardHead);

      if (v.description) {
        card.append(el("p", { class: "identity-card-desc" }, v.description));
      }

      const metaRow = el("div", { style: "display:flex;gap:12px;font-family:var(--mono);font-size:11px;color:var(--matrix-muted);" },
        el("span", {}, `Type: ${v.voice_type || "narration"}`),
        el("span", {}, `Rate: ${v.default_speaking_rate || 1.0}x`),
        el("span", {}, `Pitch: ${v.pitch_semitones || 0}st`),
      );
      card.append(metaRow);

      // Samples list
      const samplesList = el("div", { style: "display:flex;flex-direction:column;gap:6px;margin-top:6px;" });
      if (v.samples && v.samples.length > 0) {
        for (const sm of v.samples) {
          const sRow = el("div", { class: "voice-wave", style: "cursor:pointer;", title: `Play ${sm.filename}` },
            el("span", { style: "font-family:var(--mono);font-size:11px;color:var(--matrix-green);flex:1;" }, `▶ ${sm.filename}`),
            el("span", { style: "font-family:var(--mono);font-size:10px;color:var(--matrix-muted);" }, sm.duration_seconds ? `${sm.duration_seconds}s` : "audio"),
          );
          sRow.onclick = () => {
            player.src = `/identity-media/${sm.relative_path}`;
            player.play();
          };
          samplesList.append(sRow);
        }
      } else {
        samplesList.append(el("div", { style: "font-family:var(--mono);font-size:11px;color:var(--matrix-muted);font-style:italic;" }, "No audio samples in profile/samples/. Add .wav files to enable cloning."));
      }
      card.append(samplesList);

      grid.append(card);
    }
  }).catch((err) => {
    grid.innerHTML = `<div class="identity-card" style="color:var(--matrix-error)">Error loading voices: ${err}</div>`;
  });

  return container;
}

// ---------------------------------------------------------------------------
// TTS Priority & Fallback Studio View
// ---------------------------------------------------------------------------

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${res.status}: ${text || res.statusText}`);
  }
  return res.json();
}

function renderTTSPriorityView() {
  const container = el("div", { class: "lab-container" });
  const head = el("div", { class: "lab-head" },
    el("div", {},
      el("h2", {}, "TTS PROVIDER PRIORITY & FALLBACK ENGINE"),
      el("span", { style: "font-family:var(--mono);font-size:12px;color:var(--matrix-muted);" },
        "Strict Priority: OpenAI.fm [PRIMARY] ➔ Kokoro TTS ➔ VoxCPM2 ➔ Free OSS ➔ OpenAI Official [PAID]"
      ),
    ),
    el("div", { id: "tts-top-badges", style: "display:flex;gap:8px;align-items:center;" })
  );
  container.append(head);

  const mainGrid = el("div", { style: "display:flex;flex-direction:column;gap:16px;margin-top:16px;" });
  container.append(mainGrid);

  function loadAndRenderStatus() {
    mainGrid.innerHTML = `<div class="identity-card" style="color:var(--matrix-muted)">Loading TTS provider configuration & status...</div>`;

    getJSON("/api/tts/status").then((status) => {
      mainGrid.innerHTML = "";

      // Top badges in header
      const topBadges = document.getElementById("tts-top-badges");
      if (topBadges) {
        topBadges.innerHTML = "";
        const activeName = status.current_active_provider ? status.current_active_provider.label : "NONE";
        const isPrimary = status.current_active_provider && status.current_active_provider.key === "openaifm";
        topBadges.append(
          el("span", { class: `consent-badge ${isPrimary ? "verified" : "unverified"}`, style: "font-size:11px;" },
            `ACTIVE: ${activeName.toUpperCase()} ${isPrimary ? "★ [PRIMARY]" : "⇲ [FALLBACK]"}`
          ),
          el("span", { class: "chip", style: "font-family:var(--mono);font-size:11px;" },
            `STATUS: ${status.fallback_status.toUpperCase()}`
          )
        );
      }

      // 1. Controls bar
      const controlsBar = el("div", {
        style: "display:flex;gap:12px;align-items:center;background:var(--matrix-surface);border:1px solid var(--matrix-border);border-radius:6px;padding:12px 16px;flex-wrap:wrap;"
      });

      // Auto-fallback toggle
      const autoFallbackBtn = el("button", {
        type: "button",
        class: "matrix-tab",
        style: `font-size:11px;padding:6px 12px;border:1px solid ${status.auto_fallback ? "var(--matrix-green)" : "var(--matrix-border)"};color:${status.auto_fallback ? "var(--matrix-green)" : "var(--matrix-muted)"};`,
        onclick: async () => {
          await postJSON("/api/tts/config", { auto_fallback: !status.auto_fallback });
          loadAndRenderStatus();
        },
      }, `AUTO-FALLBACK: ${status.auto_fallback ? "ENABLED ✓" : "DISABLED ✗"}`);
      controlsBar.append(autoFallbackBtn);

      // Manual mode toggle
      const manualModeBtn = el("button", {
        type: "button",
        class: "matrix-tab",
        style: `font-size:11px;padding:6px 12px;border:1px solid ${status.manual_mode ? "var(--matrix-warning)" : "var(--matrix-border)"};color:${status.manual_mode ? "var(--matrix-warning)" : "var(--matrix-muted)"};`,
        onclick: async () => {
          await postJSON("/api/tts/config", { manual_mode: !status.manual_mode });
          loadAndRenderStatus();
        },
      }, `MANUAL MODE: ${status.manual_mode ? "ACTIVE ⚠ (NO FALLBACK)" : "INACTIVE (PRIORITY FLOW)"}`);
      controlsBar.append(manualModeBtn);

      // Paid providers protection toggle
      const paidBtn = el("button", {
        type: "button",
        class: "matrix-tab",
        style: `font-size:11px;padding:6px 12px;border:1px solid ${status.allow_paid_providers ? "var(--matrix-error)" : "var(--matrix-border-bright)"};color:${status.allow_paid_providers ? "var(--matrix-error)" : "var(--matrix-green-soft)"};`,
        onclick: async () => {
          const next = !status.allow_paid_providers;
          if (next && !confirm("Warning: Enabling paid providers permits OpenAI API to incur billing charges if free providers fail. Proceed?")) {
            return;
          }
          await postJSON("/api/tts/config", { allow_paid_providers: next });
          loadAndRenderStatus();
        },
      }, `PAID PROVIDERS: ${status.allow_paid_providers ? "ALLOWED ⚠ (PAID FALLBACK ON)" : "DISABLED 🛡 (NO SILENT CHARGES)"}`);
      controlsBar.append(paidBtn);

      // Reset to default priority button
      const resetBtn = el("button", {
        type: "button",
        class: "matrix-tab",
        style: "font-size:11px;padding:6px 12px;margin-left:auto;",
        onclick: async () => {
          await postJSON("/api/tts/config", {
            provider_priority: ["openaifm", "kokoro", "voxcpm2", "speechma", "piper", "indic", "mms", "f5", "openai"],
          });
          loadAndRenderStatus();
        },
      }, "↺ RESTORE STRICT PRIORITY");
      controlsBar.append(resetBtn);

      mainGrid.append(controlsBar);

      // 2. Recent Fallback Event Banner (if any)
      if (status.last_fallback_event) {
        const ev = status.last_fallback_event;
        const banner = el("div", {
          style: "background:rgba(255,181,71,0.08);border:1px solid var(--matrix-warning);border-radius:6px;padding:12px 16px;display:flex;flex-direction:column;gap:4px;"
        },
          el("div", { style: "display:flex;gap:8px;align-items:center;" },
            el("span", { style: "color:var(--matrix-warning);font-weight:700;font-size:12px;" }, "⚠ RECENT FALLBACK EVENT LOGGED"),
            el("span", { style: "color:var(--matrix-muted);font-family:var(--mono);font-size:10px;" }, fmtAgo(ev.timestamp))
          ),
          el("div", { style: "font-family:var(--mono);font-size:11px;color:var(--matrix-text);" },
            el("span", { style: "color:var(--matrix-error);" }, `Failed Provider: ${ev.failed_provider}`),
            el("span", { style: "color:var(--matrix-muted);" }, ` ➔ `),
            el("span", { style: "color:var(--matrix-green);" }, `Fallback Provider Used: ${ev.used_provider}`)
          ),
          el("div", { style: "font-family:var(--mono);font-size:11px;color:var(--matrix-muted);" },
            `Reason: ${ev.reason}`
          )
        );
        mainGrid.append(banner);
      }

      // 3. Provider Priority Table / Cards
      const tableCard = el("div", { class: "identity-card", style: "padding:0;overflow:hidden;" });
      const tableHead = el("div", {
        style: "display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-bottom:1px solid var(--matrix-border);background:var(--matrix-panel);"
      },
        el("h3", { style: "margin:0;font-size:13px;letter-spacing:1px;" }, "PROVIDER PRIORITY ORDER & ELIGIBILITY"),
        el("span", { style: "font-family:var(--mono);font-size:11px;color:var(--matrix-muted);" },
          "Items attempted top-to-bottom on failure"
        )
      );
      tableCard.append(tableHead);

      const listContainer = el("div", { style: "display:flex;flex-direction:column;" });
      const providers = status.providers || [];

      providers.forEach((p, idx) => {
        const isCurrentActive = status.current_active_provider && status.current_active_provider.key === p.key;
        const row = el("div", {
          style: `display:flex;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid var(--matrix-border);background:${isCurrentActive ? "rgba(0,255,102,0.03)" : "transparent"};flex-wrap:wrap;`
        });

        // Priority index badge
        const rankPill = el("span", {
          class: "chip",
          style: `font-family:var(--mono);font-size:11px;font-weight:700;color:${p.is_primary ? "var(--matrix-green)" : "var(--matrix-text)"};`
        }, `#${idx + 1}`);
        row.append(rankPill);

        // Name & Type
        const infoCol = el("div", { style: "flex:1;min-width:200px;" },
          el("div", { style: "display:flex;gap:8px;align-items:center;" },
            el("span", { style: "font-weight:600;font-size:13px;color:var(--matrix-text);" }, p.label),
            p.is_primary ? el("span", { class: "lang-badge", style: "background:rgba(0,255,102,0.15);color:var(--matrix-green);" }, "PRIMARY") : null,
            p.is_paid ? el("span", { class: "lang-badge", style: "background:rgba(255,69,69,0.15);color:var(--matrix-error);" }, "PAID API") : el("span", { class: "lang-badge" }, "FREE / OSS"),
            isCurrentActive ? el("span", { class: "lang-badge", style: "background:var(--matrix-green);color:#050805;font-weight:700;" }, "ACTIVE NOW") : null
          ),
          el("div", { style: "font-family:var(--mono);font-size:10px;color:var(--matrix-muted);margin-top:2px;" },
            p.description || p.tool_name
          )
        );
        row.append(infoCol);

        // Availability badge
        const availBadge = el("span", {
          class: `provider-pill ${p.available ? "ok" : "miss"}`,
          style: "font-size:10px;padding:3px 8px;"
        }, p.available ? `✓ READY (${p.status})` : `✗ ${p.status.toUpperCase()}`);
        row.append(availBadge);

        // Up / Down reorder buttons
        const orderBtns = el("div", { style: "display:flex;gap:4px;" },
          el("button", {
            type: "button",
            class: "matrix-tab",
            style: "padding:2px 8px;font-size:11px;",
            disabled: idx === 0,
            title: "Move up in priority",
            onclick: async () => {
              if (idx === 0) return;
              const newP = [...status.provider_priority];
              const temp = newP[idx - 1];
              newP[idx - 1] = newP[idx];
              newP[idx] = temp;
              await postJSON("/api/tts/config", { provider_priority: newP });
              loadAndRenderStatus();
            }
          }, "▲"),
          el("button", {
            type: "button",
            class: "matrix-tab",
            style: "padding:2px 8px;font-size:11px;",
            disabled: idx === providers.length - 1,
            title: "Move down in priority",
            onclick: async () => {
              if (idx === providers.length - 1) return;
              const newP = [...status.provider_priority];
              const temp = newP[idx + 1];
              newP[idx + 1] = newP[idx];
              newP[idx] = temp;
              await postJSON("/api/tts/config", { provider_priority: newP });
              loadAndRenderStatus();
            }
          }, "▼")
        );
        row.append(orderBtns);

        // Enable / Disable toggle
        const toggleBtn = el("button", {
          type: "button",
          class: "matrix-tab",
          style: `font-size:10px;padding:4px 10px;border:1px solid ${p.is_enabled ? "var(--matrix-green)" : "var(--matrix-border)"};color:${p.is_enabled ? "var(--matrix-green)" : "var(--matrix-muted)"};`,
          onclick: async () => {
            const enabledMap = {};
            providers.forEach(item => { enabledMap[item.key] = item.is_enabled; });
            enabledMap[p.key] = !p.is_enabled;
            await postJSON("/api/tts/config", { enabled_providers: enabledMap });
            loadAndRenderStatus();
          }
        }, p.is_enabled ? "ENABLED" : "DISABLED");
        row.append(toggleBtn);

        listContainer.append(row);
      });

      tableCard.append(listContainer);
      mainGrid.append(tableCard);

      // 4. Live Synthesis & Fallback Verification Console
      const testCard = el("div", { class: "identity-card" });
      testCard.append(
        el("div", { class: "identity-card-head" },
          el("h3", {}, "LIVE AUDIO SYNTHESIS & REAL VALIDATION CONSOLE"),
          el("span", { class: "lang-badge" }, "Audio Byte Header Verification")
        )
      );

      const form = el("div", { style: "display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px;" });

      // Text input
      const textGroup = el("div", { style: "grid-column:1 / -1;display:flex;flex-direction:column;gap:4px;" },
        el("label", { style: "font-family:var(--mono);font-size:11px;color:var(--matrix-muted);" }, "Narration Text (English / Hindi / Bengali):"),
        el("textarea", {
          id: "tts-test-text",
          rows: "2",
          style: "background:var(--matrix-surface);border:1px solid var(--matrix-border);color:var(--matrix-text);padding:8px;font-family:var(--mono);font-size:12px;border-radius:4px;",
        }, "CineForge voice synthesis with primary OpenAI.fm and automatic multi-tier fallback.")
      );
      form.append(textGroup);

      // Voice selection
      const voiceGroup = el("div", { style: "display:flex;flex-direction:column;gap:4px;" },
        el("label", { style: "font-family:var(--mono);font-size:11px;color:var(--matrix-muted);" }, "Voice (fable, alloy, ash, coral, echo, onyx, shimmer):"),
        el("input", {
          id: "tts-test-voice",
          type: "text",
          value: "fable",
          style: "background:var(--matrix-surface);border:1px solid var(--matrix-border);color:var(--matrix-text);padding:6px 8px;font-family:var(--mono);font-size:12px;border-radius:4px;",
        })
      );
      form.append(voiceGroup);

      // Instructions
      const instGroup = el("div", { style: "display:flex;flex-direction:column;gap:4px;" },
        el("label", { style: "font-family:var(--mono);font-size:11px;color:var(--matrix-muted);" }, "Narration Instructions (Emotion / Style):"),
        el("input", {
          id: "tts-test-instructions",
          type: "text",
          value: "Speak with clear authority and cinematic pacing.",
          style: "background:var(--matrix-surface);border:1px solid var(--matrix-border);color:var(--matrix-text);padding:6px 8px;font-family:var(--mono);font-size:12px;border-radius:4px;",
        })
      );
      form.append(instGroup);

      testCard.append(form);

      // Action row & result box
      const actionRow = el("div", { style: "display:flex;gap:12px;align-items:center;margin-top:16px;" });
      const resultBox = el("div", {
        id: "tts-test-result",
        style: "display:none;margin-top:16px;background:var(--matrix-surface);border:1px solid var(--matrix-border);border-radius:6px;padding:12px 16px;flex-direction:column;gap:8px;"
      });

      const synthBtn = el("button", {
        type: "button",
        class: "matrix-tab",
        style: "padding:8px 20px;font-size:12px;font-weight:700;border:1px solid var(--matrix-green);color:var(--matrix-green);",
        onclick: async () => {
          const txt = document.getElementById("tts-test-text").value.trim();
          const vc = document.getElementById("tts-test-voice").value.trim() || "fable";
          const inst = document.getElementById("tts-test-instructions").value.trim();

          if (!txt) {
            alert("Please provide text to synthesize.");
            return;
          }

          synthBtn.disabled = true;
          synthBtn.textContent = "SYNTHESIZING & VALIDATING...";
          resultBox.style.display = "flex";
          resultBox.innerHTML = `<span style="font-family:var(--mono);font-size:11px;color:var(--matrix-muted);">Executing TTS priority fallback loop and validating audio bytes...</span>`;

          try {
            const resp = await postJSON("/api/tts/synthesize", {
              text: txt,
              voice: vc,
              instructions: inst,
              allow_paid: status.allow_paid_providers,
              auto_fallback: status.auto_fallback,
              manual_mode: status.manual_mode,
            });

            if (!resp.success) {
              resultBox.innerHTML = `
                <div style="color:var(--matrix-error);font-weight:700;font-size:12px;">SYNTHESIS FAILED</div>
                <div style="font-family:var(--mono);font-size:11px;color:var(--matrix-muted);">${resp.error || "Unknown error"}</div>
              `;
            } else {
              const d = resp.data || {};
              const audioPath = d.output_path || (resp.artifacts && resp.artifacts[0]);
              const audioSrc = audioPath ? `/api/tts/preview-audio?path=${encodeURIComponent(audioPath)}` : null;

              resultBox.innerHTML = "";
              const resHeader = el("div", { style: "display:flex;gap:8px;align-items:center;" },
                el("span", { class: "consent-badge verified", style: "font-size:11px;" }, "REAL AUDIO VALIDATED ✓"),
                el("span", { class: "chip" }, `PROVIDER: ${d.selected_provider || "unknown"}`),
                el("span", { class: "chip" }, `TOOL: ${d.selected_tool || "unknown"}`),
                d.fallback_occurred ? el("span", { class: "lang-badge", style: "background:rgba(255,181,71,0.15);color:var(--matrix-warning);" }, "FALLBACK USED") : null
              );
              resultBox.append(resHeader);

              if (d.fallback_reason) {
                resultBox.append(el("div", {
                  style: "font-family:var(--mono);font-size:11px;color:var(--matrix-warning);background:rgba(255,181,71,0.06);padding:6px 10px;border-radius:4px;"
                }, `Fallback Reason: ${d.fallback_reason}`));
              }

              if (audioSrc) {
                const aud = el("audio", {
                  controls: "true",
                  autoplay: "true",
                  src: audioSrc,
                  style: "width:100%;margin-top:6px;"
                });
                resultBox.append(aud);
              }

              const metaGrid = el("div", {
                style: "display:grid;grid-template-columns:repeat(auto-fit, minmax(140px, 1fr));gap:8px;font-family:var(--mono);font-size:11px;color:var(--matrix-muted);margin-top:6px;"
              },
                el("div", {}, `Primary: ${d.is_primary_provider ? "YES" : "NO"}`),
                el("div", {}, `Priority Rank: #${d.priority_rank_used || 1}`),
                el("div", {}, `Duration: ${d.duration_seconds ? d.duration_seconds + "s" : "N/A"}`),
                el("div", {}, `File Size: ${d.file_size_bytes ? (d.file_size_bytes / 1024).toFixed(1) + " KB" : "Valid"}`)
              );
              resultBox.append(metaGrid);
            }
          } catch (err) {
            resultBox.innerHTML = `
              <div style="color:var(--matrix-error);font-weight:700;font-size:12px;">SYNTHESIS ERROR</div>
              <div style="font-family:var(--mono);font-size:11px;color:var(--matrix-muted);">${err}</div>
            `;
          } finally {
            synthBtn.disabled = false;
            synthBtn.textContent = "SYNTHESIZE & VERIFY";
            loadAndRenderStatus();
          }
        }
      }, "SYNTHESIZE & VERIFY");

      actionRow.append(synthBtn);
      testCard.append(actionRow);
      testCard.append(resultBox);

      mainGrid.append(testCard);

    }).catch((err) => {
      mainGrid.innerHTML = `<div class="identity-card" style="color:var(--matrix-error)">Error loading TTS status: ${err}</div>`;
    });
  }

  loadAndRenderStatus();
  return container;
}

function renderImagePriorityView() {
  const container = el("div", { class: "lab-container" });
  const head = el("div", { class: "lab-head" },
    el("div", {},
      el("h2", {}, "IMAGE PROVIDER PRIORITY & FALLBACK ENGINE"),
      el("span", { style: "font-family:var(--mono);font-size:12px;color:var(--matrix-muted);" },
        "Configure image generation order and toggle provider availability."
      ),
    ),
    el("div", { id: "image-top-badges", style: "display:flex;gap:8px;align-items:center;" })
  );
  container.append(head);

  const mainGrid = el("div", { style: "display:flex;flex-direction:column;gap:16px;margin-top:16px;" });
  container.append(mainGrid);

  function loadAndRenderStatus() {
    mainGrid.innerHTML = `<div class="identity-card" style="color:var(--matrix-muted)">Loading image provider configuration & status...</div>`;

    getJSON("/api/settings/image").then((status) => {
      mainGrid.innerHTML = "";

      // Top badges
      const topBadges = document.getElementById("image-top-badges");
      if (topBadges) {
        topBadges.innerHTML = "";
        topBadges.append(
          el("span", { class: "chip", style: "font-family:var(--mono);font-size:11px;" },
            `STATUS: ${status.fallback_status.toUpperCase()}`
          )
        );
      }

      // Fallback event
      if (status.last_fallback_event) {
        const e = status.last_fallback_event;
        const banner = el("div", { class: "identity-card", style: "border:1px solid var(--matrix-error);color:var(--matrix-error);" },
          `⚠ FALLBACK: ${e.primary_provider} failed (${e.reason}) ➔ Switched to ${e.fallback_provider}`
        );
        mainGrid.append(banner);
      }

      // Controls
      const controls = el("div", { style: "display:flex;gap:8px;" },
        el("button", { class: "matrix-btn", onclick: () => postJSON("/api/settings/image", { auto_fallback: !status.auto_fallback }).then(loadAndRenderStatus) },
          `AUTO-FALLBACK: ${status.auto_fallback ? "ON" : "OFF"}`
        ),
        el("button", { class: "matrix-btn", onclick: () => postJSON("/api/settings/image", { manual_mode: !status.manual_mode }).then(loadAndRenderStatus) },
          `MANUAL MODE: ${status.manual_mode ? "ON" : "OFF"}`
        )
      );
      mainGrid.append(controls);

      // Provider List
      const list = el("div", { style: "display:flex;flex-direction:column;gap:4px;" });
      status.providers.forEach((p, index) => {
        const card = el("div", { class: "identity-card", style: "display:flex;align-items:center;gap:12px;padding:8px;" },
          el("div", { style: "font-family:var(--mono);font-size:12px;color:var(--matrix-muted);width:30px;" }, `#${index + 1}`),
          el("div", { style: "flex:1;" }, 
            el("div", { style: "font-weight:700;" }, p.label),
            el("div", { style: "font-size:11px;color:var(--matrix-muted);" }, p.description)
          ),
          el("div", { style: "display:flex;gap:4px;" },
            p.is_primary ? el("span", { class: "chip", style: "font-size:10px;" }, "PRIMARY") : "",
            p.is_paid ? el("span", { class: "chip", style: "font-size:10px;background:var(--matrix-muted);color:var(--matrix-bg);" }, "PAID") : "",
            el("span", { class: `chip ${p.ready ? "verified" : "unverified"}`, style: "font-size:10px;" }, p.ready ? "✓ READY" : "✗ UNAVAILABLE")
          ),
          el("div", { style: "display:flex;gap:4px;" },
            el("button", { class: "matrix-btn", onclick: () => {
              const newPriority = [...status.provider_priority];
              if (index > 0) { [newPriority[index], newPriority[index-1]] = [newPriority[index-1], newPriority[index]]; }
              postJSON("/api/settings/image", { provider_priority: newPriority }).then(loadAndRenderStatus);
            } }, "▲"),
            el("button", { class: "matrix-btn", onclick: () => {
              const newPriority = [...status.provider_priority];
              if (index < newPriority.length - 1) { [newPriority[index], newPriority[index+1]] = [newPriority[index+1], newPriority[index]]; }
              postJSON("/api/settings/image", { provider_priority: newPriority }).then(loadAndRenderStatus);
            } }, "▼"),
            el("button", { class: "matrix-btn", onclick: () => {
              const newEnabled = { ...status.enabled_providers, [p.key]: !p.enabled };
              postJSON("/api/settings/image", { enabled_providers: newEnabled }).then(loadAndRenderStatus);
            } }, p.enabled ? "ENABLED" : "DISABLED")
          )
        );
        list.append(card);
      });
      mainGrid.append(list);

      // Test Console
      const testCard = el("div", { class: "identity-card" },
        el("h3", {}, "LIVE GENERATION TEST"),
        el("textarea", { id: "image-test-prompt", class: "matrix-input", style: "width:100%;height:60px;", placeholder: "Enter test prompt..." }),
        el("button", { class: "matrix-btn", style: "margin-top:8px;", onclick: async () => {
          const prompt = document.getElementById("image-test-prompt").value;
          const res = await postJSON("/api/image/generate", { prompt: prompt, aspect_ratio: "1:1" });
          alert(res.success ? "Success!" : "Failed: " + res.error);
        } }, "GENERATE TEST IMAGE")
      );
      mainGrid.append(testCard);

    }).catch((err) => {
      mainGrid.innerHTML = `<div class="identity-card" style="color:var(--matrix-error)">Error loading image status: ${err}</div>`;
    });
  }

  loadAndRenderStatus();
  return container;
}

// Face Lab View
function renderFaceLab(s) {
  const container = el("div", { class: "lab-container" });
  const head = el("div", { class: "lab-head" },
    el("h2", {}, "FACE & CHARACTER IDENTITY STUDIO"),
    el("span", { style: "font-family:var(--mono);font-size:12px;color:var(--matrix-muted);" }, "Multi-Angle Reference Conditioning")
  );
  container.append(head);

  const grid = el("div", { class: "lab-grid", id: "face-lab-grid" },
    el("div", { class: "identity-card", style: "color:var(--matrix-muted)" }, "Loading character identities from sample-files/faces/...")
  );
  container.append(grid);

  Promise.all([
    getJSON("/api/identity/faces"),
    getJSON("/api/identity/characters"),
  ]).then(([faces, characters]) => {
    cachedFaces = faces;
    cachedCharacters = characters;
    grid.innerHTML = "";

    if (!faces || faces.length === 0) {
      grid.append(el("div", { class: "identity-card" }, "No face profiles found in sample-files/faces/."));
      return;
    }

    for (const f of faces) {
      const char = characters ? characters.find((c) => c.face_profile_id === f.character_id || c.character_id === f.character_id) : null;
      const card = el("div", { class: "identity-card" });
      const cardHead = el("div", { class: "identity-card-head" },
        el("div", {},
          el("h3", {}, f.name || f.character_id),
          char ? el("span", { class: "chip", style: "margin-right:6px;" }, char.role || "Character") : null,
          el("span", { class: "chip" }, f.ethnicity_or_style || "Style"),
        ),
        el("span", { class: `consent-badge ${f.consent_verified ? "verified" : "unverified"}` },
          f.consent_verified ? "CONSENT VERIFIED ✓" : "CONSENT PENDING ⚠"
        )
      );
      card.append(cardHead);

      if (f.description) {
        card.append(el("p", { class: "identity-card-desc" }, f.description));
      }

      // Multi-angle photo gallery
      const gallery = el("div", { class: "ref-gallery" });
      if (f.references && f.references.length > 0) {
        for (const ref of f.references) {
          const item = el("div", { class: "ref-item" },
            el("img", {
              class: "ref-thumb",
              src: `/identity-media/${ref.relative_path}`,
              loading: "lazy",
              alt: ref.role,
            }),
            el("span", { class: "ref-role" }, ref.role || "ref"),
          );
          gallery.append(item);
        }
      } else {
        gallery.append(el("span", { style: "font-family:var(--mono);font-size:11px;color:var(--matrix-muted);font-style:italic;" }, "No reference photos found in references/."));
      }
      card.append(gallery);

      if (f.default_generation_prompt) {
        const pBox = el("div", { style: "background:var(--matrix-surface);border:1px solid var(--matrix-border);border-radius:4px;padding:8px;font-family:var(--mono);font-size:11px;color:var(--matrix-text-soft);" },
          el("span", { style: "color:var(--matrix-green);display:block;margin-bottom:2px;" }, "PROMPT DESCRIPTOR:"),
          f.default_generation_prompt
        );
        card.append(pBox);
      }

      grid.append(card);
    }
  }).catch((err) => {
    grid.innerHTML = `<div class="identity-card" style="color:var(--matrix-error)">Error loading faces: ${err}</div>`;
  });

  return container;
}

// Providers View
function renderProvidersView() {
  const container = el("div", { class: "lab-container" });
  const head = el("div", { class: "lab-head" },
    el("h2", {}, "MATRIX PROVIDER CONTROL & CAPABILITY ENVELOPE"),
    el("span", { style: "font-family:var(--mono);font-size:12px;color:var(--matrix-muted);" }, "Live Tool Registry Inspection")
  );
  container.append(head);

  const grid = el("div", { class: "lab-grid" },
    el("div", { class: "identity-card", style: "color:var(--matrix-muted)" }, "Probing providers from live registry...")
  );
  container.append(grid);

  getJSON("/api/providers/summary").then((sum) => {
    cachedProviders = sum;
    grid.innerHTML = "";

    // Composition runtimes card
    const rCard = el("div", { class: "provider-stat-card" });
    rCard.append(el("h4", {}, "COMPOSITION RUNTIMES"));
    const rPills = el("div", { class: "provider-tags" });
    for (const [rt, ok] of Object.entries(sum.composition_runtimes || {})) {
      rPills.append(el("span", { class: `provider-pill ${ok ? "ok" : "miss"}` }, `${rt.toUpperCase()}: ${ok ? "READY" : "MISSING"}`));
    }
    rCard.append(rPills);
    grid.append(rCard);

    // Capabilities cards
    for (const cap of (sum.capabilities || [])) {
      const cCard = el("div", { class: "provider-stat-card" });
      const cHead = el("h4", {},
        el("span", {}, cap.capability.toUpperCase()),
        el("span", { style: "color:var(--matrix-green)" }, `${cap.configured} / ${cap.total}`),
      );
      cCard.append(cHead);

      const pTags = el("div", { class: "provider-tags" });
      for (const p of cap.available_providers || []) {
        pTags.append(el("span", { class: "provider-pill ok" }, `✓ ${p}`));
      }
      for (const p of (cap.unavailable_providers || []).slice(0, 5)) {
        pTags.append(el("span", { class: "provider-pill miss" }, `✗ ${p}`));
      }
      cCard.append(pTags);
      grid.append(cCard);
    }
  }).catch((err) => {
    grid.innerHTML = `<div class="identity-card" style="color:var(--matrix-error)">Error probing providers: ${err}</div>`;
  });

  return container;
}

// Assets View
function renderAssetsView(s) {
  const container = el("div", { class: "lab-container" });
  const head = el("div", { class: "lab-head" },
    el("h2", {}, "PRODUCTION ASSET INVENTORY"),
    el("span", { class: "chip" }, `${(s.artifacts.asset_manifest && s.artifacts.asset_manifest.assets || []).length} Recorded Assets`)
  );
  container.append(head);

  const manifest = s.artifacts.asset_manifest;
  if (!manifest || !manifest.assets || manifest.assets.length === 0) {
    container.append(el("div", { class: "identity-card", style: "color:var(--matrix-muted)" }, "No assets generated for this project yet. Advance through the assets stage to generate audio and visuals."));
    return container;
  }

  const grid = el("div", { class: "lab-grid" });
  for (const asset of manifest.assets) {
    const card = el("div", { class: "identity-card" });
    const cHead = el("div", { class: "identity-card-head" },
      el("div", {},
        el("h3", {}, asset.id),
        el("span", { class: "chip" }, asset.type),
        asset.scene_id ? el("span", { class: "chip" }, asset.scene_id) : null,
      ),
      asset.cost_usd != null ? el("span", { style: "font-family:var(--mono);color:var(--matrix-green);font-size:12px;" }, fmtMoney(asset.cost_usd)) : null
    );
    card.append(cHead);

    if (asset.prompt) {
      card.append(el("p", { class: "identity-card-desc" }, `Prompt: ${asset.prompt.slice(0, 140)}...`));
    }
    const meta = el("div", { style: "font-family:var(--mono);font-size:11px;color:var(--matrix-muted);display:flex;gap:10px;" },
      el("span", {}, `Tool: ${asset.source_tool || "unknown"}`),
      asset.duration_seconds ? el("span", {}, `Duration: ${asset.duration_seconds}s`) : null,
      asset.voice_profile_id ? el("span", { style: "color:var(--matrix-green)" }, `Voice: ${asset.voice_profile_id}`) : null,
      asset.character_id ? el("span", { style: "color:var(--matrix-green)" }, `Face: ${asset.character_id}`) : null,
    );
    card.append(meta);
    grid.append(card);
  }
  container.append(grid);
  return container;
}

// Decisions View
function renderDecisionsView(s) {
  const container = el("div", { class: "lab-container" });
  const head = el("div", { class: "lab-head" },
    el("h2", {}, "PRODUCTION DECISION AUDIT LOG"),
    el("span", { class: "chip" }, "Append-Only Audit Trail")
  );
  container.append(head);

  const decPanel = renderDecisions(s);
  if (decPanel) {
    container.append(decPanel);
  } else {
    container.append(el("div", { class: "identity-card", style: "color:var(--matrix-muted)" }, "No decisions recorded yet. Decisions will appear as the agent plans and executes stages."));
  }
  return container;
}

// Expanded Storyboard View
function renderStoryboardView(s) {
  const container = el("div", { class: "lab-container" });
  const head = el("div", { class: "lab-head" },
    el("h2", {}, "EXPANDED STORYBOARD & SCENE GALLERY"),
    s.storyboard ? el("span", { class: "chip" }, `${s.storyboard.scenes.length} Scenes · ${fmtDuration(s.storyboard.total_duration_seconds)}`) : null
  );
  container.append(head);

  const sb = renderStoryboard(s);
  if (sb) container.append(sb);
  const sc = renderScriptCard(s);
  if (sc) container.append(sc);
  return container;
}

// ---------------------------------------------------------------------------
// page assembly
// ---------------------------------------------------------------------------

function render() {
  if (!state) return;
  const s = replay ? stateAt(state, replay.t) : state;
  document.title = `CineForge Matrix — ${s.title}`;
  document.body.classList.toggle("first", firstPaint);
  firstPaint = false;
  app.innerHTML = "";

  app.append(renderSlate(s));
  app.append(renderMatrixNav());

  // Render based on selected Matrix View Tab
  if (currentView === "voice_lab") {
    app.append(renderVoiceLab(s));
    return;
  }
  if (currentView === "face_lab") {
    app.append(renderFaceLab(s));
    return;
  }
  if (currentView === "tts_priority") {
    app.append(renderTTSPriorityView());
    return;
  }
  if (currentView === "image_priority") {
    app.append(renderImagePriorityView());
    return;
  }
  if (currentView === "providers") {
    app.append(renderProvidersView());
    return;
  }
  if (currentView === "assets") {
    app.append(renderAssetsView(s));
    return;
  }
  if (currentView === "decisions") {
    app.append(renderDecisionsView(s));
    return;
  }
  if (currentView === "storyboard") {
    app.append(renderStoryboardView(s));
    return;
  }

  // Default: "control_room" view
  app.append(renderRail(s));
  const replayBar = renderReplayBar(state);
  if (replayBar) app.append(replayBar);
  const drawer = renderDrawer(s);
  if (drawer) app.append(drawer);
  const awaitingNotice = renderAwaitingNotice(s);
  if (awaitingNotice) app.append(awaitingNotice);
  const noState = renderNoState(s);
  if (noState) app.append(noState);

  const main = el("div", { class: "main-col" });
  const approvalReview = renderApprovalReview(s);
  if (approvalReview) main.append(approvalReview);
  const script = renderScriptCard(s);
  if (script) main.append(script);
  const aside = el("aside", {});
  const decisions = renderDecisions(s);
  const activity = renderActivity(s);
  if (decisions) aside.append(decisions);
  if (activity) aside.append(activity);

  // Media sections live INSIDE the main column so a tall decisions rail
  // never pushes them below the fold — the column flows beside the rail.
  const storyboard = renderStoryboard(s);
  const found = renderFoundMedia(s);
  const renders = renderRenders(s);

  if (approvalReview || script || decisions || activity) {
    for (const section of [storyboard, found, renders]) {
      if (section) main.append(section);
    }
    const hasAside = Boolean(decisions || activity);
    app.append(el("div", { class: `board${hasAside ? "" : " solo"}` }, main, hasAside ? aside : null));
  } else {
    for (const section of [storyboard, found, renders]) {
      if (section) app.append(section);
    }
  }
}

// Defensive normalization (F-02): the server contract guarantees these
// fields, but a sparse/legacy payload must degrade, never crash the board.
function normalize(s) {
  s.pipeline = s.pipeline || { pipeline_type: "unknown", stages: [], known: false };
  s.stages = Array.isArray(s.stages) ? s.stages : [];
  for (const stage of s.stages) {
    stage.produces = Array.isArray(stage.produces) ? stage.produces : [];
  }
  s.artifacts = s.artifacts || {};
  s.media = s.media || {};
  s.media.renders = Array.isArray(s.media.renders) ? s.media.renders : [];
  s.media.snapshots = Array.isArray(s.media.snapshots) ? s.media.snapshots : [];
  s.media.music = Array.isArray(s.media.music) ? s.media.music : [];
  s.events = Array.isArray(s.events) ? s.events : [];
  if (s.storyboard && Array.isArray(s.storyboard.scenes)) {
    for (const c of s.storyboard.scenes) {
      c.takes = Array.isArray(c.takes) ? c.takes : [];
      c.audio = Array.isArray(c.audio) ? c.audio : [];
      c.required_assets = Array.isArray(c.required_assets) ? c.required_assets : [];
    }
  } else {
    s.storyboard = null;
  }
  return s;
}

async function refresh() {
  state = normalize(await getJSON(`/api/project/${encodeURIComponent(projectId)}/state`));
  render();
}

refresh().catch((err) => {
  app.innerHTML = "";
  app.append(el("div", { class: "empty", style: "margin-top:80px" },
    el("div", { class: "big" }, "PROJECT NOT FOUND"),
    el("div", {}, String(err))));
});
// ?static=1 disables the live feed (screenshots, static exports).
if (!new URLSearchParams(location.search).has("static")) {
  subscribe(`/api/project/${encodeURIComponent(projectId)}/events`, () => refresh().catch(console.error));
}
