import assert from 'node:assert/strict';
import test from 'node:test';
import { extractRulesFromOverview, formatMyRulesMarkdown, selectActiveMyRules } from './my-rules.mjs';

test('extractRulesFromOverview supports model.rules, overview.rules, and direct arrays', () => {
  const sample = [{ status: 'on', setBy: 'owner', scopeTier: 'everywhere', then: 'Use concise replies' }];
  assert.deepEqual(extractRulesFromOverview({ model: { rules: sample } }), sample);
  assert.deepEqual(extractRulesFromOverview({ overview: { rules: sample } }), sample);
  assert.deepEqual(extractRulesFromOverview({ rules: sample }), sample);
  assert.deepEqual(extractRulesFromOverview(sample), sample);
  assert.deepEqual(extractRulesFromOverview({}), []);
});

test('selectActiveMyRules filters to on + owner/approved and scopes project rules', () => {
  const rules = [
    { status: 'on', setBy: 'owner', scopeTier: 'everywhere', then: 'Never force-push main' },
    { status: 'on', setBy: 'approved', scopeTier: 'project', scopeName: 'Conduit', when: 'releasing', then: 'Use CI only' },
    { status: 'on', setBy: 'owner', scopeTier: 'project', scopeName: 'OtherRepo', then: 'Should be excluded' },
    { status: 'off', setBy: 'owner', scopeTier: 'everywhere', then: 'Disabled rule' },
    { status: 'on', setBy: 'learned', scopeTier: 'everywhere', then: 'Unapproved learned rule' },
    { status: 'on', setBy: 'owner', scopeTier: 'situation', scopeName: 'Code review', then: 'Check edge cases' },
  ];

  const selected = selectActiveMyRules(rules, { project: 'conduit' });
  assert.equal(selected.length, 3);
  assert.deepEqual(
    selected.map((r) => r.then),
    ['Never force-push main', 'Use CI only', 'Check edge cases'],
  );

  const md = formatMyRulesMarkdown(rules, { project: 'conduit' });
  assert.ok(md.includes('# My Rules'));
  assert.ok(md.includes('## Everywhere'));
  assert.ok(md.includes('- Never force-push main'));
  assert.ok(md.includes('## In Conduit'));
  assert.ok(md.includes('- When releasing: Use CI only'));
  assert.ok(md.includes('## Code review'));
  assert.ok(!md.includes('OtherRepo'));
  assert.ok(!md.includes('Disabled rule'));
  assert.ok(!md.includes('Unapproved learned rule'));
});

test('formatMyRulesMarkdown returns empty string when no active rules exist', () => {
  assert.equal(formatMyRulesMarkdown([]), '');
  assert.equal(formatMyRulesMarkdown([{ status: 'off', setBy: 'owner', scopeTier: 'everywhere', then: 'Nope' }]), '');
});
