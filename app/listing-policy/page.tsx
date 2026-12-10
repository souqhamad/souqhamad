import type { Metadata } from 'next';
import { listingPublicHelp } from '@/agent/platform-guide';
import { platformPolicies } from '@/lib/platform/policies';

import { LegalPolicyPage } from '@/components/legal-policy-page';
import styles from '@/components/legal-policy-page.module.css';

export const metadata: Metadata = {
  title: 'سياسة الإعلانات | سوق حمد',
  description:
    'قواعد نشر الإعلانات والصور والمحتوى المسموح والممنوع في سوق حمد.',
  alternates: { canonical: '/listing-policy' },
};

const { updatedAt, sections } = platformPolicies.listings;

export default function ListingPolicyPage() {
  return (
    <LegalPolicyPage
      title="سياسة الإعلانات"
      eyebrow="قواعد السوق"
      description="هذه السياسة تحدد ما يمكن نشره في سوق حمد، وكيف تُراجع الصور والبيانات لحماية المعلن والطرف المهتم من التضليل والمخالفات."
      updatedAt={updatedAt}
      sections={sections}
      path="/listing-policy"
    >
      <section className={styles.document} aria-labelledby="listing-help">
        <div className={styles.section}>
          <h2 id="listing-help">النشر وحفظ المسودات في التطبيق</h2>
          <ul>{listingPublicHelp.map(step => <li key={step}>{step}</li>)}</ul>
        </div>
      </section>
    </LegalPolicyPage>
  );
}
