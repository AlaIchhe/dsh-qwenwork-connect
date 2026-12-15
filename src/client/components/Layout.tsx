import type { CSSProperties, ReactNode } from 'react';

const CAPTION_STYLE: CSSProperties = {
  color: 'var(--dpui-muted)',
  fontSize: '0.85em',
  lineHeight: 1.45,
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
