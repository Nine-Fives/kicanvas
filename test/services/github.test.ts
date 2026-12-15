/*
    Copyright (c) 2026 Nine Fives.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

import { assert } from "chai";
import {
    NotFoundError,
    UnauthorizedError,
} from "../../src/kicanvas/services/api-error";
import { GitHub } from "../../src/kicanvas/services/github";
import { complete_sign_in, make_auth } from "./github-auth-helpers";

interface SeenRequest {
    url: string;
    accept: string | null;
    authorization: string | null;
}

suite("kicanvas.services.github", function () {
    const real_fetch = window.fetch;
    let seen: SeenRequest[];
    let replies: Response[];

    setup(function () {
        seen = [];
        replies = [];
        window.fetch = (async (input: Request) => {
            seen.push({
                url: input.url,
                accept: input.headers.get("Accept"),
                authorization: input.headers.get("Authorization"),
            });
            return (
                replies.shift() ??
                new Response("(kicad_pcb)", {
                    headers: { "Content-Type": "application/vnd.github.raw" },
                })
            );
        }) as typeof fetch;
    });

    teardown(function () {
        window.fetch = real_fetch;
    });

    async function signed_in_auth() {
        const ctx = make_auth([
            {
                access_token: "ghu_first",
                expires_in: 28800,
                refresh_token: "ghr_first",
                refresh_token_expires_in: 15897600,
            },
            {
                access_token: "ghu_second",
                expires_in: 28800,
                refresh_token: "ghr_second",
                refresh_token_expires_in: 15897600,
            },
        ]);
        await complete_sign_in(ctx);
        return ctx;
    }

    test("signed out requests have no Authorization header", async function () {
        const { auth } = make_auth();
        auth.sign_out();
        const gh = new GitHub(auth);

        const file = await gh.get_raw(
            "o",
            "r",
            "boards/a b/x#1.kicad_pcb",
            "abc123",
        );

        assert.lengthOf(seen, 1);
        assert.isNull(seen[0]!.authorization);
        assert.equal(seen[0]!.accept, "application/vnd.github.raw+json");
        assert.equal(
            seen[0]!.url,
            "https://api.github.com/repos/o/r/contents/boards/a%20b/x%231.kicad_pcb?ref=abc123",
        );
        assert.equal(file.name, "x#1.kicad_pcb");
        assert.equal(await file.text(), "(kicad_pcb)");
    });

    test("signed in requests send a Bearer token", async function () {
        const { auth } = await signed_in_auth();
        const gh = new GitHub(auth);

        await gh.get_raw("o", "r", "a.kicad_sch");

        assert.equal(seen[0]!.authorization, "Bearer ghu_first");
        assert.notInclude(seen[0]!.url, "ref=");
    });

    test("a 401 refreshes the token and retries once", async function () {
        const ctx = await signed_in_auth();
        const gh = new GitHub(ctx.auth);
        replies.push(new Response("bad credentials", { status: 401 }));

        const file = await gh.get_raw("o", "r", "a.kicad_sch");

        assert.lengthOf(seen, 2);
        assert.equal(seen[0]!.authorization, "Bearer ghu_first");
        assert.equal(seen[1]!.authorization, "Bearer ghu_second");
        assert.equal(await file.text(), "(kicad_pcb)");
        assert.equal(ctx.calls.at(-1)!.url, "https://auth.example.com/refresh");
    });

    test("a 401 when signed out is an UnauthorizedError", async function () {
        const { auth } = make_auth();
        const gh = new GitHub(auth);
        replies.push(new Response("", { status: 401 }));

        try {
            await gh.get_raw("o", "r", "a.kicad_sch");
            assert.fail("expected an error");
        } catch (e) {
            assert.instanceOf(e, UnauthorizedError);
        }
        assert.lengthOf(seen, 1);
    });

    test("a 404 is a NotFoundError", async function () {
        const { auth } = make_auth();
        const gh = new GitHub(auth);
        replies.push(new Response("", { status: 404 }));

        try {
            await gh.repos_contents("o", "private", "");
            assert.fail("expected an error");
        } catch (e) {
            assert.instanceOf(e, NotFoundError);
        }
    });
});
