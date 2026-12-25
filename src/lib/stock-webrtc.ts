// Video and a control channel from a stock Microduck, for a web page.
//
// The robot's `mediad` runs GStreamer's webrtcsink signalling. The exchange is the one the
// official app performs (microduck-app/src/robot/webrtc.ts:156-222, itself read off
// mediad/webclient/index.html):
//
//   robot  {type:"welcome"}                           page  {type:"list"}
//   robot  {type:"list", producers:[{id}]}            page  {type:"startSession", peerId: id}
//   robot  {type:"sessionStarted", sessionId}         page  makes its peer connection
//   robot  {type:"peer", sessionId, sdp:{offer}}      page  {type:"peer", sessionId, sdp:{type:"answer", sdp}}
//   both   {type:"peer", sessionId, ice:{candidate, sdpMLineIndex}}
//   robot  {type:"endSession"} or {type:"error", details}
//
// The robot offers and the page answers. The robot also creates the data channel, labelled
// "control" (mediad/src/pipeline.rs:2795-2796): one JSON-RPC object per message, each way.
//
// `wsUrl` is the local door opened by server/duck/signal-proxy.ts: ws://127.0.0.1:<port>/<token>.

export type SignalMessage = { type: string } & Record<string, unknown>;

/** What the page has to do next. */
export type SignalStep =
  | { do: "send"; message: SignalMessage }
  | { do: "createPeer" }
  | { do: "answer"; offer: { type: "offer"; sdp: string } }
  | { do: "addCandidate"; candidate: string; sdpMLineIndex: number | null }
  | { do: "fail"; reason: string };

const INVALID = "The duck sent video signalling this app does not understand.";

/**
 * The signalling conversation on its own: text in, steps out. It touches no WebSocket and no
 * peer connection, so it can be tested anywhere.
 */
export class StockSignalling {
  sessionId: string | null = null;
  #asked = false;
  #over = false;

  /** One message from the robot, as it arrived. */
  receive(text: string): SignalStep[] {
    if (this.#over) return [];
    let message: Record<string, any>;
    try {
      message = JSON.parse(text);
    } catch {
      return this.#fail(INVALID);
    }
    if (typeof message !== "object" || message === null) return this.#fail(INVALID);

    switch (message.type) {
      case "welcome":
        // The server has named us; ask who is producing. `list` takes no fields.
        return [{ do: "send", message: { type: "list" } }];

      case "list": {
        const producers: unknown[] = Array.isArray(message.producers) ? message.producers : [];
        if (producers.length === 0) {
          return this.#fail("The duck is reachable but its camera is not producing video yet. Try again in a moment.");
        }
        // A listing after we have asked is a producer appearing, not an invitation.
        if (this.#asked) return [];
        const peerId = (producers[0] as { id?: unknown } | null)?.id;
        if (typeof peerId !== "string") return this.#fail(INVALID);
        this.#asked = true;
        return [{ do: "send", message: { type: "startSession", peerId } }];
      }

      case "sessionStarted":
        if (typeof message.sessionId !== "string") return this.#fail(INVALID);
        this.sessionId = message.sessionId;
        return [{ do: "createPeer" }];

      case "peer":
        // `sdp` and `ice` ride flattened beside `sessionId`. Before a session there is no peer
        // connection to give them to.
        if (this.sessionId === null) return [];
        if (message.sdp) {
          if (message.sdp.type !== "offer" || typeof message.sdp.sdp !== "string") return this.#fail(INVALID);
          return [{ do: "answer", offer: { type: "offer", sdp: message.sdp.sdp } }];
        }
        if (message.ice) {
          if (typeof message.ice.candidate !== "string") return this.#fail(INVALID);
          const index = message.ice.sdpMLineIndex;
          return [{ do: "addCandidate", candidate: message.ice.candidate, sdpMLineIndex: typeof index === "number" ? index : null }];
        }
        return [];

      case "endSession":
      case "error":
        return this.#fail(typeof message.details === "string" ? message.details : "The duck ended the video session.");

      default:
        return [];
    }
  }

  /** The message that carries the page's answer to the robot's offer. */
  answer(sdp: string): SignalMessage {
    return { type: "peer", sessionId: this.sessionId, sdp: { type: "answer", sdp } };
  }

  /** The message that carries one of the page's own ICE candidates. */
  candidate(candidate: string, sdpMLineIndex: number | null): SignalMessage {
    return { type: "peer", sessionId: this.sessionId, ice: { candidate, sdpMLineIndex } };
  }

  #fail(reason: string): SignalStep[] {
    this.#over = true;
    return [{ do: "fail", reason }];
  }
}

export interface StockSession {
  /** The robot's camera, ready for a `<video>` element's `srcObject`. */
  stream: MediaStream;
  /** Send one JSON-RPC object down the control channel. Dropped if the channel is not open. */
  send(message: object): void;
  /** Receive every JSON-RPC object the robot sends, answers and pushes alike. */
  onMessage(listener: (message: unknown) => void): void;
  close(): void;
  /** Resolves when the session is over, whoever ended it. */
  closed: Promise<void>;
}

/**
 * Connect to the robot's video. Resolves once the picture is flowing and the control channel is
 * open; rejects with an Error whose message says what went wrong.
 */
export function connectStock(wsUrl: string, options: { timeoutMs?: number } = {}): Promise<StockSession> {
  return new Promise<StockSession>((resolve, reject) => {
    const signalling = new StockSignalling();
    const ws = new WebSocket(wsUrl);
    let pc: RTCPeerConnection | null = null;
    let control: RTCDataChannel | null = null;
    let stream: MediaStream | null = null;
    let mediaUp = false;
    let channelUp = false;
    let ready = false;
    let over = false;
    let listener: ((message: unknown) => void) | null = null;
    // What the robot said before anyone was listening: its first pushes can beat `onMessage`.
    const unheard: unknown[] = [];
    let markClosed = (): void => {};
    const closed = new Promise<void>((done) => {
      markClosed = done;
    });

    const finish = (reason: string): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      if (pc) pc.onconnectionstatechange = pc.ondatachannel = pc.ontrack = pc.onicecandidate = null;
      if (control) control.onopen = control.onmessage = control.onerror = control.onclose = null;
      control?.close();
      pc?.close();
      ws.close();
      if (!ready) reject(new Error(reason));
      markClosed();
    };
    const timer = setTimeout(
      () => finish("The duck did not start its video in time. Check that it is on the same network as this computer."),
      options.timeoutMs ?? 20_000,
    );

    // Connected means both halves, the media and the control channel: the peer connection
    // reports `connected` a moment before the robot's channel opens (webrtc.ts:248-258).
    const settle = (): void => {
      if (over || ready || !mediaUp || !channelUp || !stream) return;
      ready = true;
      clearTimeout(timer);
      resolve({
        stream,
        send(message: object): void {
          if (control?.readyState === "open") control.send(JSON.stringify(message));
        },
        onMessage(heard: (message: unknown) => void): void {
          listener = heard;
          for (const message of unheard.splice(0)) heard(message);
        },
        close: () => finish("closed"),
        closed,
      });
    };

    const post = (message: SignalMessage): void => ws.send(JSON.stringify(message));

    const createPeer = (): void => {
      // No ICE servers: the robot and the page are on one network (webrtc.ts:225-228).
      const peer = new RTCPeerConnection({ iceServers: [] });
      pc = peer;
      peer.ontrack = (event) => {
        stream ??= event.streams[0] ?? new MediaStream([event.track]);
        settle();
      };
      peer.onicecandidate = (event) => {
        if (event.candidate) post(signalling.candidate(event.candidate.candidate, event.candidate.sdpMLineIndex));
      };
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === "connected") {
          mediaUp = true;
          settle();
        } else if (peer.connectionState === "failed") {
          finish("The video connection to the duck could not be set up. Check that both are on the same network.");
        } else if (peer.connectionState === "disconnected" || peer.connectionState === "closed") {
          finish("The video connection to the duck was lost.");
        }
      };
      // The robot creates the channel, so the page receives it. A page that opened its own
      // would get a second channel nothing answers on (webrtc.ts:273-276).
      peer.ondatachannel = (event) => {
        if (control) return;
        const channel = event.channel;
        control = channel;
        channel.onclose = () => finish("The duck closed its control channel.");
        channel.onerror = () => finish("The control channel to the duck failed.");
        channel.onopen = () => {
          channelUp = true;
          settle();
        };
        channel.onmessage = (incoming) => {
          let message: unknown;
          try {
            message = JSON.parse(String(incoming.data));
          } catch {
            return; // Something unreadable is no reason to drop the session (webrtc.ts:296-299).
          }
          if (!message) return;
          if (listener) listener(message);
          else if (unheard.length < 256) unheard.push(message);
        };
        if (channel.readyState === "open") {
          channelUp = true;
          settle();
        }
      };
    };

    const perform = async (step: SignalStep): Promise<void> => {
      if (step.do === "send") post(step.message);
      else if (step.do === "createPeer") createPeer();
      else if (step.do === "fail") finish(step.reason);
      else if (!pc) return;
      else if (step.do === "answer") {
        await pc.setRemoteDescription(step.offer);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        post(signalling.answer(answer.sdp ?? ""));
      } else {
        await pc.addIceCandidate({ candidate: step.candidate, sdpMLineIndex: step.sdpMLineIndex });
      }
    };

    // Steps run one after another, so a candidate never overtakes the offer it belongs to.
    let queue: Promise<void> = Promise.resolve();
    ws.onmessage = (event) => {
      for (const step of signalling.receive(String(event.data))) {
        queue = queue.then(() => (over ? undefined : perform(step))).catch(() => finish(INVALID));
      }
    };
    ws.onerror = () => finish("Could not reach the duck's video service. Check that the duck is on and on this network.");
    ws.onclose = () => finish("The duck's video service closed the connection.");
  });
}
