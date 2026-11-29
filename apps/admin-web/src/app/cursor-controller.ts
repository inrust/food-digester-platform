import { useCallback, useEffect, useRef, useState } from 'react';

interface PageResult<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export function useCursorController<T>(
  loader: (cursor: string | null) => Promise<PageResult<T>>,
  keepPreviousRows = true,
  initialCursors: readonly (string | null)[] = [null],
) {
  const [cursors, setCursors] = useState(initialCursors);
  const currentCursor = cursors.at(-1) ?? null;
  const [rows, setRows] = useState<readonly T[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [dataUpdatedAt, setDataUpdatedAt] = useState<string | undefined>(undefined);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);

  const load = useCallback(
    async (cursor: string | null, keepRows: boolean) => {
      const request = ++generation.current;
      setLoading(true);
      setError(null);
      if (!keepRows) setRows(null);
      try {
        const page = await loader(cursor);
        if (request !== generation.current) return;
        setRows(page.items);
        setNextCursor(page.nextCursor);
        setDataUpdatedAt(new Date().toISOString());
      } catch (reason) {
        if (request !== generation.current) return;
        setError(reason);
        setNextCursor(null);
        if (!keepRows) setRows([]);
      } finally {
        if (request === generation.current) setLoading(false);
      }
    },
    [loader],
  );

  useEffect(() => {
    void load(currentCursor, keepPreviousRows);
    return () => {
      generation.current += 1;
    };
  }, [currentCursor, keepPreviousRows, load, revision]);

  const startNavigation = useCallback(() => {
    generation.current += 1;
    setLoading(true);
    if (!keepPreviousRows) setRows(null);
    setNextCursor(null);
  }, [keepPreviousRows]);
  const reset = useCallback(() => {
    startNavigation();
    setCursors([null]);
    setRevision((value) => value + 1);
  }, [startNavigation]);
  const next = useCallback(
    (cursor: string) => {
      if (loading || nextCursor !== cursor || cursors.includes(cursor)) return;
      startNavigation();
      setCursors([...cursors, cursor]);
    },
    [cursors, loading, nextCursor, startNavigation],
  );
  const prev = useCallback(() => {
    if (loading || cursors.length === 1) return;
    startNavigation();
    setCursors(cursors.slice(0, -1));
  }, [cursors, loading, startNavigation]);
  const refresh = useCallback(() => load(currentCursor, true), [currentCursor, load]);
  return {
    cursors,
    rows,
    nextCursor: loading ? null : nextCursor,
    loading,
    error,
    dataUpdatedAt,
    stale: loading && rows !== null,
    hasPrevPage: !loading && cursors.length > 1,
    pageNumber: cursors.length,
    next,
    prev,
    refresh,
    reset,
  };
}
