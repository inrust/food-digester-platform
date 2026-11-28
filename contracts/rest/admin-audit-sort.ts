export const AUDIT_LOG_SORT_FIELDS = [
  'createdAt',
  'actorId',
  'actorRole',
  'customerId',
  'objectType',
  'action',
  'result',
] as const;

export type AuditLogSortField = (typeof AUDIT_LOG_SORT_FIELDS)[number];

export interface AuditLogSort {
  readonly sortBy: AuditLogSortField;
  readonly sortOrder: 'asc' | 'desc';
}

export const DEFAULT_AUDIT_LOG_SORT: AuditLogSort = { sortBy: 'createdAt', sortOrder: 'desc' };
