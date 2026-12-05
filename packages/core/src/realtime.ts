import { verifyJwtToken } from "./auth";
import type {
  AstrakeAuthResult,
  AstrakeRealtime,
  DefineResourceResult,
  ResourceEventPayload,
  SseAuthOptions
} from "./types";
import type { Context } from "hono";

const textEncoder = new TextEncoder();

interface SseClient {
  controller: ReadableStreamDefaultController<Uint8Array>;
  tenantId?: string;
  scope?: { field: string; value: unknown };
  roles?: string[];
  resourceDef?: DefineResourceResult;
  heartbeatTimer?: ReturnType<typeof setInterval>;
}

interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface SocketMeta {
  tenantId?: string;
  scope?: { field: string; value: unknown };
  roles?: string[];
  resourceDef?: DefineResourceResult;
}

interface ReplayEntry {
  id: number;
  payload: ResourceEventPayload;
  encoded?: string;
  tenantId?: string;
  record?: Record<string, unknown>;
  scope?: Record<string, unknown>;
  resourceDef?: DefineResourceResult;
}

interface SseTicketEntry {
  auth: AstrakeAuthResult;
  expiresAt: number;
}

export interface RealtimeHubOptions {
  heartbeatIntervalMs?: number;
  maxReplayBuffer?: number;
  maxTickets?: number;
}

function sanitizeRecordForSubscriber(
  record: Record<string, unknown>,
  resourceDef?: DefineResourceResult,
  roles: string[] = []
): Record<string, unknown> {
  if (!resourceDef) return record;
  const excluded = new Set(resourceDef.excludeFields ?? []);
  const isSuper = roles.includes("super-admin");
  const out: Record<string, unknown> = { ...record };

  for (const [name, field] of Object.entries(resourceDef.fields)) {
    if (field.hidden || field.writeOnly || field.encrypted || excluded.has(name)) {
      delete out[name];
      continue;
    }
    if (field.visibleTo && field.visibleTo.length > 0 && !isSuper) {
      if (!field.visibleTo.some((r) => roles.includes(r))) {
        delete out[name];
      }
    }
  }
  return out;
}

function sanitizePayloadForSubscriber(
  payload: ResourceEventPayload,
  resourceDef?: DefineResourceResult,
  roles: string[] = []
): ResourceEventPayload {
  if (!payload.record || !resourceDef) return payload;
  return {
    ...payload,
    record: sanitizeRecordForSubscriber(payload.record, resourceDef, roles)
  };
}

function matchesClientFilter(
  clientMeta: { tenantId?: string; scope?: { field: string; value: unknown } },
  eventTenantId?: string,
  record?: Record<string, unknown>,
  eventScope?: Record<string, unknown>
): boolean {
  if (eventTenantId !== undefined && clientMeta.tenantId !== undefined && clientMeta.tenantId !== eventTenantId) {
    return false;
  }
  if (eventTenantId !== undefined && clientMeta.tenantId === undefined) {
    return false;
  }
  if (clientMeta.scope) {
    if (record && clientMeta.scope.field in record && record[clientMeta.scope.field] !== clientMeta.scope.value) {
      return false;
    }
    if (eventScope && clientMeta.scope.field in eventScope && eventScope[clientMeta.scope.field] !== clientMeta.scope.value) {
      return false;
    }
  }
  return true;
}

export class AstrakeRealtimeHub implements AstrakeRealtime {
  private readonly listeners = new Map<string, Set<(payload: ResourceEventPayload) => void>>();
  private readonly sseClients = new Map<string, Set<SseClient>>();
  private readonly sockets = new Map<string, Set<SocketLike>>();
  private readonly socketMeta = new WeakMap<SocketLike, SocketMeta>();
  private readonly replayBuffers = new Map<string, ReplayEntry[]>();
  private readonly tickets = new Map<string, SseTicketEntry>();
  private eventSeq = 0;
  private readonly heartbeatIntervalMs: number;
  private readonly maxReplayBuffer: number;
  private readonly maxTickets: number;

  constructor(
    private readonly authSecret?: string,
    options?: RealtimeHubOptions
  ) {
    this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 25_000;
    this.maxReplayBuffer = options?.maxReplayBuffer ?? 100;
    this.maxTickets = options?.maxTickets ?? 10_000;
  }

  issueTicket(auth: AstrakeAuthResult, ttlMs = 30_000): { ticket: string; expiresAt: number } {
    const now = Date.now();
    if (this.tickets.size >= this.maxTickets) {
      for (const [k, v] of this.tickets.entries()) {
        if (now > v.expiresAt) this.tickets.delete(k);
      }
      while (this.tickets.size >= this.maxTickets) {
        const oldest = this.tickets.keys().next().value;
        if (oldest === undefined) break;
        this.tickets.delete(oldest);
      }
    }
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const ticket = Buffer.from(bytes).toString("base64url");
    const expiresAt = now + ttlMs;
    this.tickets.set(ticket, { auth, expiresAt });
    return { ticket, expiresAt };
  }

  consumeTicket(ticket: string): AstrakeAuthResult | null {
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    this.tickets.delete(ticket);
    if (Date.now() > entry.expiresAt) return null;
    return entry.auth;
  }

  private safeSocketSend(channel: string, socket: SocketLike, data: string): void {
    try {
      socket.send(data);
    } catch {
      this.detachSocket(channel, socket);
    }
  }

  private recordReplay(channel: string, entry: ReplayEntry): void {
    if (this.maxReplayBuffer <= 0) return;
    const buf = this.replayBuffers.get(channel) ?? [];
    buf.push(entry);
    if (buf.length > this.maxReplayBuffer) {
      buf.shift();
    }
    this.replayBuffers.set(channel, buf);
  }

  publish(payload: ResourceEventPayload, resource?: DefineResourceResult): void {
    const basePayload = resource && payload.record
      ? {
          ...payload,
          record: sanitizeRecordForSubscriber(payload.record, resource, ["super-admin"])
        }
      : payload;

    const resourceListeners = this.listeners.get(payload.resource) ?? new Set();
    for (const listener of resourceListeners) {
      listener(basePayload);
    }

    const seq = ++this.eventSeq;
    this.recordReplay(payload.resource, {
      id: seq,
      payload: basePayload,
      tenantId: payload.tenantId,
      record: basePayload.record,
      scope: payload.scope,
      resourceDef: resource
    });

    for (const client of this.sseClients.get(payload.resource) ?? new Set()) {
      if (matchesClientFilter(client, payload.tenantId, payload.record, payload.scope)) {
        const scopedPayload = sanitizePayloadForSubscriber(basePayload, client.resourceDef ?? resource, client.roles ?? []);
        const encoded = `id: ${seq}\nevent: ${payload.action}\ndata: ${JSON.stringify(scopedPayload)}\n\n`;
        try {
          client.controller.enqueue(textEncoder.encode(encoded));
        } catch {
          this.removeSseClient(payload.resource, client);
        }
      }
    }

    for (const socket of this.sockets.get(payload.resource) ?? new Set()) {
      const meta = this.socketMeta.get(socket) ?? {};
      if (matchesClientFilter(meta, payload.tenantId, payload.record, payload.scope)) {
        const scopedPayload = sanitizePayloadForSubscriber(basePayload, meta.resourceDef ?? resource, meta.roles ?? []);
        const message = JSON.stringify({ id: seq, type: payload.action, payload: scopedPayload });
        this.safeSocketSend(payload.resource, socket, message);
      }
    }
  }

  broadcast(topic: string, data: unknown): void {
    const seq = ++this.eventSeq;
    const encoded = `id: ${seq}\nevent: message\ndata: ${JSON.stringify({ topic, data })}\n\n`;
    const message = JSON.stringify({ id: seq, type: "message", topic, data });
    this.recordReplay(topic, {
      id: seq,
      payload: { resource: topic, action: "message", message: data },
      encoded
    });

    for (const client of this.sseClients.get(topic) ?? new Set()) {
      try {
        client.controller.enqueue(textEncoder.encode(encoded));
      } catch {
        this.removeSseClient(topic, client);
      }
    }
    for (const socket of this.sockets.get(topic) ?? new Set()) {
      this.safeSocketSend(topic, socket, message);
    }
    for (const client of this.sseClients.get("*") ?? new Set()) {
      try {
        client.controller.enqueue(textEncoder.encode(encoded));
      } catch {
        this.removeSseClient("*", client);
      }
    }
    for (const socket of this.sockets.get("*") ?? new Set()) {
      this.safeSocketSend("*", socket, message);
    }
  }

  publishToTenant(tenantId: string, topic: string, data: unknown): void {
    const seq = ++this.eventSeq;
    const channel = `tenant:${tenantId}:${topic}`;
    const wildcardChannel = `tenant:${tenantId}:*`;
    const encoded = `id: ${seq}\nevent: ${topic}\ndata: ${JSON.stringify({ tenantId, topic, data })}\n\n`;
    const message = JSON.stringify({ id: seq, type: "message", tenantId, topic, data });

    const replayPayload: ResourceEventPayload = { resource: topic, action: "message", message: data, tenantId };
    this.recordReplay(channel, { id: seq, payload: replayPayload, encoded, tenantId });
    this.recordReplay(topic, { id: seq, payload: replayPayload, encoded, tenantId });

    for (const ch of [channel, wildcardChannel]) {
      for (const client of this.sseClients.get(ch) ?? new Set()) {
        try {
          client.controller.enqueue(textEncoder.encode(encoded));
        } catch {
          this.removeSseClient(ch, client);
        }
      }
      for (const socket of this.sockets.get(ch) ?? new Set()) {
        this.safeSocketSend(ch, socket, message);
      }
    }

    for (const ch of [topic, "*"]) {
      for (const client of this.sseClients.get(ch) ?? new Set()) {
        if (client.tenantId === tenantId) {
          try {
            client.controller.enqueue(textEncoder.encode(encoded));
          } catch {
            this.removeSseClient(ch, client);
          }
        }
      }
      for (const socket of this.sockets.get(ch) ?? new Set()) {
        const meta = this.socketMeta.get(socket);
        if (meta?.tenantId === tenantId) {
          this.safeSocketSend(ch, socket, message);
        }
      }
    }
  }

  subscribe(resource: string, listener: (payload: ResourceEventPayload) => void): () => void {
    const set = this.listeners.get(resource) ?? new Set<(payload: ResourceEventPayload) => void>();
    set.add(listener);
    this.listeners.set(resource, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        this.listeners.delete(resource);
      }
    };
  }

  async createTenantSseResponse(
    tenantId: string,
    topic: string,
    c?: Context,
    options?: SseAuthOptions
  ): Promise<Response> {
    return this.createSseResponse(`tenant:${tenantId}:${topic}`, c, {
      mode: options?.mode ?? "none",
      ...options,
      tenantId
    });
  }

  async createSseResponse(resource: string, c?: Context, options?: SseAuthOptions): Promise<Response> {
    const authOpts = options ?? { mode: "none" };
    let resolvedTenantId = authOpts.tenantId;

    if (authOpts.mode === "query-token" || authOpts.mode === "bearer-header") {
      if (!c) {
        throw new Error(`Context required for ${authOpts.mode} SSE auth`);
      }

      let token: string | undefined;
      if (authOpts.mode === "query-token") {
        token = c.req.query("token");
      } else {
        const authHeader = c.req.header("authorization");
        if (authHeader) {
          const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
          token = bearerMatch ? bearerMatch[1]!.trim() : authHeader.trim();
        }
      }

      if (!token) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      const secret = authOpts.secret ?? this.authSecret;
      if (!secret) {
        return Response.json({ ok: false, error: "No JWT secret configured" }, { status: 503 });
      }
      try {
        const claims = await verifyJwtToken(token, secret, { allowNoExpiry: authOpts.allowNoExpiry });
        if (!resolvedTenantId) {
          const jwtTenant = claims.tenant_id ?? claims.tenantId ?? claims.companyId;
          if (typeof jwtTenant === "string") {
            resolvedTenantId = jwtTenant;
          }
        }
      } catch {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
    }

    const lastEventIdHeader = c?.req.header("Last-Event-ID") ?? c?.req.query("lastEventId");
    const lastEventId = lastEventIdHeader ? Number(lastEventIdHeader) : NaN;
    const heartbeatMs = authOpts.heartbeatIntervalMs ?? this.heartbeatIntervalMs;

    const client: Partial<SseClient> = {
      tenantId: resolvedTenantId,
      scope: authOpts.scope,
      roles: authOpts.roles,
      resourceDef: authOpts.resource
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        client.controller = controller;
        const fullClient = client as SseClient;
        const set = this.sseClients.get(resource) ?? new Set<SseClient>();
        set.add(fullClient);
        this.sseClients.set(resource, set);

        controller.enqueue(textEncoder.encode(`event: ready\ndata: ${JSON.stringify({ resource, tenantId: resolvedTenantId })}\n\n`));

        if (!Number.isNaN(lastEventId)) {
          const buffer = this.replayBuffers.get(resource) ?? [];
          for (const entry of buffer) {
            if (entry.id > lastEventId && matchesClientFilter(fullClient, entry.tenantId, entry.record, entry.scope)) {
              const out = entry.encoded ?? (
                `id: ${entry.id}\nevent: ${entry.payload.action}\ndata: ${JSON.stringify(
                  sanitizePayloadForSubscriber(entry.payload, fullClient.resourceDef ?? entry.resourceDef, fullClient.roles ?? [])
                )}\n\n`
              );
              controller.enqueue(textEncoder.encode(out));
            }
          }
        }

        if (heartbeatMs > 0) {
          fullClient.heartbeatTimer = setInterval(() => {
            try {
              controller.enqueue(textEncoder.encode(": ping\n\n"));
            } catch {
              this.removeSseClient(resource, fullClient);
            }
          }, heartbeatMs);
          if (typeof fullClient.heartbeatTimer.unref === "function") {
            fullClient.heartbeatTimer.unref();
          }
        }
      },
      cancel: () => {
        this.removeSseClient(resource, client as SseClient);
      }
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive"
      }
    });
  }

  attachSocket(resource: string, socket: SocketLike, meta?: SocketMeta): void {
    const set = this.sockets.get(resource) ?? new Set<SocketLike>();
    set.add(socket);
    this.sockets.set(resource, set);
    if (meta) {
      this.socketMeta.set(socket, meta);
    }
  }

  detachSocket(resource: string, socket: SocketLike): void {
    const set = this.sockets.get(resource);
    if (!set) {
      return;
    }
    set.delete(socket);
    if (set.size === 0) {
      this.sockets.delete(resource);
    }
  }

  close(): void {
    for (const [resource, set] of this.sseClients.entries()) {
      for (const client of set) {
        if (client.heartbeatTimer) {
          clearInterval(client.heartbeatTimer);
        }
        try {
          client.controller.close();
        } catch {
          // Ignore already closed stream
        }
      }
      this.sseClients.delete(resource);
    }

    for (const [resource, set] of this.sockets.entries()) {
      for (const socket of set) {
        try {
          socket.close(1001, "Server shutting down");
        } catch {
          // Ignore already closed socket
        }
      }
      this.sockets.delete(resource);
    }

    this.listeners.clear();
  }

  private removeSseClient(resource: string, client: SseClient): void {
    if (client.heartbeatTimer) {
      clearInterval(client.heartbeatTimer);
      client.heartbeatTimer = undefined;
    }
    const set = this.sseClients.get(resource);
    if (!set) {
      return;
    }
    set.delete(client);
    if (set.size === 0) {
      this.sseClients.delete(resource);
    }
  }
}
