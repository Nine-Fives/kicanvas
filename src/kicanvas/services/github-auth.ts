/*
    Copyright (c) 2026 Nine Fives.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

/**
 * "Sign in with GitHub" for KiCanvas using a GitHub App's user-to-server
 * tokens, so private repositories can be viewed.
 *
 * GitHub's token endpoint (github.com/login/oauth/access_token) requires the
 * App's client secret and does not allow cross-origin requests, so the code
 * for token exchange and token refresh go through a tiny server-side proxy
 * at `auth_url` (see deploy/github-auth). Everything else happens in the
 * browser.
 *
 * This is entirely opt-in: unless `configure()` is called, `enabled` is
 * false, `get_token()` returns null, and KiCanvas behaves exactly as before.
 */

export interface GitHubAuthConfig {
    /** The GitHub App's client ID (public). */
    client_id: string;
    /** Base URL of the token exchange proxy, e.g. a Lambda Function URL. */
    auth_url: string;
}

export interface GitHubAuthDeps {
    storage: Storage;
    session: Storage;
    fetch: typeof fetch;
    now: () => number;
    navigate: (url: string) => void;
}

interface StoredTokens {
    access_token: string;
    /** ms since epoch, absent if the token doesn't expire */
    expires_at?: number;
    refresh_token?: string;
    /** ms since epoch */
    refresh_expires_at?: number;
}

interface PendingSignIn {
    state: string;
    verifier: string;
    redirect_uri: string;
    return_to: string;
}

interface TokenResponse {
    access_token?: string;
    expires_in?: number;
    refresh_token?: string;
    refresh_token_expires_in?: number;
    error?: string;
    error_description?: string;
}

export class GitHubAuthError extends Error {
    constructor(
        public code: string,
        description?: string,
    ) {
        super(description ? `${code}: ${description}` : code);
        this.name = "GitHubAuthError";
    }
}

const TOKENS_KEY = "kicanvas:github-auth";
const PENDING_KEY = "kicanvas:github-auth-pending";
const AUTHORIZE_URL = "https://github.com/login/oauth/authorize";

/** Refresh access tokens this long before they actually expire. */
export const REFRESH_MARGIN_MS = 60_000;

function base64url(bytes: Uint8Array): string {
    let str = "";
    for (const b of bytes) {
        str += String.fromCharCode(b);
    }
    return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function random_string(byte_length: number): string {
    return base64url(crypto.getRandomValues(new Uint8Array(byte_length)));
}

async function pkce_challenge(verifier: string): Promise<string> {
    const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(verifier),
    );
    return base64url(new Uint8Array(digest));
}

export class GitHubAuth {
    #config?: GitHubAuthConfig;
    #deps: GitHubAuthDeps;
    #refreshing?: Promise<string | null>;

    constructor(deps: Partial<GitHubAuthDeps> = {}) {
        this.#deps = {
            storage: deps.storage ?? window.localStorage,
            session: deps.session ?? window.sessionStorage,
            fetch: deps.fetch ?? ((...args) => window.fetch(...args)),
            now: deps.now ?? (() => Date.now()),
            navigate: deps.navigate ?? ((url) => window.location.assign(url)),
        };
    }

    configure(config: GitHubAuthConfig) {
        this.#config = {
            client_id: config.client_id,
            auth_url: config.auth_url.replace(/\/+$/, ""),
        };
    }

    get enabled(): boolean {
        return !!this.#config;
    }

    /**
     * True if there's a usable access token, or a refresh token that can
     * get one.
     */
    get signed_in(): boolean {
        if (!this.enabled) {
            return false;
        }
        const tokens = this.#load_tokens();
        if (!tokens) {
            return false;
        }
        const now = this.#deps.now();
        if (!tokens.expires_at || tokens.expires_at > now) {
            return true;
        }
        return (
            !!tokens.refresh_token &&
            (!tokens.refresh_expires_at || tokens.refresh_expires_at > now)
        );
    }

    /** True if `url` is GitHub redirecting back after authorization. */
    static is_callback(url: string | URL): boolean {
        const params = new URL(url).searchParams;
        return (
            params.has("state") && (params.has("code") || params.has("error"))
        );
    }

    /**
     * Start the sign in flow by redirecting to GitHub. After authorizing,
     * GitHub sends the user back to the current page, where
     * `handle_callback()` finishes up and returns `return_to`.
     */
    async sign_in(return_to: string, current_url: string = location.href) {
        const config = this.#require_config();
        const current = new URL(current_url);
        // Browsers only provide crypto.subtle (needed for PKCE) on secure
        // pages: https:// or localhost.
        if (!globalThis.crypto?.subtle) {
            throw new GitHubAuthError(
                "insecure_context",
                `Sign in needs a secure page, open https://${current.host}${current.pathname}${current.search} instead`,
            );
        }
        const redirect_uri = `${current.origin}${current.pathname}`;
        const pending: PendingSignIn = {
            state: random_string(16),
            verifier: random_string(32),
            redirect_uri,
            return_to,
        };
        this.#deps.session.setItem(PENDING_KEY, JSON.stringify(pending));

        const url = new URL(AUTHORIZE_URL);
        url.searchParams.set("client_id", config.client_id);
        url.searchParams.set("redirect_uri", redirect_uri);
        url.searchParams.set("state", pending.state);
        url.searchParams.set(
            "code_challenge",
            await pkce_challenge(pending.verifier),
        );
        url.searchParams.set("code_challenge_method", "S256");
        this.#deps.navigate(url.toString());
    }

    /**
     * Finish the sign in flow: verify `state`, exchange the code for tokens
     * and store them. Returns the URL the user was on when they started
     * signing in.
     */
    async handle_callback(url: string | URL): Promise<string> {
        const config = this.#require_config();
        const params = new URL(url).searchParams;

        const pending_json = this.#deps.session.getItem(PENDING_KEY);
        this.#deps.session.removeItem(PENDING_KEY);
        const pending = pending_json
            ? (JSON.parse(pending_json) as PendingSignIn)
            : null;

        if (!pending || pending.state !== params.get("state")) {
            throw new GitHubAuthError(
                "state_mismatch",
                "Sign in was not started from this page, please try again",
            );
        }

        const error = params.get("error");
        if (error) {
            throw new GitHubAuthError(
                error,
                params.get("error_description") ?? undefined,
            );
        }

        const response = await this.#post(`${config.auth_url}/token`, {
            code: params.get("code"),
            code_verifier: pending.verifier,
            redirect_uri: pending.redirect_uri,
        });
        this.#store_response(response);

        return pending.return_to;
    }

    /**
     * Returns a valid access token, refreshing it if needed, or null if not
     * signed in.
     */
    async get_token(): Promise<string | null> {
        if (!this.enabled) {
            return null;
        }
        const tokens = this.#load_tokens();
        if (!tokens) {
            return null;
        }
        if (
            !tokens.expires_at ||
            tokens.expires_at - REFRESH_MARGIN_MS > this.#deps.now()
        ) {
            return tokens.access_token;
        }
        return await this.refresh();
    }

    /**
     * Called when GitHub rejects the current access token (HTTP 401): try
     * to get a new one, otherwise sign out.
     */
    async handle_unauthorized(): Promise<string | null> {
        if (!this.enabled) {
            return null;
        }
        return await this.refresh();
    }

    /**
     * Use the refresh token to get a new access token. Concurrent callers
     * share a single request. Signs out and returns null on failure.
     */
    refresh(): Promise<string | null> {
        if (!this.#refreshing) {
            this.#refreshing = this.#do_refresh().finally(() => {
                this.#refreshing = undefined;
            });
        }
        return this.#refreshing;
    }

    sign_out() {
        this.#deps.storage.removeItem(TOKENS_KEY);
    }

    async #do_refresh(): Promise<string | null> {
        const config = this.#require_config();
        const tokens = this.#load_tokens();
        const now = this.#deps.now();

        if (
            !tokens?.refresh_token ||
            (tokens.refresh_expires_at && tokens.refresh_expires_at <= now)
        ) {
            this.sign_out();
            return null;
        }

        try {
            const response = await this.#post(`${config.auth_url}/refresh`, {
                refresh_token: tokens.refresh_token,
            });
            return this.#store_response(response);
        } catch (e) {
            console.warn("GitHub token refresh failed, signing out", e);
            this.sign_out();
            return null;
        }
    }

    async #post(url: string, body: unknown): Promise<TokenResponse> {
        const response = await this.#deps.fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });

        let data: TokenResponse;
        try {
            data = (await response.json()) as TokenResponse;
        } catch {
            throw new GitHubAuthError(
                "bad_response",
                `Token service returned HTTP ${response.status}`,
            );
        }

        if (data.error || !data.access_token) {
            throw new GitHubAuthError(
                data.error ?? "bad_response",
                data.error_description,
            );
        }
        return data;
    }

    #store_response(response: TokenResponse): string {
        const now = this.#deps.now();
        const tokens: StoredTokens = {
            access_token: response.access_token!,
        };
        if (response.expires_in) {
            tokens.expires_at = now + response.expires_in * 1000;
        }
        if (response.refresh_token) {
            tokens.refresh_token = response.refresh_token;
            if (response.refresh_token_expires_in) {
                tokens.refresh_expires_at =
                    now + response.refresh_token_expires_in * 1000;
            }
        }
        this.#deps.storage.setItem(TOKENS_KEY, JSON.stringify(tokens));
        return tokens.access_token;
    }

    #load_tokens(): StoredTokens | null {
        const json = this.#deps.storage.getItem(TOKENS_KEY);
        if (!json) {
            return null;
        }
        try {
            const tokens = JSON.parse(json) as StoredTokens;
            return tokens.access_token ? tokens : null;
        } catch {
            return null;
        }
    }

    #require_config(): GitHubAuthConfig {
        if (!this.#config) {
            throw new GitHubAuthError(
                "not_configured",
                "GitHub sign in is not configured",
            );
        }
        return this.#config;
    }
}

/** Shared instance used by the GitHub API client and the shell. */
export const github_auth = new GitHubAuth();
