/*
    KiCanvas "Sign in with GitHub" token exchange.

    GitHub's OAuth token endpoint needs the GitHub App's client secret and
    doesn't allow browser (cross-origin) requests, so KiCanvas posts here and
    this function forwards to GitHub with the secret added.

    POST /token   {code, code_verifier?, redirect_uri?}
    POST /refresh {refresh_token}

    The client ID and secret live only in Bitwarden Secrets Manager. This
    function is a Bitwarden consumer: its machine-account token is in an SSM
    SecureString, and on cold start (and every CACHE_TTL_MS) it reads the
    project with the bundled `bws` binary.

    Never log request bodies, responses, tokens or secrets.
*/

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const TOKEN_URL = "https://github.com/login/oauth/access_token";
const CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_FIELD_LENGTH = 2048;
const CLIENT_ID_KEY = "KICANVAS_GITHUB_CLIENT_ID";
const CLIENT_SECRET_KEY = "KICANVAS_GITHUB_CLIENT_SECRET";
const TOKEN_FIELDS = [
    "access_token",
    "expires_in",
    "refresh_token",
    "refresh_token_expires_in",
    "token_type",
    "scope",
];

/**
 * Read the GitHub App credentials from Bitwarden.
 */
export async function load_credentials_from_bitwarden(env = process.env) {
    const { SSMClient, GetParameterCommand } =
        await import("@aws-sdk/client-ssm");
    const ssm = new SSMClient({});
    const param = await ssm.send(
        new GetParameterCommand({
            Name: env.BWS_TOKEN_PARAM,
            WithDecryption: true,
        }),
    );
    const bws_token = param.Parameter?.Value;
    if (!bws_token) {
        throw new Error(`SSM parameter ${env.BWS_TOKEN_PARAM} is empty`);
    }

    const root = env.LAMBDA_TASK_ROOT ?? ".";
    let stdout;
    try {
        ({ stdout } = await promisify(execFile)(
            `${root}/bws`,
            ["secret", "list", env.BWS_PROJECT_ID, "--output", "json"],
            {
                env: {
                    BWS_ACCESS_TOKEN: bws_token,
                    BWS_CONFIG_FILE: `${root}/bws-config`,
                    HOME: "/tmp",
                    PATH: env.PATH,
                },
                timeout: 10_000,
            },
        ));
    } catch (e) {
        // Don't log bws's output, only how it failed.
        throw new Error(
            `bws secret list failed (exit ${e.code ?? "?"}, signal ${e.signal ?? "none"})`,
        );
    }

    const secrets = JSON.parse(stdout);
    const value_of = (key) => secrets.find((s) => s.key === key)?.value;
    const client_id = value_of(CLIENT_ID_KEY);
    const client_secret = value_of(CLIENT_SECRET_KEY);
    if (!client_id || !client_secret) {
        // An empty list usually means the machine account can't read the
        // project.
        throw new Error(
            `Bitwarden project ${env.BWS_PROJECT_ID} is missing ${CLIENT_ID_KEY} or ${CLIENT_SECRET_KEY}`,
        );
    }
    return { client_id, client_secret };
}

function respond(status, body) {
    return {
        statusCode: status,
        headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
        },
        body: JSON.stringify(body),
    };
}

function is_field(value) {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= MAX_FIELD_LENGTH
    );
}

/**
 * Build the handler. Dependencies are injectable for tests.
 */
export function create_handler({
    allowed_origins,
    load_credentials,
    fetch: fetch_fn = fetch,
    now = () => Date.now(),
}) {
    const origins = new Set(allowed_origins);
    let cache = null;

    async function credentials(force_reload) {
        if (force_reload || !cache || now() - cache.loaded_at > CACHE_TTL_MS) {
            cache = { ...(await load_credentials()), loaded_at: now() };
        }
        return cache;
    }

    async function exchange(params) {
        let reloaded = !cache;
        let creds = await credentials(false);

        for (;;) {
            const response = await fetch_fn(TOKEN_URL, {
                method: "POST",
                headers: {
                    Accept: "application/json",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    client_id: creds.client_id,
                    client_secret: creds.client_secret,
                    ...params,
                }),
            });
            if (!response.ok) {
                console.error(
                    `GitHub token endpoint returned ${response.status}`,
                );
                return respond(502, { error: "upstream_error" });
            }
            const data = await response.json();

            // The secret was rotated in Bitwarden since we cached it.
            if (data.error === "incorrect_client_credentials" && !reloaded) {
                reloaded = true;
                creds = await credentials(true);
                continue;
            }

            if (data.error) {
                return respond(400, {
                    error: data.error,
                    error_description: data.error_description,
                });
            }

            const result = {};
            for (const field of TOKEN_FIELDS) {
                if (data[field] !== undefined) {
                    result[field] = data[field];
                }
            }
            return respond(200, result);
        }
    }

    return async function handler(event) {
        const origin = event.headers?.origin;
        if (!origin || !origins.has(origin)) {
            return respond(403, { error: "forbidden_origin" });
        }
        if (event.requestContext?.http?.method !== "POST") {
            return respond(405, { error: "method_not_allowed" });
        }

        let body;
        try {
            const raw = event.isBase64Encoded
                ? Buffer.from(event.body ?? "", "base64").toString("utf8")
                : (event.body ?? "");
            body = JSON.parse(raw);
        } catch {
            return respond(400, { error: "invalid_json" });
        }
        if (typeof body !== "object" || body === null) {
            return respond(400, { error: "invalid_json" });
        }

        try {
            switch (event.rawPath) {
                case "/token": {
                    if (!is_field(body.code)) {
                        return respond(400, { error: "invalid_request" });
                    }
                    const params = { code: body.code };
                    if (body.code_verifier !== undefined) {
                        if (!is_field(body.code_verifier)) {
                            return respond(400, { error: "invalid_request" });
                        }
                        params.code_verifier = body.code_verifier;
                    }
                    if (body.redirect_uri !== undefined) {
                        // Only redirect back to a KiCanvas we serve.
                        let redirect_origin;
                        try {
                            redirect_origin = new URL(body.redirect_uri).origin;
                        } catch {
                            redirect_origin = null;
                        }
                        if (
                            !is_field(body.redirect_uri) ||
                            !origins.has(redirect_origin)
                        ) {
                            return respond(400, { error: "invalid_request" });
                        }
                        params.redirect_uri = body.redirect_uri;
                    }
                    return await exchange(params);
                }
                case "/refresh": {
                    if (!is_field(body.refresh_token)) {
                        return respond(400, { error: "invalid_request" });
                    }
                    return await exchange({
                        grant_type: "refresh_token",
                        refresh_token: body.refresh_token,
                    });
                }
                default:
                    return respond(404, { error: "not_found" });
            }
        } catch (e) {
            console.error(`Token exchange failed: ${e.message}`);
            return respond(500, { error: "server_error" });
        }
    };
}

export const handler = create_handler({
    allowed_origins: (process.env.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    load_credentials: () => load_credentials_from_bitwarden(),
});
