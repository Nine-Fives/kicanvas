import assert from "node:assert/strict";
import { test } from "node:test";
import { create_handler } from "../lambda/index.mjs";

const ORIGIN = "https://kicanvas.ninefives.com";

function setup(github_replies = []) {
    const github_calls = [];
    let loads = 0;
    let secret = "secret-1";
    const clock = { now: 0 };

    const handler = create_handler({
        allowed_origins: [ORIGIN, "http://localhost:8001"],
        load_credentials: async () => {
            loads++;
            return { client_id: "Iv23test", client_secret: secret };
        },
        fetch: async (url, init) => {
            github_calls.push({ url, body: JSON.parse(init.body) });
            const reply = github_replies.shift() ?? {
                access_token: "ghu_x",
                expires_in: 28800,
                refresh_token: "ghr_x",
                refresh_token_expires_in: 15897600,
                token_type: "bearer",
                scope: "",
                unexpected_field: "dropped",
            };
            return new Response(JSON.stringify(reply), {
                status: reply.status ?? 200,
            });
        },
        now: () => clock.now,
    });

    return {
        handler,
        github_calls,
        clock,
        get loads() {
            return loads;
        },
        rotate(new_secret) {
            secret = new_secret;
        },
    };
}

function event({
    path = "/token",
    method = "POST",
    origin = ORIGIN,
    body = { code: "abc", code_verifier: "v".repeat(43) },
    base64 = false,
} = {}) {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    return {
        rawPath: path,
        headers: origin ? { origin } : {},
        requestContext: { http: { method } },
        isBase64Encoded: base64,
        body: base64 ? Buffer.from(raw).toString("base64") : raw,
    };
}

const parse = (response) => JSON.parse(response.body);

test("exchanges a code for tokens", async () => {
    const ctx = setup();
    const response = await ctx.handler(
        event({
            body: {
                code: "abc",
                code_verifier: "v".repeat(43),
                redirect_uri: `${ORIGIN}/`,
            },
        }),
    );

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["Cache-Control"], "no-store");
    assert.deepEqual(parse(response), {
        access_token: "ghu_x",
        expires_in: 28800,
        refresh_token: "ghr_x",
        refresh_token_expires_in: 15897600,
        token_type: "bearer",
        scope: "",
    });
    assert.equal(
        ctx.github_calls[0].url,
        "https://github.com/login/oauth/access_token",
    );
    assert.deepEqual(ctx.github_calls[0].body, {
        client_id: "Iv23test",
        client_secret: "secret-1",
        code: "abc",
        code_verifier: "v".repeat(43),
        redirect_uri: `${ORIGIN}/`,
    });
});

test("refreshes a token", async () => {
    const ctx = setup();
    const response = await ctx.handler(
        event({ path: "/refresh", body: { refresh_token: "ghr_old" } }),
    );
    assert.equal(response.statusCode, 200);
    assert.deepEqual(ctx.github_calls[0].body, {
        client_id: "Iv23test",
        client_secret: "secret-1",
        grant_type: "refresh_token",
        refresh_token: "ghr_old",
    });
});

test("accepts base64 bodies", async () => {
    const ctx = setup();
    const response = await ctx.handler(event({ base64: true }));
    assert.equal(response.statusCode, 200);
});

test("rejects other origins before doing anything", async () => {
    for (const origin of [null, "https://evil.example.com"]) {
        const ctx = setup();
        const response = await ctx.handler(event({ origin }));
        assert.equal(response.statusCode, 403);
        assert.equal(ctx.loads, 0);
        assert.equal(ctx.github_calls.length, 0);
    }
});

test("rejects bad requests", async () => {
    const cases = [
        [event({ method: "GET" }), 405],
        [event({ path: "/other" }), 404],
        [event({ body: "not json" }), 400],
        [event({ body: "null" }), 400],
        [event({ body: {} }), 400],
        [event({ body: { code: 5 } }), 400],
        [event({ body: { code: "x".repeat(5000) } }), 400],
        [event({ body: { code: "a", code_verifier: "" } }), 400],
        [
            event({
                body: { code: "a", redirect_uri: "https://evil.example.com/" },
            }),
            400,
        ],
        [event({ body: { code: "a", redirect_uri: "not a url" } }), 400],
        [event({ path: "/refresh", body: { code: "a" } }), 400],
    ];
    for (const [ev, status] of cases) {
        const ctx = setup();
        const response = await ctx.handler(ev);
        assert.equal(response.statusCode, status, ev.body);
        assert.equal(ctx.github_calls.length, 0);
    }
});

test("passes GitHub errors through", async () => {
    const ctx = setup([
        {
            error: "bad_verification_code",
            error_description: "The code passed is incorrect or expired.",
            error_uri: "https://docs.github.com/",
        },
    ]);
    const response = await ctx.handler(event());
    assert.equal(response.statusCode, 400);
    assert.deepEqual(parse(response), {
        error: "bad_verification_code",
        error_description: "The code passed is incorrect or expired.",
    });
});

test("GitHub outages are a 502", async () => {
    const ctx = setup([{ status: 503 }]);
    const response = await ctx.handler(event());
    assert.equal(response.statusCode, 502);
});

test("credentials are cached, then reloaded after the TTL", async () => {
    const ctx = setup();
    await ctx.handler(event());
    await ctx.handler(event());
    assert.equal(ctx.loads, 1);

    ctx.clock.now += 15 * 60 * 1000 + 1;
    await ctx.handler(event());
    assert.equal(ctx.loads, 2);
});

test("a rotated secret is picked up straight away", async () => {
    const ctx = setup([
        {},
        { error: "incorrect_client_credentials" },
        // second reply uses the default tokens
    ]);
    await ctx.handler(event()); // caches secret-1 ({} reply: no error)
    ctx.rotate("secret-2");

    const response = await ctx.handler(event());
    assert.equal(response.statusCode, 200);
    assert.equal(ctx.loads, 2);
    assert.equal(ctx.github_calls[1].body.client_secret, "secret-1");
    assert.equal(ctx.github_calls[2].body.client_secret, "secret-2");
});

test("a wrong secret straight after loading isn't retried", async () => {
    const ctx = setup([{ error: "incorrect_client_credentials" }]);
    const response = await ctx.handler(event());
    assert.equal(response.statusCode, 400);
    assert.equal(ctx.loads, 1);
    assert.equal(ctx.github_calls.length, 1);
});

test("credential load failures are a 500 without details", async () => {
    const handler = create_handler({
        allowed_origins: [ORIGIN],
        load_credentials: async () => {
            throw new Error("bws secret list failed (exit 1, signal none)");
        },
        fetch: async () => assert.fail("should not call GitHub"),
    });
    const response = await handler(event());
    assert.equal(response.statusCode, 500);
    assert.deepEqual(parse(response), { error: "server_error" });
});
