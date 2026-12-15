/*
    Copyright (c) 2026 Nine Fives.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

import { assert } from "chai";
import {
    GitHubAuth,
    GitHubAuthError,
    REFRESH_MARGIN_MS,
} from "../../src/kicanvas/services/github-auth";
import {
    complete_sign_in,
    make_auth,
    MemoryStorage,
} from "./github-auth-helpers";

const TOKENS = {
    access_token: "ghu_first",
    expires_in: 28800,
    refresh_token: "ghr_first",
    refresh_token_expires_in: 15897600,
};

suite("kicanvas.services.github-auth", function () {
    test("disabled until configured", async function () {
        const auth = new GitHubAuth({
            storage: new MemoryStorage(),
            session: new MemoryStorage(),
        });
        assert.isFalse(auth.enabled);
        assert.isFalse(auth.signed_in);
        assert.isNull(await auth.get_token());
        assert.isNull(await auth.handle_unauthorized());
    });

    test("is_callback", function () {
        assert.isTrue(GitHubAuth.is_callback("https://x.com/?code=a&state=b"));
        assert.isTrue(
            GitHubAuth.is_callback("https://x.com/?error=denied&state=b"),
        );
        assert.isFalse(GitHubAuth.is_callback("https://x.com/?repo=a"));
        assert.isFalse(GitHubAuth.is_callback("https://x.com/?code=a"));
    });

    test("sign_in redirects to GitHub with state and PKCE", async function () {
        const ctx = make_auth();
        await ctx.auth.sign_in(
            "https://kicanvas.example.com/?repo=x",
            "https://kicanvas.example.com/some/path?repo=x",
        );

        assert.lengthOf(ctx.navigations, 1);
        const url = new URL(ctx.navigations[0]!);
        assert.equal(
            url.origin + url.pathname,
            "https://github.com/login/oauth/authorize",
        );
        assert.equal(url.searchParams.get("client_id"), "Iv23test");
        assert.equal(
            url.searchParams.get("redirect_uri"),
            "https://kicanvas.example.com/some/path",
        );
        assert.equal(url.searchParams.get("code_challenge_method"), "S256");
        assert.match(url.searchParams.get("code_challenge")!, /^[\w-]{43}$/);
        assert.match(url.searchParams.get("state")!, /^[\w-]{22}$/);
    });

    test("callback exchanges the code and stores tokens", async function () {
        const ctx = make_auth([TOKENS]);
        const return_to = await complete_sign_in(ctx);

        assert.equal(
            return_to,
            "https://kicanvas.example.com/?repo=https%3A%2F%2Fgithub.com%2Fo%2Fr",
        );
        assert.lengthOf(ctx.calls, 1);
        assert.equal(ctx.calls[0]!.url, "https://auth.example.com/token");
        assert.equal(ctx.calls[0]!.body["code"], "abc");
        assert.equal(
            ctx.calls[0]!.body["redirect_uri"],
            "https://kicanvas.example.com/",
        );
        assert.match(
            ctx.calls[0]!.body["code_verifier"] as string,
            /^[\w-]{43}$/,
        );

        assert.isTrue(ctx.auth.signed_in);
        assert.equal(await ctx.auth.get_token(), "ghu_first");
        // The pending sign in is consumed.
        assert.equal(ctx.session.length, 0);
    });

    test("callback with the wrong state is rejected", async function () {
        const ctx = make_auth([TOKENS]);
        await ctx.auth.sign_in(
            "https://k.example.com/",
            "https://k.example.com/",
        );

        try {
            await ctx.auth.handle_callback(
                "https://k.example.com/?code=abc&state=forged",
            );
            assert.fail("expected an error");
        } catch (e) {
            assert.instanceOf(e, GitHubAuthError);
            assert.equal((e as GitHubAuthError).code, "state_mismatch");
        }
        assert.lengthOf(ctx.calls, 0);
        assert.isFalse(ctx.auth.signed_in);
    });

    test("callback without a pending sign in is rejected", async function () {
        const ctx = make_auth([TOKENS]);
        try {
            await ctx.auth.handle_callback(
                "https://k.example.com/?code=a&state=b",
            );
            assert.fail("expected an error");
        } catch (e) {
            assert.equal((e as GitHubAuthError).code, "state_mismatch");
        }
        assert.lengthOf(ctx.calls, 0);
    });

    test("callback passes through GitHub errors", async function () {
        const ctx = make_auth([
            { error: "bad_verification_code", error_description: "expired" },
        ]);
        try {
            await complete_sign_in(ctx);
            assert.fail("expected an error");
        } catch (e) {
            assert.equal((e as GitHubAuthError).code, "bad_verification_code");
        }
        assert.isFalse(ctx.auth.signed_in);
    });

    test("token is refreshed shortly before it expires", async function () {
        const ctx = make_auth([
            TOKENS,
            { ...TOKENS, access_token: "ghu_second", refresh_token: "ghr_2" },
        ]);
        await complete_sign_in(ctx);

        // Still comfortably valid: no refresh.
        ctx.clock.now += TOKENS.expires_in * 1000 - REFRESH_MARGIN_MS - 1;
        assert.equal(await ctx.auth.get_token(), "ghu_first");
        assert.lengthOf(ctx.calls, 1);

        // Inside the margin: refresh.
        ctx.clock.now += 2;
        assert.equal(await ctx.auth.get_token(), "ghu_second");
        assert.lengthOf(ctx.calls, 2);
        assert.equal(ctx.calls[1]!.url, "https://auth.example.com/refresh");
        assert.equal(ctx.calls[1]!.body["refresh_token"], "ghr_first");
    });

    test("concurrent refreshes share one request", async function () {
        const ctx = make_auth([
            TOKENS,
            { ...TOKENS, access_token: "ghu_second" },
        ]);
        await complete_sign_in(ctx);
        ctx.clock.now += TOKENS.expires_in * 1000;

        const tokens = await Promise.all([
            ctx.auth.get_token(),
            ctx.auth.get_token(),
            ctx.auth.handle_unauthorized(),
        ]);
        assert.deepEqual(tokens, ["ghu_second", "ghu_second", "ghu_second"]);
        assert.lengthOf(ctx.calls, 2);
    });

    test("failed refresh signs out", async function () {
        const ctx = make_auth([TOKENS, { error: "bad_refresh_token" }]);
        await complete_sign_in(ctx);

        assert.isNull(await ctx.auth.handle_unauthorized());
        assert.isFalse(ctx.auth.signed_in);
        assert.isNull(await ctx.auth.get_token());
    });

    test("expired refresh token signs out without a request", async function () {
        const ctx = make_auth([TOKENS]);
        await complete_sign_in(ctx);
        ctx.clock.now += TOKENS.refresh_token_expires_in * 1000 + 1;

        assert.isFalse(ctx.auth.signed_in);
        assert.isNull(await ctx.auth.get_token());
        assert.lengthOf(ctx.calls, 1);
    });

    test("sign_out clears tokens", async function () {
        const ctx = make_auth([TOKENS]);
        await complete_sign_in(ctx);
        ctx.auth.sign_out();
        assert.isFalse(ctx.auth.signed_in);
        assert.equal(ctx.storage.length, 0);
    });
});
