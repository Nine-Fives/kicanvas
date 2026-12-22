/*
    Copyright (c) 2026 Nine Fives.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

import { GitHubAuth } from "../../src/kicanvas/services/github-auth";

export class MemoryStorage implements Storage {
    #items = new Map<string, string>();
    get length() {
        return this.#items.size;
    }
    clear() {
        this.#items.clear();
    }
    getItem(key: string) {
        return this.#items.get(key) ?? null;
    }
    key(index: number) {
        return Array.from(this.#items.keys())[index] ?? null;
    }
    removeItem(key: string) {
        this.#items.delete(key);
    }
    setItem(key: string, value: string) {
        this.#items.set(key, value);
    }
}

export interface FakeCall {
    url: string;
    body: Record<string, unknown>;
}

/**
 * A configured GitHubAuth with in-memory storage, a fake clock, recorded
 * navigations, and a fake token service that replies with `responses` in
 * order.
 */
export function make_auth(
    responses: Record<string, unknown>[] = [],
    start_time = 1_000_000,
) {
    const calls: FakeCall[] = [];
    const navigations: string[] = [];
    const clock = { now: start_time };
    const storage = new MemoryStorage();
    const session = new MemoryStorage();

    const auth = new GitHubAuth({
        storage,
        session,
        now: () => clock.now,
        navigate: (url) => navigations.push(url),
        fetch: (async (url: string, init: RequestInit) => {
            calls.push({ url, body: JSON.parse(init.body as string) });
            const response = responses.shift() ?? { error: "no_response" };
            return new Response(JSON.stringify(response), {
                headers: { "Content-Type": "application/json" },
            });
        }) as typeof fetch,
    });
    auth.configure({
        client_id: "Iv23test",
        auth_url: "https://auth.example.com/",
    });

    return { auth, calls, navigations, clock, storage, session };
}

/** Run the full redirect + callback flow, returning the callback result. */
export async function complete_sign_in(
    ctx: ReturnType<typeof make_auth>,
    return_to = "https://kicanvas.example.com/?repo=https%3A%2F%2Fgithub.com%2Fo%2Fr",
) {
    await ctx.auth.sign_in(return_to, "https://kicanvas.example.com/");
    const authorize = new URL(ctx.navigations.at(-1)!);
    const state = authorize.searchParams.get("state")!;
    return await ctx.auth.handle_callback(
        `https://kicanvas.example.com/?code=abc&state=${state}`,
    );
}
