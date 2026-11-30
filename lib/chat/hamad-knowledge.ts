import { getPlatformHelp, platformHelpTopics } from '@/agent/platform-guide';

export function readHamadKnowledge(topic: (typeof platformHelpTopics)[number]) {
  const knowledge = getPlatformHelp(topic);
  const { source, relatedPolicies, catalog, catalogRules, configuredLimits } = knowledge;
  return {
    source_id: 'platform:' + topic,
    content: {
      source, relatedPolicies, catalog: catalogRules ? catalog?.map(({ id, label }) => ({ id, label })) : undefined,
      catalogRules, configuredLimits,
    },
  };
}
