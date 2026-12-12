'use client';

import { useState, useEffect } from 'react';
import { Button } from '@ui/button';

export type Filters = Record<string, string>;
type Field = {
  name: string;
  label: string;
  options?: Record<string, string>;
  type?: 'date' | 'number' | 'search';
  placeholder?: string;
  inputName?: string;
};

export const dateFields: Field[] = [
  { name: 'from', label: 'من تاريخ', type: 'date' },
  { name: 'to', label: 'إلى تاريخ', type: 'date' },
];

export function linkedFilters(params: Pick<URLSearchParams, 'get'>, keys: string[]) {
  const values: Filters = {};
  for (const key of keys) {
    const value = params.get(key)?.trim();
    if (value) values[key] = value;
  }
  return values;
}

export function useLinkedFilters(keys: string) {
  const [filters, setFilters] = useState<Filters>();
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) setFilters(linkedFilters(new URLSearchParams(window.location.search), keys.split(' ')));
    });
    return () => { cancelled = true; };
  }, [keys]);
  return [filters, setFilters] as const;
}

export function RecordFilters({ primary, extra, values, onApply, instant = [], label, dateHint }: {
  primary: Field[];
  extra: Field[];
  values: Filters;
  onApply: (filters: Filters) => void;
  instant?: string[];
  label: string;
  dateHint: string;
}) {
  const [error, setError] = useState('');
  const extraCount = extra.filter(field => values[field.name]).length;
  const fields = (items: Field[]) => items.map(({ name, label, options, type, placeholder, inputName }) => {
    const common = { name: inputName ?? name, defaultValue: values[name] ?? '', className: 'h-11 w-full rounded-md border bg-background px-3 text-sm' };
    return <label key={name} className="admin-field">{label}
      {options ? <select {...common} onChange={event => {
        if (!instant.includes(name)) return;
        event.currentTarget.form?.requestSubmit();
      }}>
        {Object.entries(options).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </select> : <input {...common} type={type ?? 'text'} placeholder={placeholder}
        {...(type === 'number' ? { min: 0, step: '0.01', max: '9999999999.99' } : { maxLength: name === 'reason' ? 120 : 256 })} />}
    </label>;
  });
  return <form className="admin-filterbar" aria-label={label} key={JSON.stringify(values)}
    onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const next: Filters = {};
      for (const { name, inputName } of [...primary, ...extra]) {
        const value = String(data.get(inputName ?? name) ?? '').trim();
        if (value) next[name] = value;
      }
      if (next.from && next.to && next.from > next.to) return setError('اختر تاريخ نهاية يوافق تاريخ البداية أو يليه.');
      if (Number(next.min) > Number(next.max)) return setError('الحد الأعلى يجب أن يساوي الحد الأدنى أو يزيد عليه.');
      setError('');
      onApply(next);
    }}>
    <div className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4">{fields(primary)}</div>
    <details open={extraCount > 0}>
      <summary className="cursor-pointer text-sm font-semibold">فلاتر إضافية{extraCount ? ' (' + extraCount + ')' : ''}</summary>
      <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4">{fields(extra)}</div>
      <p className="mt-2 text-xs text-muted-foreground">{dateHint} بتوقيت الرياض، ويشمل النطاق يوم البداية ويوم النهاية.</p>
    </details>
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit">بحث</Button>
      <Button type="button" variant="outline" onClick={event => {
        event.currentTarget.form?.reset();
        setError('');
        if (window.location.search) window.history.replaceState(window.history.state, '', window.location.pathname);
        onApply({});
      }}>مسح الفلاتر</Button>
    </div>
  </form>;
}
