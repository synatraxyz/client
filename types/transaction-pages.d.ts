import type { ApiRequestOptions } from './api.js';

/** Iterate the five offset-based transaction routes. maxPages includes any final empty probe.
 * Pass the supplied options through to the client to preserve cancellation and X-Total-Count.
 */
export declare function transactionPages<Row extends { signature: string; index: number | string }>(
  fetchPage: (
    query: { limit: number; offset: number },
    options: Pick<ApiRequestOptions, 'signal'> & Required<Pick<ApiRequestOptions, 'onResponse'>>
  ) => Promise<Row[]>,
  options: { limit: number; maxPages: number; offset?: number; signal?: AbortSignal }
): AsyncGenerator<{ rows: Row[]; offset: number; totalCount?: number }, void, unknown>;
