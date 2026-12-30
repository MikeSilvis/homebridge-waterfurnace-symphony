import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { login, parseCsrfToken } from "../dist/login.js";

const html = readFileSync(new URL("./fixtures/login-page.html", import.meta.url), "utf8");
const USER = "user@example.com";
const PASSWORD = "p&ss=word";

const page = {
  status: 200,
  setCookie: [
    "XSRF-TOKEN=fixture-xsrf%3D; Max-Age=7200; path=/; secure; samesite=lax",
    "symphony_by_waterfurnace_session=fixture-session%3D; Max-Age=7200; path=/; secure; httponly; samesite=lax",
  ],
  body: html,
};

// Replays the given responses in order and records what was sent.
function replay(...responses) {
  const sent = [];
  const send = async (request) => {
    sent.push(request);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return { setCookie: [], body: "", ...next };
  };
  return { sent, send };
}

test("sends the page's token and cookies with the credentials", async () => {
  const { sent, send } = replay(page, {
    status: 302,
    location: "https://symphony.mywaterfurnace.com/",
    setCookie: ["symphony_by_waterfurnace_session=other; path=/", "sessionid=abc123; path=/; secure"],
  });

  assert.equal(await login(USER, PASSWORD, send), "abc123");
  assert.deepEqual(sent.map((r) => r.method), ["GET", "POST"]);
  assert.equal(
    sent[1].cookie,
    "legal-acknowledge=yes; temp_unit=f; XSRF-TOKEN=fixture-xsrf%3D; symphony_by_waterfurnace_session=fixture-session%3D",
  );
  assert.deepEqual(Object.fromEntries(new URLSearchParams(sent[1].body)), {
    _token: "fixture-csrf-token",
    emailaddress: USER,
    password: PASSWORD,
    op: "login",
    redirect: "/",
  });
});

test("finds the token whatever the attribute order", () => {
  assert.equal(parseCsrfToken('<input value="abc" type="hidden" name="_token">'), "abc");
  assert.equal(parseCsrfToken('<input name="op" value="login">'), null);
});

test("does not send credentials when the login page is unusable", async () => {
  for (const [response, expected] of [
    [{ status: 200, body: "<h1>Down for maintenance</h1>" }, /no login token found/],
    [{ status: 503 }, /server returned an error while loading the login page \(HTTP 503\)/],
    [new Error("getaddrinfo ENOTFOUND"), /could not reach WaterFurnace \(getaddrinfo ENOTFOUND\)/],
  ]) {
    const { sent, send } = replay(response);
    await assert.rejects(login(USER, PASSWORD, send), expected);
    assert.equal(sent.length, 1);
  }
});

test("says why a login was rejected without leaking secrets", async () => {
  for (const [response, expected] of [
    [{ status: 200, body: `${USER}: Your login failed. Please check your email address / password` }, /rejected the email or password/],
    [{ status: 302, location: "https://symphony.mywaterfurnace.com/account/login" }, /Check the email and password/],
    [{ status: 419 }, /rejected the login token \(HTTP 419\)/],
    [{ status: 429 }, /limiting login attempts \(HTTP 429\)/],
    [{ status: 200, setCookie: page.setCookie }, /no session cookie received \(HTTP 200\)/],
  ]) {
    const { send } = replay(page, response);
    await assert.rejects(login(USER, PASSWORD, send), (err) => {
      assert.match(err.message, expected);
      for (const secret of [USER, PASSWORD, "fixture-csrf-token", "fixture-xsrf", "fixture-session"]) {
        assert.ok(!err.message.includes(secret));
      }
      return true;
    });
  }
});
