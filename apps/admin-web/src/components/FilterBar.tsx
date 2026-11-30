import type { ReactNode } from 'react';

export function FilterBar({
  children,
  actions,
  feedback,
  testId,
  inlineActions = false,
}: {
  readonly children: ReactNode;
  readonly actions?: ReactNode;
  readonly feedback?: ReactNode;
  readonly testId?: string;
  readonly inlineActions?: boolean;
}) {
  const actionGroup = actions !== undefined ? <div className="filter-actions">{actions}</div> : null;
  return (
    <div
      className={`filter-bar filter-bar--stacked${inlineActions ? ' filter-bar--inline-actions' : ''}`}
      data-testid={testId}
    >
      <div className="filter-fields">
        {children}
        {inlineActions ? actionGroup : null}
      </div>
      {inlineActions ? null : actionGroup}
      {feedback}
    </div>
  );
}
