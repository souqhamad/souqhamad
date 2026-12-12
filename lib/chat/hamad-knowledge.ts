import { getPlatformHelp, platformHelpTopics } from '@/agent/platform-guide';

export function readHamadKnowledge(topic: (typeof platformHelpTopics)[number], supportsInlineDrafts: boolean) {
  const knowledge = getPlatformHelp(topic, supportsInlineDrafts);
  const { source, relatedPolicies, catalog, catalogRules, configuredLimits } = knowledge;
  return {
    source_id: 'platform:' + topic,
    content: {
      source,
      ...(topic === 'phone_verification' ? { inlineOnly: true, actionAvailable: false } : {}),
      relatedPolicies, catalog: catalogRules ? catalog?.map(({ id, label }) => ({ id, label })) : undefined,
      catalogRules, configuredLimits,
    },
  };
}
