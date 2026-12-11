import type {
  ComplianceDecision,
  MarketplaceIntent,
  MarketplaceIntentDecision,
} from './types';
import { marketplaceTextAnalyzer } from './text-understanding';

const executableIntents = new Set<MarketplaceIntent>([
  'create_listing',
  'update_listing',
  'delete_listing',
  'pause_listing',
  'mark_sold',
  'open_conversation',
  'send_message',
  'favorite_listing',
  'report_listing',
  'negotiate',
]);

const confirmationIntents = new Set<MarketplaceIntent>([
  'create_listing',
  'update_listing',
  'delete_listing',
  'pause_listing',
  'mark_sold',
  'open_conversation',
  'send_message',
  'report_listing',
  'negotiate',
]);

export function classifyMarketplaceIntent(text: string): MarketplaceIntentDecision {
  const intent = marketplaceTextAnalyzer.peek(text)?.intent ?? 'general_info';
  return {
    intent,
    requiresAuth: executableIntents.has(intent),
    requiresConfirmation: confirmationIntents.has(intent),
    reasonCode: 'model_marketplace_intent',
  };
}

export function createDefaultMarketplaceCompliance(): ComplianceDecision {
  return { decision: 'allow', reasons: [], jurisdiction: 'SA', shariaSensitive: false };
}

export function getAuthRequiredResponse(language: 'ar' | 'en') {
  void language;
  return '[[SMARTSTORE_GOOGLE_AUTH_REQUIRED]] سجّل دخولك عبر جوجل أو آبل أولًا لاستخدام مساعد سوق حمد ومتابعة خدمات السوق.';
}
