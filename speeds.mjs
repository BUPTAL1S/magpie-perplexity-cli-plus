import { RequestError } from "./prompt.mjs";

const validId = (id) => typeof id === "string" && /^[\w][\w.-]*$/.test(id);
const tiers = [["priority", "Fast"], ["ultrafast", "Ultrafast"]];
const speedsOf = (m) => Array.isArray(m.speeds) ? m.speeds : [];

// Only the account's CLI can name a speed model. Do not construct an ID
// from a suffix, or treat a reasoning effort as a speed.
export function readCatalog(rows, showSpeedModels) {
  const valid = Array.isArray(rows) ? rows.filter((m) => validId(m?.model)) : [];
  const reserved = new Set(valid.map((m) => m.model));
  const seen = new Set();
  for (const m of valid) {
    for (const speed of speedsOf(m)) {
      if (seen.has(speed?.model)) reserved.add(speed?.model);
      seen.add(speed?.model);
    }
  }
  const models = [];
  for (const m of valid) {
    const base = { id: m.model, name: m.label ?? m.model, description: m.description ?? "",
      efforts: Array.isArray(m.efforts) ? m.efforts : [], defaultEffort: m.default_effort };
    const speeds = speedsOf(m);
    const targets = {};
    for (const [tier, label] of tiers) {
      const matches = speeds.filter((s) => typeof s?.label === "string" && s.label.trim().toLowerCase() === label.toLowerCase());
      const id = matches[0]?.model;
      if (matches.length === 1 && validId(id) && !reserved.has(id)) {
        targets[tier] = id;
      }
    }
    models.push({ ...base, targets });
    if (showSpeedModels) {
      for (const [tier, label] of tiers) {
        if (targets[tier]) models.push({ ...base, id: targets[tier], name: `${base.name} · ${label}`, baseId: base.id, tier });
      }
    }
  }
  return models;
}

// Disk snapshots (including v0.7 ones) are useful for normal chats. Never
// authorize a speed upgrade from an offline list or a previous plugin load.
export const standardModels = (list) => list.filter((m) => !m.tier)
  .map(({ id, name, description, efforts, defaultEffort }) => ({ id, name, description, efforts, defaultEffort }));

export function requestedTier(body) {
  let tier;
  for (const raw of [body.service_tier, body.speed]) {
    if (raw == null) continue;
    const s = typeof raw === "string" ? raw.trim().toLowerCase() : null;
    if (s === "auto" || s === "") continue;
    const next = ["standard", "normal", "default", "standard_only"].includes(s) ? "default"
      : ["priority", "fast"].includes(s) ? "priority" : s === "ultrafast" ? s : null;
    if (!next || (tier && tier !== next)) {
      throw new RequestError("速度档位无效或冲突。请只选择普通、Fast 或 Ultrafast。", "invalid_service_tier");
    }
    tier = next;
  }
  return tier;
}

export function selectSpeed(model, requested) {
  if (model.tier && requested && model.tier !== requested) {
    throw new RequestError("所选加速模型和请求的速度档位冲突。", "invalid_service_tier");
  }
  const tier = model.tier ?? requested ?? "default";
  const target = (model.tier || tier === "default") ? model.id : model.targets?.[tier];
  if (!target) {
    const name = tier === "priority" ? "Fast" : "Ultrafast";
    throw new RequestError(`该账号的模型目录未提供 ${name}。请刷新模型或关闭加速。`, "unsupported_service_tier");
  }
  return { tier, target };
}
