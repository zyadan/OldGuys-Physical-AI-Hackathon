// The planner model over the Responses API in WebSocket mode.
// One persistent connection: each step continues the same thread with previous_response_id, so only the new
// result and state are sent.
//
// A request that is being generated cannot be cancelled on its connection (tried: the server refuses any
// message while a turn is running). So "drop this decision and ask again" is done by closing that connection
// and carrying on at once on a standby connection that was opened ahead of time. Measured: the re-asked
// request takes as long as any other request, about 4.3 s for a wiping job; without the standby it is about
// 0.5 s more for the handshake.
import { ResponsesWS } from "openai/resources/responses/ws";

export class AstraSession {
  #ws = null;
  #standby = null;
  #req = null;

  constructor({ client, model, effort, instructions, tools, serviceTier = "", timeoutMs = 30000, standby = false }) {
    this.name = model;
    this.client = client;
    this.base = {
      model,
      store: false,
      instructions,
      tools,
      prompt_cache_key: "dignity-harness",
      ...(effort ? { reasoning: { effort } } : {}),
      ...(serviceTier ? { service_tier: serviceTier } : {}),
    };
    this.timeoutMs = timeoutMs;
    this.keepStandby = standby;
  }

  get thinking() {
    return Boolean(this.#req);
  }

  #open() {
    const ws = new ResponsesWS(this.client, { handshakeTimeout: 10000 });
    ws.on("event", (event) => {
      if (ws === this.#ws) this.#onEvent(event);
    });
    ws.on("error", (error) => {
      if (ws === this.#ws) this.#fail(new Error(`planner connection: ${error?.message ?? error}`));
    });
    ws.on("close", () => {
      if (ws === this.#standby) this.#standby = null;
      if (ws !== this.#ws) return;
      this.#ws = null;
      this.#fail(new Error("planner connection closed"));
    });
    return ws;
  }

  #socket() {
    if (!this.#ws) {
      this.#ws = this.#standby ?? this.#open();
      this.#standby = null;
    }
    if (this.keepStandby && !this.#standby) this.#standby = this.#open();
    return this.#ws;
  }

  /** Open the connection (and the standby) ahead of the first step, so no step pays for a handshake. */
  warm() {
    try {
      this.#socket();
    } catch {
      /* the first think() reports connection problems */
    }
  }

  /**
   * One planner call. `input` holds only the new items when `previousId` continues a thread.
   * With store:false the server keeps only this connection's latest response, so a thread lives on one
   * connection: after abandon(), or on another AstraSession, start again with a full message.
   * @returns {{ id, callId, args, text, ms, usage }}
   */
  think({ input, previousId = null, effort = null }) {
    if (this.#req) return Promise.reject(new Error("the planner is already thinking"));
    return new Promise((resolve, reject) => {
      const req = { resolve, reject, startedAt: performance.now(), id: null };
      req.timer = setTimeout(() => this.#fail(new Error(`the planner did not answer within ${this.timeoutMs} ms`)), this.timeoutMs);
      this.#req = req;
      try {
        this.#socket().send({ type: "response.create", ...this.base, ...(effort ? { reasoning: { effort } } : {}), ...(previousId ? { previous_response_id: previousId } : {}), input });
      } catch (error) {
        this.#fail(error);
      }
    });
  }

  /**
   * Drop the request that is being generated: its answer will never be used. The pending think() rejects
   * with error.abandoned = true, and the next think() goes out immediately on the standby connection.
   * Returns false when nothing was in flight.
   */
  abandon() {
    const req = this.#req;
    if (!req) return false;
    clearTimeout(req.timer);
    this.#req = null;
    const old = this.#ws;
    this.#ws = null;
    try {
      old?.close(); // ends the generation on the server side as well
    } catch {
      /* already closed */
    }
    req.reject(Object.assign(new Error("abandoned: the decision was dropped before it arrived"), { abandoned: true }));
    this.warm();
    return true;
  }

  #finish(req, response) {
    clearTimeout(req.timer);
    this.#req = null;
    const call = (response.output ?? []).find((item) => item.type === "function_call");
    let args = {};
    try {
      args = call?.arguments ? JSON.parse(call.arguments) : {};
    } catch {
      args = {};
    }
    req.resolve({
      id: response.id,
      callId: call?.call_id ?? null,
      args,
      text: response.output_text ?? "",
      ms: Math.round(performance.now() - req.startedAt),
      usage: response.usage ?? null,
    });
  }

  #fail(error) {
    const req = this.#req;
    if (!req) return;
    clearTimeout(req.timer);
    this.#req = null;
    req.reject(error);
  }

  #onEvent(event) {
    const req = this.#req;
    if (!req) return;
    switch (event.type) {
      case "response.created":
        req.id = event.response.id;
        break;
      case "response.completed":
        this.#finish(req, event.response);
        break;
      case "response.incomplete":
        this.#fail(new Error(`planner response incomplete: ${JSON.stringify(event.response.incomplete_details)}`));
        break;
      case "response.failed":
        this.#fail(new Error(`planner response failed: ${JSON.stringify(event.response?.error ?? {})}`));
        break;
      case "error":
        this.#fail(Object.assign(new Error(`planner error: ${event.error?.code ?? ""} ${event.error?.message ?? JSON.stringify(event)}`), { code: event.error?.code }));
        break;
      default:
        break;
    }
  }

  close() {
    for (const ws of [this.#ws, this.#standby]) {
      try {
        ws?.close();
      } catch {
        /* already closed */
      }
    }
    this.#ws = null;
    this.#standby = null;
  }
}
