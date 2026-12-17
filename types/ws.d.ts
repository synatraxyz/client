import type { Channel, ExactJson, LiveMessage } from './api.js';

export type WsMessage = ExactJson<LiveMessage>;
export type WsStatus = 'closed' | 'connecting' | 'syncing' | 'live' | 'retrying' | 'paused';
export type WsSubscription =
  | { channels: readonly Channel[]; user?: never }
  | { channels: readonly Exclude<Channel, 'prices'>[]; user: string };

// The SDK assigns the handlers. Browser and Node sockets use different event types.
export type FeedSocket = {
  send(text: string): void;
  close(): void;
} & Record<'onopen' | 'onmessage' | 'onclose' | 'onerror', ((event: never) => void) | null>;

export interface SynatraWsOptions {
  /** HTTP(S) API base, including any path prefix. */
  baseUrl?: string;
  /** Required when the runtime has no global WebSocket. */
  createSocket?: (url: string) => FeedSocket;
  onMessage: (message: WsMessage) => void;
  onStatus?: (state: WsStatus) => void;
  onError?: (error: Error) => void;
}

export declare class SynatraWsClient {
  constructor(options: SynatraWsOptions);
  readonly status: WsStatus;
  isHealthy(): boolean;
  /** Connect or replace all desired subscriptions. Pass [] to close. */
  connect(groups: readonly WsSubscription[]): void;
  /** Request fresh snapshots on the current socket. */
  resync(): void;
  /** Cancel retries and drop all subscriptions. */
  close(): void;
}
