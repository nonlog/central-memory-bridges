import { canonicalProjectName } from './project-name.mjs';

const SCOPE_TIER_ORDER = ['everywhere', 'project', 'situation'];
const SET_BY_ORDER = { owner: 0, approved: 1 };

export function extractRulesFromOverview(raw) {
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw?.model?.rules)) return raw.model.rules;
  if (Array.isArray(raw?.overview?.rules)) return raw.overview.rules;
  if (Array.isArray(raw?.rules)) return raw.rules;
  return [];
}

function normalizeProjectKey(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  return canonicalProjectName(trimmed, trimmed).toLowerCase();
}

export function selectActiveMyRules(rawRules, { project = '', projects = [] } = {}) {
  const list = Array.isArray(rawRules) ? rawRules : [];
  const targetProjects = new Set(
    [project, ...(Array.isArray(projects) ? projects : [])]
      .map(normalizeProjectKey)
      .filter(Boolean),
  );

  const deduped = new Map();
  for (const rule of list) {
    if (!rule || typeof rule !== 'object') continue;
    if (rule.status !== 'on') continue;
    if (rule.setBy !== 'owner' && rule.setBy !== 'approved') continue;
    const thenText = String(rule.then || '').trim();
    if (!thenText) continue;

    const tier = SCOPE_TIER_ORDER.includes(rule.scopeTier) ? rule.scopeTier : 'everywhere';
    const scopeName = String(rule.scopeName || '').trim();
    if (tier === 'project' && targetProjects.size > 0) {
      const ruleProject = normalizeProjectKey(scopeName);
      if (!ruleProject || !targetProjects.has(ruleProject)) continue;
    }

    const whenText = String(rule.when || '').trim();
    const key = `${tier}\0${scopeName.toLowerCase()}\0${whenText.toLowerCase()}\0${thenText.toLowerCase()}`;
    const prev = deduped.get(key);
    if (!prev || (rule.setBy === 'owner' && prev.setBy !== 'owner')) {
      deduped.set(key, {
        id: rule.id ?? null,
        scopeTier: tier,
        scopeName,
        when: whenText,
        then: thenText,
        setBy: rule.setBy,
      });
    }
  }

  return [...deduped.values()].sort((a, b) => {
    const tierDiff = SCOPE_TIER_ORDER.indexOf(a.scopeTier) - SCOPE_TIER_ORDER.indexOf(b.scopeTier);
    if (tierDiff !== 0) return tierDiff;
    const scopeDiff = a.scopeName.localeCompare(b.scopeName);
    if (scopeDiff !== 0) return scopeDiff;
    const setByDiff = (SET_BY_ORDER[a.setBy] ?? 9) - (SET_BY_ORDER[b.setBy] ?? 9);
    if (setByDiff !== 0) return setByDiff;
    return a.then.localeCompare(b.then);
  });
}

export function formatMyRulesMarkdown(rawRules, { project = '', projects = [], maxChars = 4000 } = {}) {
  const rules = selectActiveMyRules(rawRules, { project, projects });
  if (rules.length === 0) return '';

  const groups = new Map();
  for (const rule of rules) {
    const heading =
      rule.scopeTier === 'project'
        ? `In ${rule.scopeName || 'Project'}`
        : rule.scopeTier === 'situation'
          ? (rule.scopeName || 'Situation')
          : 'Everywhere';
    if (!groups.has(heading)) groups.set(heading, []);
    groups.get(heading).push(rule);
  }

  const lines = ['# My Rules'];
  for (const [heading, items] of groups.entries()) {
    lines.push('', `## ${heading}`);
    for (const item of items) {
      lines.push(item.when ? `- When ${item.when}: ${item.then}` : `- ${item.then}`);
    }
  }

  const markdown = lines.join('\n').trim();
  return markdown.length > maxChars ? `${markdown.slice(0, Math.max(0, maxChars - 1))}…` : markdown;
}
