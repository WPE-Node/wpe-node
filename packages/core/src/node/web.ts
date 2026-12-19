/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Electron's session and protocol modules: fetches from the main process that honour the certificates an app trusts,
// and URL schemes of the app's own, such as one serving covers, answered for the page through the window host.

import { X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { isIP } from "node:net";
import { connect, getCACertificates, setDefaultCACertificates } from "node:tls";

import type { HostMessage, SchemeReply } from "../shared/protocol.ts";
import { host, runtime_events, set_up_host } from "./runtime.ts";

// ============================================================================
// Protocol
// ============================================================================

export type SchemeHandler = (request: Request) => Response | Promise<Response>;

export interface SchemePrivileges {
  standard?: boolean;
  secure?: boolean;
  supportFetchAPI?: boolean;
  corsEnabled?: boolean;
  [key: string]: boolean | undefined;
}

const handlers = new Map<string, SchemeHandler>();
const privileges = new Map<string, SchemePrivileges>();

function register_scheme(scheme: string): void {
  const granted = privileges.get(scheme) ?? {};
  set_up_host({ type: "register_scheme", scheme, secure: granted.secure === true, cors: granted.corsEnabled === true || granted.supportFetchAPI === true });
}

export const protocol = {
  registerSchemesAsPrivileged: (schemes: { scheme: string; privileges?: SchemePrivileges }[]): void => {
    for (const { scheme, privileges: granted } of schemes) privileges.set(scheme, granted ?? {});
  },
  handle: (scheme: string, handler: SchemeHandler): void => {
    const is_new = !handlers.has(scheme);
    handlers.set(scheme, handler);
    if (is_new) register_scheme(scheme);
  },
  // WebKit cannot take a scheme back, so the host keeps it and answers it with an error.
  unhandle: (scheme: string): void => void handlers.delete(scheme),
  isProtocolHandled: (scheme: string): boolean => handlers.has(scheme),
  registerFileProtocol: (): boolean => false,
  registerStringProtocol: (): boolean => false,
  registerBufferProtocol: (): boolean => false,
  interceptFileProtocol: (): boolean => false,
};

// The app's handler for a scheme, for net.fetch.
export function scheme_handler(scheme: string): SchemeHandler | undefined {
  return handlers.get(scheme);
}

// The handler's response for one of the page's requests, read whole so it fits in one message.
export async function answer_scheme_request(url: string, method: string, headers: [string, string][]): Promise<SchemeReply> {
  const handler = handlers.get(new URL(url).protocol.slice(0, -1));
  if (!handler) return { ok: false, error: `Nothing handles ${url}` };
  try {
    const response = await handler(new Request(url, { method, headers }));
    const body = Buffer.from(await response.arrayBuffer()).toString("base64");
    return { ok: true, status: response.status, headers: [...response.headers], body };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

runtime_events.on("host_message", (message: HostMessage) => {
  if (message.type !== "scheme_request") return;
  void answer_scheme_request(message.url, message.method, message.headers).then((reply) => host().send({ type: "scheme_reply", request_id: message.request_id, reply }));
});

// ============================================================================
// Certificates
// ============================================================================

// Electron's shapes for a certificate check: the verdict 0 accepts, -2 refuses and -3 keeps the browser's own.
export interface CertificateRequest {
  hostname: string;
  certificate: { data: string; fingerprint: string; issuerName: string; subjectName: string };
  validatedCertificate: { data: string };
  isIssuedByKnownRoot: boolean;
  verificationResult: string;
  errorCode: number;
}

export type CertificateVerifyProc = (request: CertificateRequest, callback: (verdict: number) => void) => void;

// Node's codes for a server whose certificate no known authority signed, which trusting it as an authority mends.
const unknown_authority_codes = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
]);

// Chromium's code for the same failure, which apps check for.
const AUTHORITY_INVALID = -202;

function error_code_of(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = current.cause;
  }
  return undefined;
}

// The certificates a server sends, its own first, as PEM.
export function read_server_certificates(hostname: string, port: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port, servername: isIP(hostname) ? undefined : hostname, rejectUnauthorized: false }, () => {
      const pems: string[] = [];
      let current = socket.getPeerCertificate(true);
      while (current?.raw && pems.length < 10) {
        const pem = new X509Certificate(current.raw).toString();
        if (pems.includes(pem)) break;
        pems.push(pem);
        current = current.issuerCertificate;
      }
      socket.end();
      resolve(pems);
    });
    socket.once("error", reject);
  });
}

// Certificates an app accepted, which Node's fetch then trusts like any authority for the rest of the run.
const accepted_certificates = new Set<string>();

function trust_certificates(pems: string[]): void {
  for (const pem of pems) accepted_certificates.add(pem);
  setDefaultCACertificates([...getCACertificates("default"), ...accepted_certificates]);
}

function ask_verify_proc(proc: CertificateVerifyProc, hostname: string, pem: string): Promise<boolean> {
  const certificate = new X509Certificate(pem);
  const described = { data: pem, fingerprint: `sha256/${certificate.fingerprint256}`, issuerName: certificate.issuer, subjectName: certificate.subject };
  return new Promise((resolve) => {
    proc(
      { hostname, certificate: described, validatedCertificate: described, isIssuedByKnownRoot: false, verificationResult: "net::ERR_CERT_AUTHORITY_INVALID", errorCode: AUTHORITY_INVALID },
      (verdict) => resolve(verdict === 0),
    );
  });
}

// ============================================================================
// Session
// ============================================================================

const web_request = { onBeforeRequest: () => {}, onBeforeSendHeaders: () => {}, onHeadersReceived: () => {}, onCompleted: () => {}, onErrorOccurred: () => {} };

export class Session extends EventEmitter {
  readonly webRequest = web_request;
  readonly protocol = protocol;
  #verify_proc: CertificateVerifyProc | null = null;

  setCertificateVerifyProc(proc: CertificateVerifyProc | null): void {
    this.#verify_proc = proc;
  }

  // Node's fetch, except that a server no known authority vouches for is put to the session's certificate check, as Chromium would.
  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(input, init);
    } catch (error) {
      const proc = this.#verify_proc;
      if (!proc || !unknown_authority_codes.has(error_code_of(error) ?? "")) throw error;
      const url = new URL(input instanceof Request ? input.url : input);
      const pems = await read_server_certificates(url.hostname, Number(url.port || 443));
      if (!pems[0] || !(await ask_verify_proc(proc, url.hostname, pems[0]))) throw error;
      trust_certificates(pems);
      return await fetch(input, init);
    }
  }

  setPermissionRequestHandler(): void {}
  setPermissionCheckHandler(): void {}
  setDevicePermissionHandler(): void {}
  async setProxy(): Promise<void> {}
  async clearCache(): Promise<void> {}
  async clearStorageData(): Promise<void> {}
  getUserAgent(): string {
    return "WPE-Node";
  }
  setUserAgent(): void {}
  setSpellCheckerEnabled(): void {}
}

const default_session = new Session();
const partitions = new Map<string, Session>();

export const session = {
  defaultSession: default_session,
  fromPartition: (partition = ""): Session => {
    if (!partition) return default_session;
    let found = partitions.get(partition);
    if (!found) partitions.set(partition, (found = new Session()));
    return found;
  },
};
