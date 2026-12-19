/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// net: Electron's network requests from the main process, made with Node's own. fetch takes file: URLs and the app's
// own schemes (protocol.handle) as well as the web's, as Electron's does.

import { lookup } from "node:dns/promises";
import { readFile, stat } from "node:fs/promises";
import { request as http_request, type ClientRequest, type RequestOptions } from "node:http";
import { request as https_request } from "node:https";
import { networkInterfaces } from "node:os";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

import { scheme_handler } from "./web.ts";

// The types a page most often loads from files, so a file fetched for it keeps its type; WebKit sniffs the rest.
const file_types: Record<string, string> = {
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".txt": "text/plain",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
};

export interface NetFetchInit extends RequestInit {
  bypassCustomProtocolHandlers?: boolean;
}

async function fetch_file(url: string): Promise<Response> {
  const path = fileURLToPath(url);
  try {
    if ((await stat(path)).isDirectory()) return new Response(null, { status: 404, statusText: "Not Found" });
    const type = file_types[extname(path).toLowerCase()];
    return new Response(await readFile(path), { status: 200, headers: type ? { "content-type": type } : {} });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return new Response(null, { status: 404, statusText: "Not Found" });
    if (code === "EACCES" || code === "EPERM") return new Response(null, { status: 403, statusText: "Forbidden" });
    throw error;
  }
}

async function net_fetch(input: string | URL | Request, init?: NetFetchInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  const scheme = url.protocol.slice(0, -1);
  if (scheme === "file") return fetch_file(url.href);
  const handler = init?.bypassCustomProtocolHandlers ? undefined : scheme_handler(scheme);
  if (handler) return handler(input instanceof Request ? new Request(input, init) : new Request(url, init));
  return fetch(input, init);
}

// ============================================================================
// net.request: Electron's ClientRequest, as Node's, which has the same events and methods for what apps use
// ============================================================================

export interface NetRequestOptions {
  url?: string;
  method?: string;
  protocol?: string;
  hostname?: string;
  host?: string;
  port?: number;
  path?: string;
  headers?: Record<string, string | string[]>;
}

function net_request(given: string | NetRequestOptions): ClientRequest {
  const options = typeof given === "string" ? { url: given } : given;
  const url = options.url ? new URL(options.url) : undefined;
  const protocol = url?.protocol ?? options.protocol ?? "http:";
  const node_options: RequestOptions = {
    method: options.method ?? "GET",
    hostname: url?.hostname ?? options.hostname ?? options.host,
    port: url?.port || options.port,
    path: url ? `${url.pathname}${url.search}` : (options.path ?? "/"),
    headers: options.headers,
  };
  if (protocol !== "http:" && protocol !== "https:") throw new Error(`net.request takes http and https URLs, not ${protocol}`);
  return (protocol === "https:" ? https_request : http_request)(node_options);
}

// ============================================================================
// The module
// ============================================================================

// Online when any interface other than loopback has an address, as Chromium judges it on Linux.
function is_online(): boolean {
  return Object.values(networkInterfaces()).some((addresses) => addresses?.some((address) => !address.internal));
}

export const net = {
  fetch: net_fetch,
  request: net_request,
  isOnline: is_online,
  get online(): boolean {
    return is_online();
  },
  resolveHost: async (host: string): Promise<{ endpoints: { address: string; family: "ipv4" | "ipv6" | "unspec" }[] }> => {
    const found = await lookup(host, { all: true });
    return { endpoints: found.map(({ address, family }) => ({ address, family: family === 4 ? "ipv4" : family === 6 ? "ipv6" : "unspec" })) };
  },
};
