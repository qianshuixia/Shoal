import type { ClientMsg, ServerMsg } from '../../shared/protocol.ts';

let socket: WebSocket | null = null;

// Input is dropped while disconnected; returns whether the frame was handed to an open WebSocket.
export function send(msg: ClientMsg): boolean {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(msg));
  return true;
}

// The server keeps one stream subscription per (socket, session), so several views watching the same session share a
// refcount here: only the first subscribe and the last release reach the server. Re-sent after every reconnect.
const streamWatches = new Map<string, number>();

export function watchStream(sessionId: string): () => void {
  const n = streamWatches.get(sessionId) ?? 0;
  streamWatches.set(sessionId, n + 1);
  if (n === 0) send({ t: 'watch-stream', id: sessionId });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (streamWatches.get(sessionId) ?? 1) - 1;
    if (left > 0) {
      streamWatches.set(sessionId, left);
      return;
    }
    streamWatches.delete(sessionId);
    send({ t: 'unwatch-stream', id: sessionId });
  };
}

export interface Handlers {
  onMsg(msg: ServerMsg): void;
  onOpen(): void;
  onClose(): void;
}

// Connects and auto-reconnects (1s -> 5s backoff). Returns a stop function.
export function connect(h: Handlers): () => void {
  let stopped = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const open = () => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    socket = ws;
    ws.onopen = () => {
      attempt = 0;
      for (const id of streamWatches.keys()) ws.send(JSON.stringify({ t: 'watch-stream', id } satisfies ClientMsg));
      h.onOpen();
    };
    ws.onmessage = (e) => h.onMsg(JSON.parse(e.data as string) as ServerMsg);
    ws.onclose = () => {
      if (socket === ws) socket = null;
      if (stopped) return;
      h.onClose();
      timer = setTimeout(open, Math.min(5000, 1000 * 2 ** attempt++));
    };
  };
  open();

  return () => {
    stopped = true;
    clearTimeout(timer);
    socket?.close();
    socket = null;
  };
}
