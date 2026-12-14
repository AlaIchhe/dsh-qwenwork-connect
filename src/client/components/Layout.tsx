import type { CSSProperties, ReactNode } from 'react';

const CAPTION_STYLE: CSSProperties = {
  color: 'var(--dpui-muted)',
  fontSize: '0.85em',
  lineHeight: 1.45,
};

const DIVIDER_STYLE: CSSProperties = {
  paddingTop: 8,
  borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18))',
};

export function Caption(props: {
  readonly tabular?: boolean;
  readonly style?: CSSProperties;
  readonly children: ReactNode;
}) {
  const { tabular = false, style, children } = props;
  return (
    <div
      style={{
        ...CAPTION_STYLE,
        ...(tabular ? { fontVariantNumeric: 'tabular-nums' } : {}),
        ...style,
      }}
    >
      {children}
    </div>
  );
}

export function DividedBlock(props: { readonly gap?: number; readonly children: ReactNode }) {
  const { gap = 6, children } = props;
  return <div style={{ display: 'grid', gap, ...DIVIDER_STYLE }}>{children}</div>;
}
