import https from "node:https";
import crypto from "node:crypto";

const LOGIN_URL = "https://symphony.mywaterfurnace.com/account/login";
export const USER_AGENT = "homebridge-waterfurnace-symphony/1.0";
const REQUEST_TIMEOUT_MS = 10_000;
const BASE_COOKIES = ["legal-acknowledge=yes", "temp_unit=f"];

export interface LoginRequest {
  method: "GET" | "POST";
  cookie: string;
  body?: string;
}

export interface LoginResponse {
  status: number;
  location?: string;
  setCookie: string[];
  body: string;
}

export type LoginTransport = (request: LoginRequest) => Promise<LoginResponse>;

/**
 * Sign in to Symphony and return the session id used by the WebSocket API.
 *
 * The login form carries a CSRF token tied to the cookies issued with the page,
 * so load the page first and send both back with the credentials.
 *
 * Errors never include credentials, tokens, cookies, or response bodies.
 */
export async function login(
  user: string,
  password: string,
  send: LoginTransport = httpsTransport,
): Promise<string> {
  const page = await request(send, {
    method: "GET",
    cookie: BASE_COOKIES.join("; "),
  });
  if (page.status !== 200) {
    throw new Error(`Login failed: ${describeStatus(page.status, "loading the login page")}`);
  }

  const token = parseCsrfToken(page.body);
  if (!token) {
    throw new Error(
      "Login failed: no login token found on the Symphony login page. WaterFurnace may have changed the page or be down for maintenance",
    );
  }

  const result = await request(send, {
    method: "POST",
    cookie: [...BASE_COOKIES, ...page.setCookie.map((c) => c.split(";", 1)[0])].join("; "),
    body: new URLSearchParams({
      _token: token,
      emailaddress: user,
      password,
      op: "login",
      redirect: "/",
    }).toString(),
  });

  for (const cookie of result.setCookie) {
    const match = cookie.match(/^sessionid=([^;]+)/);
    if (match) return match[1];
  }
  throw new Error(`Login failed: ${describeRejection(result)}`);
}

export function parseCsrfToken(html: string): string | null {
  const input = html.match(/<input\b[^>]*\bname="_token"[^>]*>/i)?.[0];
  return input?.match(/\bvalue="([^"]+)"/i)?.[1] ?? null;
}

function describeRejection(res: LoginResponse): string {
  if (/your login failed/i.test(res.body)) {
    return "WaterFurnace rejected the email or password";
  }
  if (res.status >= 300 && res.status < 400 && /\/account\/login\/?(?:[?#]|$)/.test(res.location ?? "")) {
    return "WaterFurnace returned to the login page without signing in. Check the email and password";
  }
  if (res.status >= 400) {
    return describeStatus(res.status, "signing in");
  }
  return `no session cookie received (HTTP ${res.status}). WaterFurnace may have changed its login`;
}

function describeStatus(status: number, action: string): string {
  if (status === 419) {
    return "WaterFurnace rejected the login token (HTTP 419). Its login page may have changed";
  }
  if (status === 429) {
    return "WaterFurnace is limiting login attempts (HTTP 429). Wait before trying again";
  }
  if (status >= 500) {
    return `WaterFurnace's server returned an error while ${action} (HTTP ${status})`;
  }
  return `unexpected response while ${action} (HTTP ${status})`;
}

async function request(send: LoginTransport, req: LoginRequest): Promise<LoginResponse> {
  try {
    return await send(req);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Login failed: could not reach WaterFurnace (${reason})`, { cause: err });
  }
}

function httpsTransport({ method, cookie, body }: LoginRequest): Promise<LoginResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { "User-Agent": USER_AGENT, Cookie: cookie };
    if (body !== undefined) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      headers["Content-Length"] = Buffer.byteLength(body);
    }

    const req = https.request(
      LOGIN_URL,
      {
        method,
        headers,
        agent: new https.Agent({
          secureOptions: crypto.constants.SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION,
        }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            location: res.headers.location,
            setCookie: res.headers["set-cookie"] ?? [],
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error("request timed out")));
    req.end(body);
  });
}
