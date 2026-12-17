export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
/** Connector-specific reply location, e.g. `{channel, thread_ts}` for Slack. Opaque to the core. */
export type Address = { [k: string]: Json };

export interface User {
  id: string;
  name?: string;
}

/** A normalized inbound request, as a connector emits it. */
export interface Message {
  user: User;
  text: string;
  /** Connector-scoped conversation key; later messages with the same key are follow-ups. */
  thread: string;
  replyTo: Address | null;
  bot?: string;
  labels?: string[];
  title?: string;
  url?: string;
  /** Set by connectors that authenticate the sender themselves (e.g. a token-checked webhook). */
  trusted?: boolean;
  /** Only continue an existing thread; never start a job (e.g. a Slack thread reply without a mention). */
  followUpOnly?: boolean;
}

export interface Inbound extends Message {
  connector: string;
}

export interface HttpRequest {
  method: string;
  url: URL;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface HttpResponse {
  status: number;
  body?: unknown;
}

export type HttpHandler = (req: HttpRequest) => Promise<HttpResponse>;

export interface ConnectorContext {
  name: string;
  /** Hand a message to the router. Resolves to the id of the job that took it, if any. */
  emit(msg: Message): Promise<string | undefined>;
  /** Serve `/hooks/<name>` with this handler. */
  route(handler: HttpHandler): void;
  log(...args: unknown[]): void;
  bots(): string[];
}

export interface Connector {
  start(ctx: ConnectorContext): Promise<void>;
  post(address: Address, text: string): Promise<void>;
  /** The daemon supplies the original Jira address, never the calling agent. */
  jira?(source: Address | null, request: Record<string, unknown>): Promise<unknown>;
  stop?(): Promise<void>;
}

export type ConnectorConfig = { type: string; [k: string]: unknown };
export type ConnectorFactory = (config: ConnectorConfig, baseDir: string) => Connector;
