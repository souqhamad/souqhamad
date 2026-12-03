import { Fragment } from 'react';
import { formatAttributeLabel, formatAttributeValue, isMonetaryListingAttribute } from '@/lib/marketplace/listing-presentation';

const amountFormatter = new Intl.NumberFormat('ar-SA');

export function SaudiRiyalAmount({ amount }: { amount: number | string }) {
  return <bdi dir="ltr" className="inline-flex items-center gap-[0.2em] whitespace-nowrap">
    <span
      aria-hidden="true"
      data-saudi-riyal-symbol=""
      className="h-[0.8em] w-[0.716em] shrink-0 bg-current"
      style={{ mask: 'url(/saudi-riyal-symbol.png) center / contain no-repeat' }}
    />
    {typeof amount === 'number' ? amountFormatter.format(amount) : amount}
    <span className="sr-only"> ريال سعودي</span>
  </bdi>;
}

export function ListingPrice({ price, priceMode, emptyLabel = 'السعر غير محدد' }: {
  price?: number | 'bid' | 'negotiable' | null;
  priceMode?: string | null;
  emptyLabel?: string;
}) {
  if (typeof price === 'number' && Number.isFinite(price)) {
    return <><SaudiRiyalAmount amount={price} />{priceMode === 'negotiable' ? ' (قابل للتفاوض)' : null}</>;
  }
  if (price === 'bid') return 'على السوم';
  if (price === 'negotiable') return 'قابل للتفاوض';
  return emptyLabel;
}

export function ListingAttributeValue({ name, value }: { name: string; value: unknown }) {
  if (isMonetaryListingAttribute(name) && typeof value === 'number') return <SaudiRiyalAmount amount={value} />;
  if (name !== 'saleTerms' && Array.isArray(value)) {
    return value.filter(item => item || item === 0).map((item, index) => <Fragment key={index}>
      {index ? '، ' : null}<ListingAttributeValue name={name} value={item} />
    </Fragment>);
  }
  if (name !== 'saleTerms' && value && typeof value === 'object') {
    return Object.entries(value).map(([key, entry], index) => <Fragment key={key}>
      {index ? '، ' : null}{formatAttributeLabel(key)}: <ListingAttributeValue name={key} value={entry} />
    </Fragment>);
  }
  return formatAttributeValue(name, value);
}
