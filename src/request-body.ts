import type http from "node:http";
import { MAX_REQUEST_BODY_BYTES, WorkerError } from "./types.ts";

/**
 * Reads a request body of at most MAX_REQUEST_BODY_BYTES. A larger body is read to the
 * end and discarded, so the client can finish sending and receive the 413.
 */
export function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    req.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_REQUEST_BODY_BYTES) {
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (received > MAX_REQUEST_BODY_BYTES) {
        reject(
          new WorkerError(
            "PAYLOAD_TOO_LARGE",
            `Request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes`,
            undefined,
            413,
          ),
        );
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}
